import type { WebsiteActor } from "./websiteActor.js";
import type { Request } from "express";
import type { Prisma, WebsitePlanTier } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { productionPaymentFilter } from "../lib/paymentMode.js";
import { IS_PRODUCTION } from "../middleware/auth.js";
import { assertWebsiteSiteAccess } from "./websiteAccess.js";
import { RETAINER_TIERS, retainerFor, tierRank } from "./entitlements.js";

/**
 * Who somebody is, what they are paying for, and what they have used.
 *
 * This file exists because the answer used to come from three places that a
 * customer could reach: an `x-dw-test-user` header the browser sends, a
 * module-level "switched user" shared by everybody on the instance, and a guess
 * made from the shape of an email address — an address containing "dan" or
 * "owner" was given the top tier. Any of the three handed out paid features to
 * anyone who asked for them.
 *
 * There is one rule now. Entitlement follows the signed-in user's subscription
 * row, and nothing a request carries can change it. The test switches survive
 * for local work only, behind the same two-signal check `middleware/auth.ts`
 * fails closed on, so a stray header on the live service means nothing.
 */

/** The same deployment signals middleware/auth.ts refuses to trust a header on. */
const DEPLOYED = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_SERVICE_ID ||
    process.env.RENDER ||
    process.env.FLY_APP_NAME ||
    process.env.DYNO ||
    process.env.VERCEL ||
    process.env.KUBERNETES_SERVICE_HOST,
);

/** True only where nothing is deployed and nothing is in production mode. */
export const TEST_SWITCHING_ALLOWED = !IS_PRODUCTION && !DEPLOYED;

/**
 * What somebody with no subscription at all may do.
 *
 * The lowest paid tier rather than nothing: an account exists here for reasons
 * other than buying — a colleague an Owner invited, a client given access to
 * one site — and locking the editor entirely would break the internal use of
 * it. What it must never be is the *highest* tier, which is what guessing from
 * the email address produced.
 */
const DEFAULT_TIER: WebsitePlanTier = "EDITOR";

/**
 * Staff get the full product, from a permission rather than from their address.
 *
 * `website.manage` is already the permission that means "runs the website side
 * of this business", it is assigned on the Access screen, and it is auditable.
 * An attacker cannot grant it to themselves by choosing an email.
 */
const STAFF_TIER: WebsitePlanTier = "MANAGED";
const STAFF_PERMISSION = "website.manage";

export type Entitlement = {
  /** The person signed in (or switched to, locally) — who the screens are about. */
  userId: string | null;
  email: string;
  name: string;
  /**
   * The account whose counters this plan's use is added to. The person
   * themselves, except on a website with a paying owner: there it is the owner,
   * because the plan is theirs and so is every edit made under it — every edit
   * but DakyX staff's, who stay on their own plan and their own counters.
   */
  chargedUserId: string | null;
  /** On a website's plan, the client whose websites share it — its storage is theirs. */
  siteClientId: string | null;
  tier: WebsitePlanTier;
  /** When the paid subscription started, which is what the promotional window counts from. */
  subscribedAt: Date;
  /** The live subscription behind this tier, when the tier came from one. */
  purchaseId: string | null;
  currency: string;
  /**
   * "subscription", "retainer" (their client's), "staff", "default", or "site"
   * (the website owner's) — worth showing on screen and in support.
   */
  source: "subscription" | "retainer" | "staff" | "default" | "test-switch" | "site";
  /** Local only: pretend the promotional months have passed. */
  simulateAfter3Months: boolean;
};

/** Local-only override, set from the tier screen while working on the tiers. */
let switchedEmail: string | null = null;

export function getSwitchedUserEmail(): string | null {
  return TEST_SWITCHING_ALLOWED ? switchedEmail : null;
}

export function setSwitchedUserEmail(email: string | null): void {
  if (!TEST_SWITCHING_ALLOWED) return;
  switchedEmail = email ? email.trim().toLowerCase() : null;
}

/**
 * The live subscription for an account, if there is one.
 *
 * Matched on `userId` first, because that is the link a purchase creates now.
 * The email fallback covers subscriptions bought before the account existed —
 * a customer pays, then gets their login — and is safe because the address
 * compared is the one on the *authenticated* user, never one from the request.
 */
