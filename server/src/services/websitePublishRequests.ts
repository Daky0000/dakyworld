import type { NextFunction, Request, Response, Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { mailerConfigured, sendMail } from "../lib/mailer.js";
import { brandedNotice } from "./transactionalEmail.js";
import { signInBaseFor } from "./accountAccess.js";
import { assertWebsiteSiteAccess, type WebsiteAction } from "./websiteAccess.js";
import { WebsiteError } from "./website/site.js";

/**
 * "Ask to publish": what somebody who may edit but not publish does with a
 * finished draft (7 Dec 2026, from the commercial-readiness brief).
 *
 * Until now an EDITOR finished a change and had nowhere to send it: the
 * Publish button was simply absent, and the client sign-off links lived
 * behind a menu only publishers could open. A request is not a second
 * approval system and gates nothing; it is a record on the site's activity
 * (`SiteAuditEvent`, the table that already records who did what) and an
 * email to the people who can publish. A REVIEWER, who until now held
 * "review" without any route asking for it, can answer one: approved, or
 * changes wanted. Publishing is still the publisher's own act, through the
 * usual confirmation.
 *
 * A request is "open" while it is the newest request or answer on the page
 * and the page has not been published since it was made.
 */
export const PUBLISH_REQUESTED = "PUBLISH_REQUESTED";
export const PUBLISH_REQUEST_ANSWERED = "PUBLISH_REQUEST_ANSWERED";
/** One request per page per person in this window; a second click is not a second email. */
const REPEAT_WINDOW_MS = 10 * 60_000;

const handle = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

async function loadPage(req: Request, pageId: string, action: WebsiteAction) {
  const page = await prisma.sitePage.findUnique({ where: { id: pageId }, select: { id: true, title: true, siteId: true, draft: true, lastPublishedAt: true, site: { select: { name: true } } } });
  if (!page) throw new WebsiteError(404, "That page is not in the editor.");
  await assertWebsiteSiteAccess(req, page.siteId, action);
  return page;
}

type RequestDetail = { pageId: string; pageTitle: string; note?: string; decision?: "approved" | "changes"; requestId?: string };

export type OpenPublishRequest = {
  id: string;
  by: string;
  byId: string | null;
  at: string;
  note: string | null;
  answer: { decision: "approved" | "changes"; by: string; at: string; note: string | null } | null;
};

/** The open request on a page, with its answer if it has one. */
export async function openPublishRequest(page: { id: string; siteId: string; lastPublishedAt: Date | null }): Promise<OpenPublishRequest | null> {
  const events = await prisma.siteAuditEvent.findMany({
    where: {
      siteId: page.siteId,
      kind: { in: [PUBLISH_REQUESTED, PUBLISH_REQUEST_ANSWERED] },
      detail: { path: ["pageId"], equals: page.id },
      ...(page.lastPublishedAt ? { createdAt: { gt: page.lastPublishedAt } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  const request = events.find((event) => event.kind === PUBLISH_REQUESTED);
  if (!request) return null;
  const answer = events.find((event) => event.kind === PUBLISH_REQUEST_ANSWERED && (event.detail as RequestDetail | null)?.requestId === request.id && event.createdAt >= request.createdAt);
  const detail = (request.detail ?? {}) as RequestDetail;
  const answerDetail = (answer?.detail ?? {}) as RequestDetail;
  return {
    id: request.id,
    by: request.actorName,
    byId: request.actorId,
    at: request.createdAt.toISOString(),
    note: detail.note || null,
    answer: answer && answerDetail.decision ? { decision: answerDetail.decision, by: answer.actorName, at: answer.createdAt.toISOString(), note: answerDetail.note || null } : null,
  };
}

/** Best effort: an email that cannot be sent never fails the request itself. */
async function tell(people: Array<{ id: string; email: string; name: string }>, subject: string, paragraph: string, pageId: string) {
  if (!people.length || !(await mailerConfigured())) return 0;
  let sent = 0;
  for (const person of people) {
    const link = `${await signInBaseFor(person.id)}/website/pages/${pageId}`;
    const { html, text } = await brandedNotice({ greeting: person.name.split(" ")[0] || "there", paragraphs: [paragraph], action: { label: "Open the page", url: link } });
    await sendMail({ to: person.email, toName: person.name, subject, html, text, category: "website:publish-request" })
      .then(() => { sent++; })
      .catch((error) => console.warn(`[publish-request] could not email ${person.email}: ${(error as Error).message}`));
  }
  return sent;
}

/**
 * The one question asked after somebody's first publish that went live:
 * "Were you able to make the change you came here to make?" Stored on the
 * site's activity, with the product stage it was asked at and nothing else.
 */
export const CUSTOMER_FEEDBACK = "CUSTOMER_FEEDBACK";
const feedbackInput = z.object({
  answer: z.enum(["yes", "partly", "no"]),
  comment: z.string().trim().max(1000).optional(),
  stage: z.enum(["first-publish"]),
});

const askInput = z.object({ note: z.string().trim().max(1000).optional() });
const answerInput = z.object({ decision: z.enum(["approved", "changes"]), note: z.string().trim().max(1000).optional() });

export function registerWebsitePublishRequestRoutes(router: Router) {
  router.post("/sites/:siteId/feedback", handle(async (req, res) => {
    await assertWebsiteSiteAccess(req, req.params.siteId, "view");
    const input = feedbackInput.parse(req.body ?? {});
    const actor = req.dbUser!;
    await prisma.siteAuditEvent.create({
      data: {
        siteId: req.params.siteId, kind: CUSTOMER_FEEDBACK, actorId: actor.id, actorName: actor.name ?? actor.email ?? "A team member",
        summary: `Feedback after ${input.stage === "first-publish" ? "their first publish" : input.stage}: ${input.answer === "yes" ? "made the change they came to make" : input.answer === "partly" ? "partly made it" : "could not make it"}`,
        detail: { answer: input.answer, stage: input.stage, ...(input.comment ? { comment: input.comment } : {}) },
      },
    });
    res.status(201).json({ ok: true });
  }));

  router.get("/pages/:pageId/publish-request", handle(async (req, res) => {
    const page = await loadPage(req, req.params.pageId, "view");
    res.json({ request: await openPublishRequest(page) });
  }));

  router.post("/pages/:pageId/publish-request", handle(async (req, res) => {
    const page = await loadPage(req, req.params.pageId, "edit");
    const input = askInput.parse(req.body ?? {});
    const actor = req.dbUser!;
    if (!page.draft || !Object.keys(page.draft as object).length) {
      throw new WebsiteError(409, "There is nothing to publish yet: this page has no saved changes. Make your change and wait for Draft saved, then ask.");
    }
    const recent = await prisma.siteAuditEvent.findFirst({
      where: { siteId: page.siteId, kind: PUBLISH_REQUESTED, actorId: actor.id, detail: { path: ["pageId"], equals: page.id }, createdAt: { gt: new Date(Date.now() - REPEAT_WINDOW_MS) } },
      select: { id: true },
    });
    if (recent) {
      res.json({ request: await openPublishRequest(page), notified: 0, repeated: true });
      return;
    }
    await prisma.siteAuditEvent.create({
      data: {
        siteId: page.siteId, kind: PUBLISH_REQUESTED, actorId: actor.id, actorName: actor.name ?? actor.email ?? "A team member",
        summary: `Asked for ${page.title} to be published`,
        detail: { pageId: page.id, pageTitle: page.title, ...(input.note ? { note: input.note } : {}) },
      },
    });
    // Everybody on the website who can publish, except the person asking.
    const publishers = await prisma.siteMember.findMany({
      where: { siteId: page.siteId, role: { in: ["PUBLISHER", "MANAGER", "DEVELOPER"] }, userId: { not: actor.id }, user: { active: true } },
      select: { user: { select: { id: true, email: true, name: true } } },
    });
    const who = actor.name ?? "A colleague";
    const notified = await tell(
      publishers.map((member) => member.user),
      `${who} asked you to publish ${page.title}`,
      `${who} has finished changes to ${page.title} on ${page.site.name} and asked for them to be published.${input.note ? ` They wrote: “${input.note}”` : ""} Open the page to check the changes and publish them.`,
      page.id,
    );
    res.status(201).json({ request: await openPublishRequest(page), notified, publishers: publishers.length });
  }));

  router.post("/pages/:pageId/publish-request/answer", handle(async (req, res) => {
    const page = await loadPage(req, req.params.pageId, "review");
    const input = answerInput.parse(req.body ?? {});
    const open = await openPublishRequest(page);
    if (!open) throw new WebsiteError(409, "There is no open request to publish this page.");
    const actor = req.dbUser!;
    await prisma.siteAuditEvent.create({
      data: {
        siteId: page.siteId, kind: PUBLISH_REQUEST_ANSWERED, actorId: actor.id, actorName: actor.name ?? actor.email ?? "A team member",
        summary: input.decision === "approved" ? `Approved publishing ${page.title}` : `Asked for changes to ${page.title} before publishing`,
        detail: { pageId: page.id, pageTitle: page.title, requestId: open.id, decision: input.decision, ...(input.note ? { note: input.note } : {}) },
      },
    });
    const asker = open.byId ? await prisma.user.findUnique({ where: { id: open.byId }, select: { id: true, email: true, name: true, active: true } }) : null;
    const who = actor.name ?? "Your reviewer";
    if (asker?.active && asker.id !== actor.id) {
      await tell(
        [asker],
        input.decision === "approved" ? `${who} approved ${page.title}` : `${who} asked for changes to ${page.title}`,
        `${input.decision === "approved" ? `${who} approved your changes to ${page.title}. Somebody who can publish will put them live.` : `${who} asked for changes to ${page.title} before it is published.`}${input.note ? ` They wrote: “${input.note}”` : ""}`,
        page.id,
      );
    }
    res.json({ request: await openPublishRequest(page) });
  }));
}
