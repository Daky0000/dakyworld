import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requirePermission } from "../middleware/auth.js";
import { listProducts, publicCatalogue, updateProduct } from "../services/products.js";
import { createManagedBooking, inspectPublicWebsite, listWebsiteCommerce, startWebsitePurchase, updateBooking, updatePurchaseStatus } from "../services/websiteCommerce.js";
import { WEBSITE_TIER_PLANS, SUBSCRIBED_TEST_USERS, tierLabels } from "../services/websiteTierPlans.js";
import { rateLimit } from "../middleware/security.js";
import { websitePaymentQuote } from "../services/paymentQuote.js";
import { subscriptionManagementLink } from "../lib/paystack.js";
import { reconcilePurchaseSubscription } from "../services/paystackEvents.js";
import { countryForIp } from "../lib/geoCountry.js";
import { resolveCurrency } from "../services/websitePricing.js";
import { settleFromProvider } from "../services/payments.js";
import { productionPaymentFilter } from "../lib/paymentMode.js";
import { issueToken } from "../services/accountAccess.js";
import { customerAppUrl } from "../services/emailSender.js";
import { RETAINER_PRODUCT_KEYS, startRetainerPurchase, type RetainerPlanKey } from "../services/retainerCheckout.js";

/**
 * The product catalogue: one door for the public website, one for the office.
 */

export const publicProductsRouter = Router();

publicProductsRouter.get("/products", async (req, res, next) => {
  try {
    const catalogue = await publicCatalogue();
    // The page quotes whatever this says, with no switch of its own: Ghana in
    // cedis, everywhere else in dollars, and cedis whenever dollars cannot be
    // charged. The answer now depends on who is asking, so no shared cache may
    // keep one visitor's currency for the next.
    catalogue.defaultCurrency = resolveCurrency({ country: countryHint(req) });
    res
      .set("Cache-Control", "private, max-age=120")
      .set("Access-Control-Allow-Origin", "*")
      .set("Vary", "Origin")
      .json(catalogue);
  } catch (err) {
    next(err);
  }
});

publicProductsRouter.options("/products", (_req, res) => {
  res.set("Access-Control-Allow-Origin", "*").set("Access-Control-Allow-Methods", "GET, OPTIONS").status(204).end();
});

export const purchaseInput = z.object({
  productKey: z.enum(["website-builder", "website-care", "managed-website"]),
  billingCycle: z.enum(["monthly", "annual"]).optional().default("monthly"),
  recurringConsent: z.literal(true),
  quoteId: z.string().regex(/^[a-f0-9]{64}$/),
  checkoutKey: z.string().uuid(),
  businessName: z.string().trim().min(2).max(160),
  contactName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().max(40).optional(),
  websiteUrl: z.string().trim().url().max(500),
  notes: z.string().trim().max(2000).optional(),
  /**
   * What the customer was quoted in, and where they are.
   *
   * These were absent, and a zod object drops what it does not name — so the
   * checkout could not have sent them even had the form collected them, and
   * every purchase anywhere in the world resolved to cedis.
   */
  currency: z.enum(["GHS", "USD"]).optional(),
  country: z.string().trim().max(60).optional(),
  callbackUrl: z.string().trim().url().max(1000).optional(),
});

/**
 * Where the request appears to come from, when the form did not say.
 *
 * Cloudflare and Vercel both put a two-letter country on a request. This API
 * is behind neither, so when no header arrives the caller's address is looked
 * up in the country database this server carries (see lib/geoCountry.ts). It
 * is a hint: an explicit currency sent by the checkout always wins, and
 * `resolveCurrency` applies that precedence. Somebody behind a VPN gets the
 * wrong default, which is the right failure for a price display.
 */
import { extractGeoHints, extractClientIp } from "../lib/demoGeo.js";

/**
 * Where the request appears to come from, when the form did not say.
 *
 * Cloudflare and Vercel both put a two-letter country on a request. When
 * present, edge headers win. When absent, the real caller address is extracted
 * and looked up in the MaxMind country database.
 */