/**
 * Whether one paid-for subscription row still entitles its owner, and why.
 *
 * Pure, and separate from the query, because this is the decision and the
 * decision is what was wrong. Three faults met here and two of them cancelled
 * each other out, which is why nothing looked broken:
 *
 * 1. The query filtered `status` to the four healthy values, so a row the
 *    billing machine had marked `CANCELLED` or `FAILED` was **excluded by the
 *    database** and the grace logic below it never ran at all. A customer who
 *    cancelled lost their tier the same second, having paid to the end of the
 *    period.
 * 2. Cancelling wrote `nextBillingAt: null` at the same moment, and the grace
 *    test read a missing date as "has not started billing yet, keep serving".
 *    So repairing the filter alone would have swapped an instant cut-off for
 *    free access forever.
 * 3. `PAST_DUE` was written as `status: FAILED`, so a customer behind on
 *    payment also vanished from this query — dropping them to the default tier
 *    with no `purchaseId`, which is the one argument `editingLockedForNonPayment`
 *    needs. The entire dunning design was unreachable, and instead of the
 *    honest "editing is paused, your website is still online" they were quietly
 *    demoted to Starter and allowed to carry on editing at it.
 *
 * So `PAST_DUE` keeps its tier on purpose. Losing *editing* with the website
 * still served is the intended consequence of a declined card, and that is
 * decided by `editingLockedForNonPayment`, not by taking the plan away.
 */
export type EntitlingRow = {
  billingState: string;
  /** The date the customer is paid up to. Paystack's next billing date. */
  nextBillingAt: Date | null;
};

export function stillEntitled(row: EntitlingRow, now = new Date()): boolean {
  // Ending, but paid up to a date: serve until it passes. No date to honour
  // means there is nothing left to serve — never "serve indefinitely".
  if (row.billingState === "CANCELLED" || row.billingState === "NON_RENEWING") {
    return Boolean(row.nextBillingAt && row.nextBillingAt.getTime() > now.getTime());
  }
  // Mid-cancellation, and the outcome is not known yet. The customer asked to
  // stop and may still be paid up; refusing them here would take the product
  // away during our own uncertainty.
  if (row.billingState === "CANCELLING" || row.billingState === "CANCEL_UNCERTAIN") {
    return Boolean(row.nextBillingAt && row.nextBillingAt.getTime() > now.getTime());
  }
  // NONE, ACTIVE, PAST_DUE, CREATING, UNCERTAIN — the plan stands.
  return true;
}

