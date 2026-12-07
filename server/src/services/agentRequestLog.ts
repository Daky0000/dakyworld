/**
 * What people ask the Website Builder agent, kept so the owner can see it.
 *
 * Until December 2026 a request lived only in the asker's browser tab and a
 * log line that named its intent but not its words, so nobody could say what
 * customers actually ask for — and so nobody could say which requests a rule
 * could answer for free instead of a model. This keeps one row a request:
 * what was asked, who answered (a rule or a model, which, what it cost), what
 * it proposed, and whether the person kept it.
 *
 * Three rules hold it to what it is for:
 *
 * - **Never in the way.** Recording is best-effort: a failed write is logged
 *   and the person still gets their plan. Nothing here may throw into the
 *   agent.
 * - **Only the request.** Not the conversation history, not the attached
 *   files (a count), and the text capped at 4,000 characters.
 * - **180 days, then gone** (`pruneAgentRequests`, from the scheduler's daily
 *   housekeeping), and deleted with the site or the person by cascade. The
 *   privacy notice says the same.
 *
 * `candidate` is the point of the exercise: a request the model answered with
 * one mechanical change — the same value set on several elements, one
 * find-and-replace, one structural action — is tagged with its pattern, and
 * the owner screen groups them. That list is the to-do list for rules.
 */
import { prisma } from "../lib/prisma.js";
import { getSetting, setSetting, SETTING } from "../lib/settings.js";
import { sendSlack } from "../lib/slack.js";
import { mailerConfigured, sendMail } from "../lib/mailer.js";
import { brandedNotice } from "./transactionalEmail.js";

export const AGENT_REQUEST_RETENTION_DAYS = 180;
const PROMPT_CAP = 4_000;
const EXPLANATION_CAP = 1_000;
const ERROR_CAP = 500;

/** The parts of a plan this reads. Structural, so the agent's own type need not be imported here. */
type PlanLike = {
  explanation?: string;
  actionKind?: string;
  summary?: { affectedPages?: number; totalChanges?: number };
  pages?: Array<{ changes?: Array<{ fieldId: string; property: string; before: string; after: string }> }>;
  structuralActions?: Array<{ kind: string }>;
  documentHtmlUpdates?: Record<string, unknown>;
  editorCommand?: string | null;
  findings?: unknown[];
  costUsd?: number;
  model?: string;
  credits?: number;
  answeredBy?: { provider: string; level: string };
};

type CommandLike =
  | { action: "instruction"; prompt?: string; pageId?: string; selectedFieldId?: string | null; attachments?: unknown[] }
  | { action: "replace_font"; fromFont?: string; toFont: string }
  | { action: "replace_color"; fromColor: string; toColor: string }
  | { action: "replace_content"; findText: string; replaceText: string; kind?: string }
  | { action: string; [key: string]: unknown };