export function countryHint(req: { headers: Record<string, unknown>; ip?: string; socket?: { remoteAddress?: string } }): string | null {
  const hints = extractGeoHints(req);
  if (hints.country) return hints.country;
  const ip = extractClientIp(req);
  return countryForIp(ip);
}

const websiteCheckInput = z.object({
  websiteUrl: z.string().trim().min(3).max(500),
});

const bookingInput = z.object({
  businessName: z.string().trim().min(2).max(160), contactName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(200), phone: z.string().trim().min(7).max(40), websiteUrl: z.string().trim().url().max(500),
  reason: z.string().trim().min(2).max(500), goals: z.string().trim().min(10).max(3000), notes: z.string().trim().max(2000).optional(),
  requestedAt: z.coerce.date().refine(value => value.getTime() > Date.now(), "Choose a future consultation time."),
});
const commerceRateLimit = rateLimit({ windowMs: 60 * 60_000, max: 10, message: "Too many purchase or booking attempts. Try again in {minutes}." });
const websiteCheckRateLimit = rateLimit({ windowMs: 15 * 60_000, max: 25, message: "Too many website scan requests. Try again in {minutes}." });
const paymentStatusRateLimit = rateLimit({ windowMs: 60_000, max: 30, message: "Too many payment checks. Try again in {minutes}." });

publicProductsRouter.get("/website-payment-quote", paymentStatusRateLimit, async (req, res, next) => {
  try {
    publicCors(req, res); res.set("Cache-Control", "no-store");
    const input = z.object({
      productKey: z.enum(["website-builder", "website-care", "managed-website"]),
      billingCycle: z.enum(["monthly", "annual"]),
      currency: z.enum(["GHS", "USD"]).optional(),
      country: z.string().trim().max(60).optional(),
    }).parse(req.query);
    res.json(await websitePaymentQuote(input.productKey, input.billingCycle, {
      currency: input.currency,
      country: input.country ?? countryHint(req),
    }));
  } catch (error) { next(error); }
});