async function liveSubscription(userId: string, email: string) {
  const now = new Date();
  const rows = await prisma.websitePurchase.findMany({
    where: {
      // Money has been taken at least once. This replaces a list of healthy
      // statuses, which is what hid a cancelled or past-due subscription from
      // its own grace period. `setupPaidAt` is set on the first settlement and
      // never cleared, so it separates "has paid" from "abandoned the checkout
      // or the first charge was declined" without naming a single status — and
      // it cannot fall behind when a status is added.
      setupPaidAt: { not: null },
      ...productionPaymentFilter(),
      OR: [{ userId }, { userId: null, email: email.toLowerCase() }],
    },
    orderBy: [{ activatedAt: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      tier: true,
      currency: true,
      activatedAt: true,
      createdAt: true,
      nextBillingAt: true,
      billingState: true,
    },
  });
  return rows.find((row) => stillEntitled(row, now)) ?? null;
}

const requestEntitlements = new WeakMap<WebsiteActor, { key: string; result: Promise<Entitlement> }>();
export function resolveEntitlement(req: WebsiteActor): Promise<Entitlement> {
  const key = JSON.stringify([req.dbUser?.id, req.headers["x-dw-test-user"], getSwitchedUserEmail(), req.headers["x-dw-simulate-months"]]);
  const existing = requestEntitlements.get(req);
  if (existing?.key === key) return existing.result;
  const result = loadEntitlement(req);
  requestEntitlements.set(req, { key, result });
  return result;
}
async function loadEntitlement(req: WebsiteActor): Promise<Entitlement> {
  const user = req.dbUser;
  const headerUser =
    TEST_SWITCHING_ALLOWED && typeof req.headers["x-dw-test-user"] === "string"
      ? req.headers["x-dw-test-user"].trim().toLowerCase()
      : null;
  const switchTarget = headerUser || getSwitchedUserEmail();

  const simHeader = Number(req.headers["x-dw-simulate-months"] ?? 0);
  const simulateAfter3Months = TEST_SWITCHING_ALLOWED && Number.isFinite(simHeader) && simHeader >= 3;

  if (switchTarget) {
    const target = await prisma.user.findUnique({ where: { email: switchTarget }, select: { id: true, email: true, name: true } });
    if (target) {
      const subscription = await liveSubscription(target.id, target.email);
      return {
        userId: target.id,
        email: target.email,
        name: target.name,
        chargedUserId: target.id,
        siteClientId: null,
        tier: subscription?.tier ?? DEFAULT_TIER,
        subscribedAt: subscription?.activatedAt ?? subscription?.createdAt ?? new Date(),
        purchaseId: subscription?.id ?? null,
        currency: subscription?.currency ?? "GHS",
        source: "test-switch",
        simulateAfter3Months,
      };
    }
  }

  if (!user) {
    // No session. Every website route sits behind requireAuth, so this is a
    // check harness or an internal caller rather than a visitor.
    return {
      userId: null,
      email: "",
      name: "Not signed in",
      chargedUserId: null,
      siteClientId: null,
      tier: DEFAULT_TIER,
      subscribedAt: new Date(),
      purchaseId: null,
      currency: "GHS",
      source: "default",
      simulateAfter3Months,
    };
  }

  const [subscription, retainer] = await Promise.all([liveSubscription(user.id, user.email), retainerFor(user.id)]);
  // A client on a retainer gets the builder with it (services/entitlements.ts).
  // Until 16 Oct 2026 nothing here looked at a retainer, so a retainer client
  // signing in was given Starter. A seat of their own still wins when it is
  // higher, and keeps its purchase id so the dunning rules still apply to it.
  const retainerTier = retainer ? (RETAINER_TIERS[retainer.tier]["website-builder"] as WebsitePlanTier) : null;
  if (retainer && retainerTier && (!subscription || tierRank("website-builder", retainerTier) > tierRank("website-builder", subscription.tier))) {
    return {
      userId: user.id,
      email: user.email,
      name: user.name,
      chargedUserId: user.id,
      siteClientId: null,
      tier: retainerTier,
      subscribedAt: user.createdAt ?? new Date(),
      purchaseId: null,
      currency: "GHS",
      source: "retainer",
      simulateAfter3Months,
    };
  }
  if (subscription) {
    return {
      userId: user.id,
      email: user.email,
      name: user.name,
      chargedUserId: user.id,
      siteClientId: null,
      tier: subscription.tier,
      subscribedAt: subscription.activatedAt ?? subscription.createdAt,
      purchaseId: subscription.id,
      currency: subscription.currency,
      source: "subscription",
      simulateAfter3Months,
    };
  }

  const isStaff = !user.accessRole?.external && (req.permissions?.has(STAFF_PERMISSION) || Boolean(user.accessRole?.superAdmin));
  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    chargedUserId: user.id,
    siteClientId: null,
    tier: isStaff ? STAFF_TIER : DEFAULT_TIER,
    subscribedAt: user.createdAt ?? new Date(),
    purchaseId: null,
    currency: "GHS",
    source: isStaff ? "staff" : "default",
    simulateAfter3Months,
  };
}

/* ------------------------------------------------- a website's plan ----- */

/**
 * Who pays for a website: the live subscription of the client it belongs to,
 * and the account that subscription belongs to. Null when there is none — a
 * site of DakyXTech's own, a client on a retainer rather than a subscription,
 * or one whose subscription has run out.
 *
 * The same rows and the same grace rules as a person's own subscription
 * (`liveSubscription`), found from the other end. A purchase made before its
 * buyer had an account is matched to the account with that address, as it is
 * there; with no account at all there is nobody to count against, so the
 * website has no paying owner.
 */
export async function sitePayer(siteId: string, now = new Date()) {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { clientId: true } });
  if (!site?.clientId) return null;
  const rows = await prisma.websitePurchase.findMany({
    where: { clientId: site.clientId, setupPaidAt: { not: null }, ...productionPaymentFilter() },
    orderBy: [{ activatedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true, tier: true, currency: true, activatedAt: true, createdAt: true, nextBillingAt: true, billingState: true, userId: true, email: true },
  });
  const purchase = rows.find((row) => stillEntitled(row, now));
  if (!purchase) return null;
  const userId = purchase.userId
    ?? (await prisma.user.findFirst({ where: { email: { equals: purchase.email, mode: "insensitive" } }, select: { id: true } }))?.id
    ?? null;
  if (!userId) return null;
  return { ...purchase, userId, clientId: site.clientId };
}

/**
 * What somebody may do on one website, and whose counters it is added to.
 *
 * A website with a paying owner is on the owner's plan for the people working
 * on it — a colleague the owner invited shares its limits, its AI and its
 * storage — and the edits, imports, AI runs and storage used there are the
 * owner's, whoever used them, except DakyXTech staff's. Business sells fifteen
 * team accounts, and until 13 Oct 2026 every one of them was on Starter here,
 * because a colleague has no subscription of their own. A website with no
 * paying owner is on the person's own plan, as before.
 *
 * Only whose plan applies is decided here. Who may act on the website is still
 * the membership's alone, and the site must be one this person can see: a
 * website id is something a request carries, and answering with its owner's
 * plan for anybody who names it would tell them who pays for what.
 */