const cap = (text: string | null | undefined, max: number) => {
  const value = (text ?? "").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** The request in words, for a direct action that came from a form rather than a sentence. */
export function requestText(body: CommandLike): string {
  const b = body as Record<string, unknown>;
  switch (body.action) {
    case "instruction": return String(b.prompt ?? "");
    case "replace_font": return `Replace font ${b.fromFont || "(any)"} with ${b.toFont}`;
    case "replace_color": return `Replace colour ${b.fromColor} with ${b.toColor}`;
    case "replace_content": return `Replace "${b.findText}" with "${b.replaceText}"`;
    default: return body.action;
  }
}

/**
 * The pattern a rule could have answered, or null.
 *
 * Only a model's answer is a candidate (a rule's already is one). Writing —
 * different new words on different elements, a whole-page rewrite, a review,
 * a question back — is never a candidate: that is what the model is for.
 */
export function ruleCandidate(plan: PlanLike): string | null {
  if (!plan.answeredBy) return null;
  if (plan.editorCommand) return `command:${plan.editorCommand}`;
  if (["clarify", "review", "escalation", "escalation_offer", "attachment"].includes(plan.actionKind ?? "")) return null;
  if (plan.documentHtmlUpdates && Object.keys(plan.documentHtmlUpdates).length) return null;

  const changes = (plan.pages ?? []).flatMap((page) => page.changes ?? []);
  const structural = plan.structuralActions ?? [];
  if (!changes.length && structural.length === 1) return `structure:${structural[0].kind}`;
  if (!changes.length || structural.length) return null;

  const properties = new Set(changes.map((change) => change.property));
  if (properties.size !== 1) return null;
  const [property] = properties;
  const afters = new Set(changes.map((change) => change.after));
  if (afters.size !== 1) return null;

  if (property === "value") {
    // The same words replaced by the same words everywhere: find-and-replace.
    // New words for one element is writing, which stays with the model.
    const befores = new Set(changes.map((change) => change.before.trim()));
    return befores.size === 1 && [...befores][0] && changes.length > 1 ? "find-replace" : null;
  }
  return changes.length > 1 ? `same-${property}-on-many` : `one-${property}`;
}

/** How a pattern reads to a person. */
export function candidateLabel(candidate: string): string {
  if (candidate === "find-replace") return "Find and replace the same words";
  if (candidate.startsWith("command:")) return `Editor command (${candidate.slice(8)})`;
  if (candidate.startsWith("structure:")) return `One block ${({ remove: "removed", duplicate: "duplicated", before: "moved", after: "moved" } as Record<string, string>)[candidate.slice(10)] ?? candidate.slice(10)}`;
  const many = /^same-(.+)-on-many$/.exec(candidate);
  if (many) return `Same ${many[1]} set on several elements`;
  const one = /^one-(.+)$/.exec(candidate);
  if (one) return `One ${one[1]} change`;
  return candidate;
}

/**
 * Records one request. Returns the row's id, which the plan carries back to
 * the browser so the outcome can be reported, or null when the write failed.
 */
export async function recordAgentRequest(input: {
  siteId: string;
  userId: string | null | undefined;
  body: CommandLike;
  plan?: PlanLike | null;
  error?: unknown;
  durationMs: number;
}): Promise<string | null> {
  try {
    if (input.userId && (await optedOutUserIds()).has(input.userId)) return null;
    const b = input.body as Record<string, unknown>;
    const plan = input.plan ?? null;
    const changes = (plan?.pages ?? []).reduce((sum, page) => sum + (page.changes?.length ?? 0), 0);
    const row = await prisma.agentRequestLog.create({
      data: {
        siteId: input.siteId,
        userId: input.userId ?? null,
        pageId: typeof b.pageId === "string" ? b.pageId : null,
        selectedFieldId: typeof b.selectedFieldId === "string" ? b.selectedFieldId.slice(0, 200) : null,
        action: input.body.action.slice(0, 40),
        prompt: cap(requestText(input.body), PROMPT_CAP),
        attachments: Array.isArray(b.attachments) ? b.attachments.length : 0,
        route: input.error ? "failed" : plan?.answeredBy ? "model" : "rule",
        actionKind: plan?.actionKind ?? null,
        model: plan?.model ?? null,
        provider: plan?.answeredBy?.provider ?? null,
        level: plan?.answeredBy?.level ?? null,
        costUsd: typeof plan?.costUsd === "number" ? plan.costUsd : null,
        credits: typeof plan?.credits === "number" ? plan.credits : null,
        durationMs: Math.max(0, Math.round(input.durationMs)),
        proposedChanges: changes,
        affectedPages: plan?.summary?.affectedPages ?? 0,
        structuralActions: plan?.structuralActions?.length ?? 0,
        findings: plan?.findings?.length ?? 0,
        candidate: plan ? ruleCandidate(plan) : null,
        explanation: plan?.explanation ? cap(plan.explanation, EXPLANATION_CAP) : null,
        error: input.error ? cap(input.error instanceof Error ? input.error.message : String(input.error), ERROR_CAP) : null,
      },
      select: { id: true },
    });
    return row.id;
  } catch (err) {
    console.warn("[agent requests] could not record a request:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Who asked not to be recorded. Read per request; a setting read is cheap and always current. */
export async function optedOutUserIds(): Promise<Set<string>> {
  try {
    const raw = await getSetting(SETTING.AGENT_REQUEST_OPT_OUT);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * Stops recording one person and deletes what was kept, as the privacy
 * notice promises. Returns how many requests were deleted.
 */
export async function optOutOfAgentRequests(userId: string): Promise<number> {
  const ids = await optedOutUserIds();
  ids.add(userId);
  await setSetting(SETTING.AGENT_REQUEST_OPT_OUT, JSON.stringify([...ids]));
  const { count } = await prisma.agentRequestLog.deleteMany({ where: { userId } });
  return count;
}

export async function resumeAgentRequests(userId: string): Promise<void> {
  const ids = await optedOutUserIds();
  if (!ids.delete(userId)) return;
  await setSetting(SETTING.AGENT_REQUEST_OPT_OUT, JSON.stringify([...ids]));
}

/** The person kept the plan (or applying it failed). Scoped to the site, so an id from another site changes nothing. */
export async function recordAgentRequestOutcome(input: { id: string; siteId: string; outcome: "applied" | "failed"; changes?: number }): Promise<boolean> {
  const updated = await prisma.agentRequestLog.updateMany({
    where: { id: input.id, siteId: input.siteId, outcome: null },
    data: { outcome: input.outcome, outcomeAt: new Date(), appliedChanges: input.changes ?? null },
  });
  return updated.count > 0;
}

export async function pruneAgentRequests(now = new Date(), days = AGENT_REQUEST_RETENTION_DAYS): Promise<number> {
  const before = new Date(now.getTime() - days * 86_400_000);
  const { count } = await prisma.agentRequestLog.deleteMany({ where: { createdAt: { lt: before } } });
  return count;
}

export type AgentRequestSummary = {
  days: number;
  total: number;
  byRoute: Record<string, number>;
  applied: number;
  failed: number;
  costUsd: number;
  byKind: Array<{ kind: string; count: number }>;
  candidates: Array<{ candidate: string; label: string; count: number; examples: string[] }>;
};

export async function summariseAgentRequests(days: number, now = new Date()): Promise<AgentRequestSummary> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const where = { createdAt: { gte: since } };
  const [total, routes, outcomes, cost, kinds, candidates] = await Promise.all([
    prisma.agentRequestLog.count({ where }),
    prisma.agentRequestLog.groupBy({ by: ["route"], where, _count: { _all: true } }),
    prisma.agentRequestLog.groupBy({ by: ["outcome"], where, _count: { _all: true } }),
    prisma.agentRequestLog.aggregate({ where, _sum: { costUsd: true } }),
    prisma.agentRequestLog.groupBy({ by: ["actionKind"], where, _count: { _all: true }, orderBy: { _count: { actionKind: "desc" } }, take: 12 }),
    prisma.agentRequestLog.groupBy({ by: ["candidate"], where: { ...where, candidate: { not: null } }, _count: { _all: true }, orderBy: { _count: { candidate: "desc" } }, take: 15 }),
  ]);
  const examples = await Promise.all(candidates.map((row) =>
    prisma.agentRequestLog.findMany({ where: { ...where, candidate: row.candidate }, orderBy: { createdAt: "desc" }, take: 5, select: { prompt: true } })));
  const outcome = (key: string) => outcomes.find((row) => row.outcome === key)?._count._all ?? 0;
  return {
    days,
    total,
    byRoute: Object.fromEntries(routes.map((row) => [row.route, row._count._all])),
    applied: outcome("applied"),
    failed: outcome("failed"),
    costUsd: cost._sum.costUsd ?? 0,
    byKind: kinds.map((row) => ({ kind: row.actionKind ?? "failed before a plan", count: row._count._all })),
    candidates: candidates.map((row, index) => ({
      candidate: row.candidate!,
      label: candidateLabel(row.candidate!),
      count: row._count._all,
      examples: examples[index].map((example) => cap(example.prompt, 160)),
    })),
  };
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "0%");

/** The digest's words, shared by Slack and email so they cannot drift apart. */
export function digestLines(summary: AgentRequestSummary): string[] {
  const model = summary.byRoute.model ?? 0;
  const rule = summary.byRoute.rule ?? 0;
  const failed = summary.byRoute.failed ?? 0;
  const ruleCould = summary.candidates.reduce((sum, row) => sum + row.count, 0);
  const lines = [
    `${summary.total} request${summary.total === 1 ? "" : "s"} to the Website Builder agent in the last ${summary.days} days: ${model} answered by a model, ${rule} by a rule, ${failed} failed.`,
    `${summary.applied} plan${summary.applied === 1 ? " was" : "s were"} kept. Model spend: $${summary.costUsd.toFixed(2)}.`,
    `${ruleCould} model answer${ruleCould === 1 ? "" : "s"} (${pct(ruleCould, model)} of them) were one mechanical change a rule could give.`,
  ];
  if (summary.byKind.length) lines.push(`Most asked: ${summary.byKind.slice(0, 6).map((row) => `${row.kind} ${row.count}`).join(", ")}.`);
  for (const row of summary.candidates.slice(0, 5)) {
    lines.push(`• ${row.label}: ${row.count}${row.examples[0] ? `, e.g. "${row.examples[0]}"` : ""}`);
  }
  return lines;
}

/**
 * Once a week, on the scheduler's daily tick (keyed on the ISO week, as the
 * other weekly notices are). Slack when it is connected, otherwise email to
 * every active Owner. A week with no requests says nothing.
 */
export async function postAgentRequestDigest(week: string, now = new Date()): Promise<{ sent: boolean; total: number }> {
  if ((await getSetting(SETTING.AGENT_REQUEST_DIGEST_SENT)) === week) return { sent: false, total: 0 };
  const summary = await summariseAgentRequests(7, now);
  await setSetting(SETTING.AGENT_REQUEST_DIGEST_SENT, week);
  if (!summary.total) return { sent: false, total: 0 };

  const lines = digestLines(summary);
  const base = ((await getSetting(SETTING.APP_URL)) || "https://os.dakyx.com").replace(/\/+$/, "");
  const url = `${base}/agent-requests`;

  const slack = await sendSlack({ title: "What people asked the Website Builder agent this week", text: lines.join("\n"), link: { text: "Open Agent requests", url } })
    .catch(() => ({ delivered: false }));
  if (slack.delivered) return { sent: true, total: summary.total };

  if (!(await mailerConfigured())) return { sent: false, total: summary.total };
  const owners = await prisma.user.findMany({ where: { role: "OWNER", active: true }, select: { email: true, name: true } });
  let sent = false;
  for (const owner of owners) {
    const { html, text } = await brandedNotice({ greeting: owner.name.split(" ")[0] || "there", paragraphs: lines, action: { label: "Open Agent requests", url } });
    await sendMail({ to: owner.email, toName: owner.name, subject: "This week's Website Builder agent requests", html, text, category: "agent-requests:digest" })
      .then(() => { sent = true; })
      .catch((err) => console.warn("[agent requests] digest email failed:", err instanceof Error ? err.message : err));
  }
  return { sent, total: summary.total };
}
