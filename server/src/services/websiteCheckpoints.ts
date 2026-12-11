import type { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { loadPage, draftValues } from "./websitePageContext.js";
import { assertWebsiteSiteAccess } from "./websiteAccess.js";
import { websiteStaticPreview } from "./websiteStaticPreview.js";
import { assertEditAllowance, writePageEdit } from "./websiteTierPlans.js";
import { pageSource, WebsiteError } from "./website/site.js";
import { applyValues, editingSource, fieldValues, sourceHash, draftDocument, DOCUMENT_KEY, type FieldValue } from "./website/index.js";

/** Keep bounded server-owned draft snapshots. Never accept document HTML from clients. */
export async function checkpointDraft(tx: Prisma.TransactionClient, input: {
  pageId: string; revision: number; values: Record<string, FieldValue>; sourceHash: string;
  actorName: string; name?: string; automatic?: boolean;
}) {
  const automatic = input.automatic ?? false;
  const previous = await tx.siteDraftCheckpoint.findFirst({ where: { pageId: input.pageId, automatic }, orderBy: { createdAt: "desc" } });
  if (automatic && previous && Date.now() - previous.createdAt.getTime() < 5 * 60_000) return null;
  const document = draftDocument(input.values);
  const values = document ? { ...input.values, [DOCUMENT_KEY]: { document: { ...document, undo: [], redo: [] } } } : input.values;
  if (Buffer.byteLength(JSON.stringify(values)) > 8 * 1024 * 1024) {
    if (automatic) return null;
    throw new WebsiteError(413, "This draft is too large for a checkpoint. Reduce embedded media first; the saved draft remains available.");
  }
  const row = await tx.siteDraftCheckpoint.create({ data: {
    pageId: input.pageId, revision: input.revision, values: values as unknown as Prisma.InputJsonValue,
    sourceHash: input.sourceHash, actorName: input.actorName, name: input.name ?? "Automatic draft snapshot", automatic,
  } });
  const old = await tx.siteDraftCheckpoint.findMany({ where: { pageId: input.pageId, automatic }, orderBy: { createdAt: "desc" }, skip: automatic ? 100 : 50, select: { id: true } });
  if (old.length) await tx.siteDraftCheckpoint.deleteMany({ where: { id: { in: old.map(item => item.id) } } });
  return row;
}

export function registerWebsiteCheckpoints(router: Router) {
  router.get("/pages/:pageId/checkpoints", async (req, res, next) => {
    try {
      const { page } = await loadPage(req, req.params.pageId);
      res.set("Cache-Control", "no-store").json(await prisma.siteDraftCheckpoint.findMany({ where: { pageId: page.id }, orderBy: { createdAt: "desc" }, take: 150,
        select: { id: true, name: true, automatic: true, revision: true, actorName: true, createdAt: true } }));
    } catch (error) { next(error); }
  });
  router.post("/pages/:pageId/checkpoints", async (req, res, next) => {
    try {
      const body = z.object({ name: z.string().trim().min(1).max(80), ifRevision: z.number().int().nonnegative() }).parse(req.body);
      const { page, site } = await loadPage(req, req.params.pageId);
      await assertWebsiteSiteAccess(req, site.id, "edit");
      if (page.draftRevision !== body.ifRevision) throw new WebsiteError(409, "The draft changed. Reload it before creating a checkpoint.");
      const allowance = await assertEditAllowance(req, site.id, page);
      const source = await pageSource(site, page);
      const row = await prisma.$transaction(async tx => {
        const matched = await writePageEdit(tx, allowance, { id: page.id, draftRevision: body.ifRevision }, { draftRevision: { increment: 0 } }, { counts: false });
        if (!matched.count) throw new WebsiteError(409, "The draft changed. Reload it before creating a checkpoint.");
        return checkpointDraft(tx, { pageId: page.id, revision: body.ifRevision, values: draftValues(page), sourceHash: sourceHash(source.html), actorName: req.dbUser?.name ?? "Editor", name: body.name });
      });
      res.status(201).json({ ...row, revision: body.ifRevision, values: undefined });
    } catch (error) { next(error); }
  });
  router.get("/pages/:pageId/checkpoints/:checkpointId", async (req, res, next) => {
    try {
      const { page, site } = await loadPage(req, req.params.pageId);
      const row = await prisma.siteDraftCheckpoint.findFirst({ where: { id: req.params.checkpointId, pageId: page.id } });
      if (!row) throw new WebsiteError(404, "That checkpoint is no longer available.");
      const source = await pageSource(site, page);
      const values = row.values as unknown as Record<string, FieldValue>;
      const compatible = sourceHash(source.html) === row.sourceHash;
      res.set("Cache-Control", "no-store").json({ id: row.id, name: row.name, compatible, html: compatible ? await websiteStaticPreview(site, page, applyValues(editingSource(source.html, values), fieldValues(values)).html) : null,
        changes: Object.keys(fieldValues(values)).length, note: "This checkpoint restores this page only. Linked shared elements keep their current version." });
    } catch (error) { next(error); }
  });
  router.post("/pages/:pageId/checkpoints/:checkpointId/restore", async (req, res, next) => {
    try {
      const body = z.object({ ifRevision: z.number().int().nonnegative() }).parse(req.body);
      const { page, site } = await loadPage(req, req.params.pageId);
      await assertWebsiteSiteAccess(req, site.id, "edit");
      if (page.draftRevision !== body.ifRevision) throw new WebsiteError(409, "The draft changed. Reload before restoring this checkpoint.");
      const allowance = await assertEditAllowance(req, site.id, page);
      const row = await prisma.siteDraftCheckpoint.findFirst({ where: { id: req.params.checkpointId, pageId: page.id } });
      if (!row) throw new WebsiteError(404, "That checkpoint is no longer available.");
      const source = await pageSource(site, page);
      if (sourceHash(source.html) !== row.sourceHash) throw new WebsiteError(409, "The published source changed after this checkpoint. Restore a published version or copy the changes manually.");
      await prisma.$transaction(async tx => {
        const written = await writePageEdit(tx, allowance, { id: page.id, draftRevision: body.ifRevision }, {
          draft: row.values as Prisma.InputJsonValue, draftRevision: { increment: 1 }, draftSavedAt: new Date(), draftSavedById: req.dbUser?.id ?? null,
        });
        if (!written.count) throw new WebsiteError(409, "The draft changed. Reload before restoring this checkpoint.");
        await checkpointDraft(tx, { pageId: page.id, revision: body.ifRevision, sourceHash: row.sourceHash, values: draftValues(page), actorName: req.dbUser?.name ?? "Editor", name: "Before checkpoint restore" });
      });
      res.json({ revision: body.ifRevision + 1 });
    } catch (error) { next(error); }
  });
}