const siteEntitlements = new WeakMap<WebsiteActor, Map<string, Promise<Entitlement>>>();
export function resolveSiteEntitlement(req: WebsiteActor, siteId?: string | null): Promise<Entitlement> {
  if (!siteId) return resolveEntitlement(req);
  let entries = siteEntitlements.get(req);
  if (!entries) { entries = new Map(); siteEntitlements.set(req, entries); }
  const key = JSON.stringify([req.dbUser?.id, siteId, req.headers["x-dw-test-user"], getSwitchedUserEmail(), req.headers["x-dw-simulate-months"]]);
  const known = entries.get(key);
  if (known) return known;
  const result = loadSiteEntitlement(req, siteId);
  entries.set(key, result);
  // A refusal is not remembered; asking again on the same request asks again.
  result.catch(() => entries.delete(key));
  return result;
}
async function loadSiteEntitlement(req: WebsiteActor, siteId: string): Promise<Entitlement> {
  await assertWebsiteSiteAccess(req, siteId);
  const [own, payer] = await Promise.all([resolveEntitlement(req), sitePayer(siteId)]);
  if (!payer) return withSiteRetainer(own, siteId);
  // Staff keep the whole product on a client's website — fixing something a
  // client asked for must not stop at the client's limit, and a Pro client's
  // included developer time is spent in tools Pro does not sell — and what they
  // use there is their own (the Owner's decision, 13 Oct 2026). Until then it
  // was the client's: thirty fixes a Starter client asked DakyX for used up
  // the client's thirty edits, the client's own next save was refused, and a
  // Starter meter showed AI the plan does not have. The storage is still the
  // client's websites', because the files are.
  if (own.source === "staff") return { ...own, siteClientId: payer.clientId };
  return {
    ...own,
    chargedUserId: payer.userId,
    siteClientId: payer.clientId,
    tier: payer.tier,
    subscribedAt: payer.activatedAt ?? payer.createdAt,
    purchaseId: payer.id,
    currency: payer.currency,
    source: "site",
  };
}

/**
 * A website whose client is on a retainer is worked on at the retainer's tier
 * by everybody who may work on it — a colleague the client invited to the site
 * is not a ClientMember, but the website is still covered by what the client
 * pays for. Only ever raises: somebody on a higher plan of their own keeps it.
 */
async function withSiteRetainer(own: Entitlement, siteId: string): Promise<Entitlement> {
  if (own.source === "staff") return own;
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { clientId: true } });
  if (!site?.clientId) return own;
  const plan = await prisma.carePlan.findFirst({ where: { clientId: site.clientId, status: "ACTIVE" }, select: { tier: true } });
  if (!plan) return own;
  const tier = RETAINER_TIERS[plan.tier]["website-builder"] as WebsitePlanTier;
  if (tierRank("website-builder", tier) <= tierRank("website-builder", own.tier)) return own;
  return { ...own, tier, purchaseId: null, source: "retainer", siteClientId: site.clientId };
}

/* -------------------------------------------------------------- usage ----- */

export type UsageCounters = { imports: number; edits: number; aiPrompts: number };

const EMPTY: UsageCounters = { imports: 0, edits: 0, aiPrompts: 0 };

/** `2026-09`, in UTC, so a customer's month does not depend on where the server is. */
export function usagePeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export async function readUsage(userId: string | null, now = new Date()): Promise<UsageCounters> {
  if (!userId) return { ...EMPTY };
  const row = await prisma.websiteUsage.findUnique({
    where: { userId_period: { userId, period: usagePeriod(now) } },
    select: { imports: true, edits: true, aiPrompts: true },
  });
  return row ?? { ...EMPTY };
}

/**
 * Adds to one counter for this month.
 *
 * An upsert with an increment, so two requests arriving together add two rather
 * than reading the same number and writing it back twice. The whole point of
 * moving these out of process memory is that they survive a restart and agree
 * across instances; a read-modify-write would have given up half of that.
 *
 * `db` is a transaction when the count has to stand or fall with the write it
 * counts — a page edit is spent in the same transaction as the save it pays for.
 */
export async function bumpUsage(
  userId: string | null,
  field: keyof UsageCounters,
  by = 1,
  now = new Date(),
  db: Pick<Prisma.TransactionClient, "websiteUsage"> = prisma,
): Promise<void> {
  if (!userId) return;
  const period = usagePeriod(now);
  await db.websiteUsage.upsert({
    where: { userId_period: { userId, period } },
    create: { userId, period, [field]: by },
    update: { [field]: { increment: by } },
  });
}
