import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { gateBy } from "../middleware/permissionGate.js";
import { candidateLabel, optedOutUserIds, optOutOfAgentRequests, resumeAgentRequests, summariseAgentRequests } from "../services/agentRequestLog.js";

/**
 * The owner's view of what people ask the Website Builder agent
 * (`services/agentRequestLog.ts`). Read-only. `agents.requests` is in no
 * preset role, so only the Owner sees it unless somebody is given it by hand:
 * these are customers' own words.
 */
export const agentRequestsRouter = Router();

agentRequestsRouter.use(gateBy({ view: "agents.requests", create: "agents.requests", remove: "agents.requests" }));

const listQuery = z.object({
  days: z.coerce.number().int().min(1).max(180).default(30),
  route: z.enum(["rule", "model", "failed"]).optional(),
  candidate: z.string().max(80).optional(),
  kind: z.string().max(40).optional(),
  outcome: z.enum(["applied", "failed", "none"]).optional(),
  siteId: z.string().max(60).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(1_000).default(1),
});

const PAGE_SIZE = 50;

/** GET /api/agent-requests — the summary for the window and one page of requests, newest first. */
agentRequestsRouter.get("/", async (req, res, next) => {
  try {
    const query = listQuery.parse(req.query);
    const since = new Date(Date.now() - query.days * 86_400_000);
    const where: Prisma.AgentRequestLogWhereInput = {
      createdAt: { gte: since },
      ...(query.route ? { route: query.route } : {}),
      ...(query.candidate === "any" ? { candidate: { not: null } } : query.candidate ? { candidate: query.candidate } : {}),
      ...(query.kind ? { actionKind: query.kind } : {}),
      ...(query.outcome === "none" ? { outcome: null } : query.outcome ? { outcome: query.outcome } : {}),
      ...(query.siteId ? { siteId: query.siteId } : {}),
      ...(query.q ? { prompt: { contains: query.q, mode: "insensitive" } } : {}),
    };
    const [summary, total, rows, sites] = await Promise.all([
      summariseAgentRequests(query.days),
      prisma.agentRequestLog.count({ where }),
      prisma.agentRequestLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (query.page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        include: { site: { select: { id: true, name: true } }, user: { select: { name: true, email: true } } },
      }),
      prisma.agentRequestLog.groupBy({ by: ["siteId"], where: { createdAt: { gte: since } }, _count: { _all: true } }),
    ]);
    const siteNames = await prisma.site.findMany({ where: { id: { in: sites.map((row) => row.siteId) } }, select: { id: true, name: true } });
    res.json({
      summary,
      total,
      page: query.page,
      pageSize: PAGE_SIZE,
      sites: siteNames.map((site) => ({ ...site, count: sites.find((row) => row.siteId === site.id)?._count._all ?? 0 })),
      items: rows.map((row) => ({ ...row, candidateLabel: row.candidate ? candidateLabel(row.candidate) : null })),
    });
  } catch (err) {
    next(err);
  }
});

/** GET /api/agent-requests/opt-outs — the people whose requests are not kept. */
agentRequestsRouter.get("/opt-outs", async (_req, res, next) => {
  try {
    const ids = [...(await optedOutUserIds())];
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : [];
    res.json({ items: users });
  } catch (err) {
    next(err);
  }
});

/** POST /api/agent-requests/opt-outs { email } — stop recording somebody and delete what was kept. */
agentRequestsRouter.post("/opt-outs", async (req, res, next) => {
  try {
    const { email } = z.object({ email: z.string().trim().toLowerCase().email().max(320) }).strict().parse(req.body ?? {});
    const user = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true, name: true, email: true } });
    if (!user) return res.status(404).json({ error: "Nobody with that email has an account." });
    const deleted = await optOutOfAgentRequests(user.id);
    res.json({ user, deleted });
  } catch (err) {
    next(err);
  }
});

/** DELETE /api/agent-requests/opt-outs/:userId — record them again (only if they ask). */
agentRequestsRouter.delete("/opt-outs/:userId", async (req, res, next) => {
  try {
    await resumeAgentRequests(req.params.userId);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
