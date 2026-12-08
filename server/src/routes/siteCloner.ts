import { createReadStream } from "node:fs";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  cancelJob,
  ClonerError,
  clonedSites,
  clonerReadiness,
  exportSiteZip,
  getJob,
  jobZipPath,
  listJobs,
  startCloneJob,
} from "../services/siteCloner.js";

/**
 * Website cloner (`services/siteCloner.ts`). Owner only: the Owner role
 * (`superAdmin`), never an external account, whatever permissions a role is
 * given. Mounted under /api/website so the editor host reaches it as well as
 * the OS; the gate here is what keeps customers and staff out.
 */
export const siteClonerRouter = Router();

function ownerOnly(req: Request, res: Response, next: NextFunction) {
  const user = req.dbUser;
  if (!user) return res.status(401).json({ error: "Not authenticated" });
  if (user.accessRole?.external || !user.accessRole?.superAdmin) return res.status(404).json({ error: "Not found" });
  next();
}

siteClonerRouter.use(ownerOnly);

const send = (res: Response, error: unknown, next: NextFunction) => {
  if (error instanceof ClonerError) return res.status(error.status).json({ error: error.message });
  if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues[0]?.message ?? "Check the addresses." });
  next(error);
};

const webAddress = z
  .string()
  .trim()
  .min(3)
  .max(500)
  .transform((value) => (/^https?:\/\//i.test(value) ? value : `https://${value}`))
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && url.hostname.includes(".");
    } catch {
      return false;
    }
  }, "Enter a website address, like https://example.com");

siteClonerRouter.get("/", async (_req, res, next) => {
  try {
    const [readiness, sites] = await Promise.all([clonerReadiness(), clonedSites()]);
    res.json({ readiness, jobs: listJobs(), sites });
  } catch (error) {
    send(res, error, next);
  }
});

siteClonerRouter.post("/jobs", async (req, res, next) => {
  try {
    const input = z
      .object({
        designUrl: webAddress,
        contentUrl: webAddress,
        maxPages: z.coerce.number().int().min(1).max(500).default(60),
        name: z.string().trim().max(120).optional(),
      })
      .parse(req.body ?? {});
    const job = await startCloneJob({ ...input, userId: req.dbUser!.id });
    res.status(202).json({ job });
  } catch (error) {
    send(res, error, next);
  }
});

siteClonerRouter.get("/jobs/:id", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: "That run is not here any more. The server may have restarted." });
  res.json({ job });
});

siteClonerRouter.post("/jobs/:id/cancel", (req, res) => {
  const job = cancelJob(req.params.id);
  if (!job) return res.status(404).json({ error: "That run is not here any more." });
  res.json({ job });
});

/** The ZIP exactly as the script wrote it, before anything was edited. */
siteClonerRouter.get("/jobs/:id/zip", (req, res) => {
  const file = jobZipPath(req.params.id);
  if (!file) return res.status(404).json({ error: "That ZIP is gone (the server restarted). Export the website instead." });
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${file.name.replace(/[^A-Za-z0-9._-]/g, "-")}"`);
  createReadStream(file.path).pipe(res);
});

/** The website as it stands in the editor, edits included. */
siteClonerRouter.get("/sites/:siteId/export", async (req, res, next) => {
  try {
    const { buffer, filename } = await exportSiteZip(req.params.siteId);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, "-")}"`);
    res.setHeader("Content-Length", String(buffer.length));
    res.end(buffer);
  } catch (error) {
    send(res, error, next);
  }
});