publicProductsRouter.post("/website-payment-status", paymentStatusRateLimit, async (req, res, next) => {
  try {
    publicCors(req, res); res.set("Cache-Control", "no-store");
    const input = z.object({
      checkoutKey: z.string().uuid().optional(),
      reference: z.string().trim().max(120).optional(),
    }).refine(data => Boolean(data.checkoutKey || data.reference), {
      message: "Either checkoutKey or reference is required.",
    }).parse(req.body ?? {});

    const ref = input.reference?.trim();
    if (ref) {
      try {
        await settleFromProvider(ref, "paystack");
      } catch {
        // Already settled or provider check pending; continue checking database
      }
    }

    const purchaseFields = { id: true, paymentMode: true, setupPaidAt: true, status: true, billingState: true, email: true, contactName: true, userId: true, invoiceId: true, accountCreated: true } as const;
    let purchase = null;
    // Whether the caller holds the checkout key. It is a UUID the checkout page
    // made and kept in its own sessionStorage, and it never appears in a URL, so
    // holding it means being the browser that bought. The Paystack reference is
    // nothing like that: it rides in the callback address, so it sits in browser
    // history, in Referer headers and on the receipt. It may ask whether a
    // payment landed; it may not be handed the account.
    let heldCheckoutKey = false;
    if (input.checkoutKey) {
      purchase = await prisma.websitePurchase.findUnique({
        where: { checkoutKey: input.checkoutKey },
        select: purchaseFields,
      });
      heldCheckoutKey = Boolean(purchase);
    }

    if (!purchase && ref) {
      const attempt = await prisma.paymentAttempt.findUnique({ where: { reference: ref } });
      const invoice = attempt
        ? await prisma.invoice.findUnique({ where: { id: attempt.invoiceId } })
        : await prisma.invoice.findFirst({ where: { paymentRef: ref } });
      if (invoice) {
        purchase = await prisma.websitePurchase.findFirst({
          where: { invoiceId: invoice.id },
          select: purchaseFields,
        });
      }
    }

    if (!purchase) return res.status(404).json({ error: "Checkout not found." });

    const isPaid = Boolean(purchase.setupPaidAt) && (!productionPaymentFilter().paymentMode || purchase.paymentMode === "live");
    if (!isPaid) {
      return res.json({ paid: false, status: purchase.status, billingState: purchase.billingState });
    }

    // A reference alone learns that it was paid, and nothing about who paid:
    // no address, no name, no token. The buyer still has the set-password link
    // that was emailed to them, and the page says to use it.
    if (!heldCheckoutKey) {
      return res.json({ paid: true, status: purchase.status, billingState: purchase.billingState, token: null, setPasswordUrl: null });
    }

    // A set-password token, straight to the browser, is only safe for the
    // account this purchase itself created and only while it has no password.
    // Never look a user up by the purchase email: anybody can type any email
    // into checkout, and that would hand them a token for the owner's account.
    // `userId` is not enough either: checkout attaches the purchase to whatever
    // account already has the typed address, so a staff member added without a
    // password, or somebody invited and not yet signed in, would be handed to
    // whoever paid. `accountCreated` is the purchase saying it made the account.
    // Everyone else gets the emailed link, which proves they own the inbox.
    const account = purchase.userId && purchase.accountCreated
      ? await prisma.user.findUnique({ where: { id: purchase.userId }, select: { id: true, passwordHash: true } })
      : null;
    const token = account && !account.passwordHash ? await issueToken(account.id, "SET_PASSWORD", { viaBrowser: true }) : null;

    const base = paymentReturnBase(
      (req.headers.origin || req.get("origin") || req.get("referer") || "").toString(),
      process.env.NODE_ENV === "production",
      customerAppUrl(),
    );

    const setPasswordUrl = token
      ? `${base}/set-password?token=${encodeURIComponent(token)}&email=${encodeURIComponent(purchase.email)}&onboarding=true`
      : null;

    res.json({
      paid: true,
      status: purchase.status,
      billingState: purchase.billingState,
      email: purchase.email,
      name: purchase.contactName,
      token,
      setPasswordUrl,
    });
  } catch (error) { next(error); }
});

/**
 * Where the payment-return link points. A local checkout page is sent back to
 * itself so the flow can be followed on one machine; in production the link is
 * always the customer app. `Origin` and `Referer` are whatever the caller wrote,
 * so in production they must never decide where a set-password link goes.
 */
export function paymentReturnBase(origin: string, production: boolean, fallback: string): string {
  if (production) return fallback;
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") return `${parsed.protocol}//${parsed.host}`;
  } catch {
    // Not a URL: keep the default.
  }
  return fallback;
}

function publicCors(req: { headers: { origin?: string } }, res: { set: (field: string, value: string) => unknown }) {
  const origin = req.headers.origin;
  if (origin && ["https://dakyx.com", "https://www.dakyx.com", "https://dakyxtech.com", "https://www.dakyxtech.com", "https://dakyworld.com", "https://www.dakyworld.com", "http://localhost:5173", "http://localhost:3000"].includes(origin)) res.set("Access-Control-Allow-Origin", origin);
  else res.set("Access-Control-Allow-Origin", "*");
  res.set("Vary", "Origin");
}

publicProductsRouter.post("/website-check", websiteCheckRateLimit, async (req, res, next) => {
  try {
    publicCors(req, res);
    const { websiteUrl } = websiteCheckInput.parse(req.body ?? {});
    const inspection = await inspectPublicWebsite(websiteUrl);
    res.json(inspection);
  } catch (err) {
    next(err);
  }
});

publicProductsRouter.post("/website-purchases", commerceRateLimit, async (req, res, next) => {
  try {
    publicCors(req, res);
    const input = purchaseInput.parse(req.body);
    // The form's answer first, then the network's. `resolveCurrency` decides
    // between them; this only makes sure it has both to decide from.
    res.status(201).json(await startWebsitePurchase({ ...input, country: input.country ?? countryHint(req) }));
  } catch (err) { next(err); }
});

const retainerPurchaseInput = z.object({
  plan: z.enum(Object.keys(RETAINER_PRODUCT_KEYS) as [RetainerPlanKey, ...RetainerPlanKey[]]),
  billingCycle: z.enum(["monthly", "annual"]).default("monthly"),
  recurringConsent: z.literal(true),
  businessName: z.string().trim().min(2).max(160),
  contactName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().max(40).optional(),
  notes: z.string().trim().max(2000).optional(),
  callbackUrl: z.string().trim().url().max(1000).optional(),
});

/** A monthly plan off the pricing page: the first month is paid on Paystack, and paying starts the plan. */
publicProductsRouter.post("/retainer-purchases", commerceRateLimit, async (req, res, next) => {
  try {
    publicCors(req, res);
    const { recurringConsent: _consent, ...input } = retainerPurchaseInput.parse(req.body ?? {});
    res.status(201).json(await startRetainerPurchase(input));
  } catch (err) { next(err); }
});

publicProductsRouter.post("/managed-bookings", commerceRateLimit, async (req, res, next) => {
  try { publicCors(req, res); const booking = await createManagedBooking(bookingInput.parse(req.body)); res.status(201).json({ id: booking.id, status: booking.status, requestedAt: booking.requestedAt }); }
  catch (err) { next(err); }
});

publicProductsRouter.options(["/website-check", "/website-purchases", "/retainer-purchases", "/website-payment-status", "/managed-bookings"], (req, res) => {
  publicCors(req, res); res.set("Access-Control-Allow-Methods", "POST, OPTIONS").set("Access-Control-Allow-Headers", "Content-Type").status(204).end();
});

export const productsRouter = Router();

const TIER_MAP: Record<string, "EDITOR" | "CARE" | "MANAGED"> = {
  "website-builder": "EDITOR",
  "website-care": "CARE",
  "managed-website": "MANAGED",
};

productsRouter.get("/", requirePermission("website.view"), async (_req, res, next) => {
  try {
    const products = await listProducts();
    res.json({
      products: products.map((product) => {
        const tierKey = TIER_MAP[product.key] ?? "EDITOR";
        const tierDef = WEBSITE_TIER_PLANS[tierKey];
        return {
          key: product.key,
          name: product.name,
          tagline: product.tagline,
          currency: product.currency,
          monthlyPrice: product.monthlyPrice.toFixed(2),
          standardMonthlyPrice: tierDef.standardMonthlyPrice.toFixed(2),
          priceDisplay: tierLabels(tierDef.tier).priceDisplay,
          promoMonths: tierDef.promoMonths,
          storageQuotaLabel: tierDef.storageQuotaLabel,
          maxUploadLabel: tierDef.maxUploadLabel,
          importsLimitLabel: tierDef.importsLimitLabel,
          editsLimitLabel: tierDef.editsLimitLabel,
          aiPromptsLimitLabel: tierDef.aiPromptsLimitLabel,
          featureHighlights: tierDef.featureHighlights,
          restrictedFeatures: tierDef.restrictedFeatures,
          setupPrice: product.setupPrice ? product.setupPrice.toFixed(2) : null,
          publicPath: product.publicPath,
          active: product.active,
          updatedAt: product.updatedAt,
          updatedBy: product.updatedBy,
        };
      }),
      testUsers: SUBSCRIBED_TEST_USERS,
      /** Said here so the screen states the rule rather than inventing wording. */
      includedWithRetainer: `Every client on an active retainer gets all products at no charge. Promotional pricing runs for the first 3 months and then reverts to the standard rate: ${["EDITOR", "CARE", "MANAGED"].map((tier) => `${tierLabels(tier as "EDITOR").name} ${tierLabels(tier as "EDITOR").priceDisplay}`).join(", ")}.`,
    });
  } catch (err) {
    next(err);
  }
});

productsRouter.get("/website-commerce", requirePermission("website.manage"), async (_req, res, next) => {
  try { res.json(await listWebsiteCommerce()); } catch (err) { next(err); }
});

productsRouter.post("/website-commerce/purchases/:id/manage-billing", requirePermission("website.manage"), async (req, res, next) => {
  try {
    const purchase = await prisma.websitePurchase.findUnique({ where: { id: req.params.id } });
    if (!purchase?.providerSubscriptionCode) return res.status(409).json({ error: "No subscription is available to manage." });
    res.set("Cache-Control", "no-store").json({ url: await subscriptionManagementLink(purchase.providerSubscriptionCode) });
  } catch (error) { next(error); }
});

productsRouter.post("/website-commerce/purchases/:id/reconcile-billing", requirePermission("website.manage"), async (req, res, next) => {
  try {
    const { subscriptionCode } = z.object({ subscriptionCode: z.string().regex(/^SUB_[a-zA-Z0-9]+$/) }).parse(req.body);
    await reconcilePurchaseSubscription(req.params.id, subscriptionCode);
    res.json({ reconciled: true });
  } catch (error) { next(error); }
});

productsRouter.patch("/website-commerce/purchases/:id", requirePermission("website.manage"), async (req, res, next) => {
  try {
    const { status } = z.object({ status: z.enum(["PAYMENT_PENDING", "SETUP_PAID", "SETUP_IN_PROGRESS", "READY", "ACTIVE", "FAILED", "CANCELLED"]) }).parse(req.body);
    res.json(await updatePurchaseStatus(req.params.id, status));
  } catch (err) { next(err); }
});

productsRouter.patch("/website-commerce/bookings/:id", requirePermission("website.manage"), async (req, res, next) => {
  try {
    const body = z.object({ status: z.enum(["REQUESTED", "CONFIRMED", "COMPLETED", "CANCELLED"]).optional(), requestedAt: z.coerce.date().optional(), adminNotes: z.string().max(3000).optional() }).parse(req.body);
    res.json(await updateBooking(req.params.id, body));
  } catch (err) { next(err); }
});

const priceInput = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  tagline: z.string().trim().max(300).optional(),
  monthlyPrice: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, "Enter an amount like 3 or 3.00").optional(),
  setupPrice: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/).nullable().optional(),
  currency: z.string().trim().length(3).regex(/^[A-Z]{3}$/).optional(),
  publicPath: z.string().trim().max(200).regex(/^\/[a-z0-9/-]*$/i, "Use a path like /website-builder").optional(),
  active: z.boolean().optional(),
});

productsRouter.patch("/:key", requirePermission("website.manage"), async (req, res, next) => {
  try {
    const body = priceInput.parse(req.body);
    const before = await prisma.product.findUnique({ where: { key: req.params.key } });
    if (!before) {
      res.status(404).json({ error: "There is no product with that key." });
      return;
    }

    const product = await updateProduct(req.params.key, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.tagline === undefined ? {} : { tagline: body.tagline }),
      ...(body.monthlyPrice === undefined ? {} : { monthlyPrice: body.monthlyPrice }),
      ...(body.setupPrice === undefined ? {} : { setupPrice: body.setupPrice }),
      ...(body.currency === undefined ? {} : { currency: body.currency }),
      ...(body.publicPath === undefined ? {} : { publicPath: body.publicPath }),
      ...(body.active === undefined ? {} : { active: body.active }),
      updatedBy: req.dbUser?.id ? { connect: { id: req.dbUser.id } } : { disconnect: true },
    });

    const moved =
      before.monthlyPrice.toFixed(2) !== product.monthlyPrice.toFixed(2) ||
      (before.setupPrice?.toFixed(2) ?? null) !== (product.setupPrice?.toFixed(2) ?? null) ||
      before.currency !== product.currency;

    res.json({
      key: product.key,
      name: product.name,
      tagline: product.tagline,
      currency: product.currency,
      monthlyPrice: product.monthlyPrice.toFixed(2),
      setupPrice: product.setupPrice ? product.setupPrice.toFixed(2) : null,
      publicPath: product.publicPath,
      active: product.active,
      updatedAt: product.updatedAt,
      priceMoved: moved,
    });
  } catch (err) {
    next(err);
  }
});
