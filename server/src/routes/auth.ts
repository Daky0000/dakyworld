import { Router } from "express";
import { clearLoginAttempts, loginAccountRateLimit, loginRateLimit, rateLimit } from "../middleware/security.js";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { hashPassword, verifyPassword } from "../lib/password.js";
import { assertPasswordAcceptable, WeakPasswordError } from "../lib/passwordPolicy.js";
import { decryptSecret, encryptSecret } from "../lib/secrets.js";
import {
  clearSessionCookie,
  createSession,
  listSessionsFor,
  revokeAllSessionsFor,
  revokeOtherSessions,
  revokeSession,
  setSessionCookie,
} from "../lib/session.js";
import { issueChallenge, readChallenge } from "../lib/mfaChallenge.js";
import { consumeRecoveryCode, generateRecoveryCodes, generateTotpSecret, totpUri, verifyTotp } from "../lib/totp.js";
import { requireAuth } from "../middleware/auth.js";
import { WITH_ACCESS, effectivePermissions } from "../lib/accessRoles.js";
import { COMPANY } from "../services/dakyworld.js";
import {
  completePasswordFromToken,
  requestPasswordReset,
  sendEmailVerification,
  verifyEmailFromToken,
} from "../services/accountAccess.js";
import { requestAccountDeletion } from "../services/websiteDeletion.js";
import { WebsiteError } from "../services/website/site.js";

export const authRouter = Router();
// Credential-management routes explicitly reload secrets; ordinary session reads do not.
authRouter.use((req, _res, next) => {
  if (!req.dbUser || ["/me", "/logout", "/login", "/login/2fa"].includes(req.path)) return next();
  void prisma.user.findUnique({ where: { id: req.dbUser.id }, include: WITH_ACCESS }).then(user => {
    req.dbUser = user?.active ? user : undefined;
    next();
  }, next);
});

const loginInput = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(200),
});

/**
 * What the client gets back about whoever is signed in. Never the row — that
 * carries the hash and the TOTP secret.
 *
 * `permissions` is the resolved set, and the client draws its entire navigation
 * from it. Sending the role name alone would push the client into re-deriving
 * "so what does an Operations & Finance actually see" from a copy of the rules,
 * which is exactly the duplicated permission table this whole change removed
 * from `Layout.tsx`.
 */
function publicUser(user: {
  id: string;
  name: string;
  email: string;
  role: string;
  totpConfirmedAt: Date | null;
  extraPermissions: string[];
  deniedPermissions: string[];
  accessRole: { id: string; name: string; external: boolean; superAdmin: boolean; permissions: string[] } | null;
  uiState?: unknown;
}) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    twoFactorEnabled: Boolean(user.totpConfirmedAt),
    roleId: user.accessRole?.id ?? null,
    roleName: user.accessRole?.name ?? null,
    external: Boolean(user.accessRole?.external),
    // The Owner role itself, for the few screens no permission can open (Website cloner).
    owner: Boolean(user.accessRole?.superAdmin) && !user.accessRole?.external,
    permissions: [...effectivePermissions(user)].sort(),
    // Which tours and welcome steps this person has already seen, so a guide
    // finished on one device is not offered again on another.
    uiState: user.uiState && typeof user.uiState === "object" && !Array.isArray(user.uiState) ? user.uiState : {},
  };
}

/**
 * Failures are deliberately indistinguishable — unknown address, no password
 * set, deactivated account and wrong password all return the same message, so
 * this can't be used to enumerate who has an account.
 */
authRouter.post("/login", loginRateLimit, loginAccountRateLimit, async (req, res, next) => {
  try {
    const parsed = loginInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Email and password are required" });

    const email = parsed.data.email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email }, include: WITH_ACCESS });
    const ok = user?.active ? await verifyPassword(parsed.data.password, user.passwordHash) : false;

    if (!ok || !user) {
      // Spend roughly the same time on a miss as on a hit, so response timing
      // doesn't reveal whether the address exists.
      if (!user) await hashPassword(parsed.data.password);
      return res.status(401).json({ error: "Incorrect email or password" });
    }

    // The password was right but it is not, on its own, a session. Note that
    // the attempt counters are *not* cleared here: a correct password with no
    // second factor is exactly what a credential-stuffing run produces, and
    // forgiving it would hand an attacker a fresh allowance for guessing codes.
    if (user.totpConfirmedAt) {
      return res.json({ mfaRequired: true, challenge: issueChallenge(user.id) });
    }

    // Signing in successfully clears the counter, so a person who mistyped
    // twice and then got it right isn't locked out by their own attempts.
    await clearLoginAttempts(req);
    setSessionCookie(res, await createSession(user.id));
    res.json(publicUser(user));
  } catch (err) {
    next(err);
  }
});

/**
 * The second half of a login. Rate limited harder than the password step: six
 * digits is a million possibilities, and a limiter is the only thing standing
 * between that and an attacker who already has the password.
 */
const mfaAttemptLimit = rateLimit({
  windowMs: 15 * 60_000,
  max: 8,
  message: "Too many codes tried. Try again in {minutes}.",
});

const mfaLoginInput = z.object({
  challenge: z.string().min(1).max(500),
  code: z.string().min(1).max(40),
});

authRouter.post("/login/2fa", mfaAttemptLimit, async (req, res, next) => {
  try {
    const parsed = mfaLoginInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "That code is not the right shape" });

    const userId = readChallenge(parsed.data.challenge);
    if (!userId) return res.status(401).json({ error: "That sign-in has expired. Start again." });

    const user = await prisma.user.findUnique({ where: { id: userId }, include: WITH_ACCESS });
    if (!user?.active || !user.totpConfirmedAt || !user.totpSecret) {
      return res.status(401).json({ error: "That sign-in has expired. Start again." });
    }

    const secret = decryptSecret(user.totpSecret);
    if (!secret) {
      // APP_SECRET was rotated out from under the stored secret. Say so
      // plainly — the alternative is an Owner locked out by a message that
      // reads as "your authenticator is wrong".
      return res.status(500).json({
        error: "The stored second-factor secret can no longer be read (APP_SECRET changed). An Owner must reset it.",
      });
    }

    const step = verifyTotp(secret, parsed.data.code);
    if (step !== null) {
      // A code is single-use. Without this, one lifted off a phishing page
      // stays good for the rest of its thirty seconds.
      if (user.totpLastStep !== null && step <= user.totpLastStep) {
        return res.status(401).json({ error: "That code has already been used. Wait for the next one." });
      }
      await prisma.user.update({ where: { id: user.id }, data: { totpLastStep: step } });
    } else {
      const remaining = consumeRecoveryCode(parsed.data.code, user.totpRecoveryHashes);
      if (!remaining) return res.status(401).json({ error: "That code is not right" });
      await prisma.user.update({ where: { id: user.id }, data: { totpRecoveryHashes: remaining } });
    }

    await clearLoginAttempts(req);
    mfaAttemptLimit.forgive(req);
    setSessionCookie(res, await createSession(user.id));
    res.json({ ...publicUser(user), recoveryCodesRemaining: user.totpRecoveryHashes.length });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/logout", async (req, res, next) => {
  try {
    if (req.sessionToken) await revokeSession(req.sessionToken);
    clearSessionCookie(res);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** The client calls this on load to decide between the app and the login screen. */
authRouter.get("/me", requireAuth, (req, res) => {
  res.json(publicUser(req.dbUser!));
});

const passwordChangeInput = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(1).max(200),
});

authRouter.post("/password", requireAuth, async (req, res, next) => {
  try {
    const parsed = passwordChangeInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Both the current and the new password are required" });

    const user = req.dbUser!;
    if (process.env.OWNER_EMAIL?.trim().toLowerCase() === user.email) {
      // bootstrapOwner would overwrite this on the next deploy, so refusing is
      // kinder than silently reverting it.
      return res.status(409).json({
        error: "This account's password is set by OWNER_PASSWORD in Railway — change it there and redeploy",
      });
    }

    if (!(await verifyPassword(parsed.data.currentPassword, user.passwordHash))) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    assertPasswordAcceptable(parsed.data.newPassword, { email: user.email, name: user.name });

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(parsed.data.newPassword) },
    });
    // Drop every session including this one — a password change should end
    // any session an attacker might already hold.
    await revokeAllSessionsFor(user.id);
    clearSessionCookie(res);
    res.status(204).end();
  } catch (err) {
    if (err instanceof WeakPasswordError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// --- Second factor, for the account that is already signed in ----------------

/**
 * Enrolment is two steps on purpose. `/2fa/setup` mints a secret and stores it
 * *unconfirmed*; only a correct code from the app confirms it. Storing it
 * enabled in one step is how somebody locks themselves out of their own system
 * with a mistyped QR scan.
 */
authRouter.get("/2fa", requireAuth, (req, res) => {
  const user = req.dbUser!;
  res.json({
    enabled: Boolean(user.totpConfirmedAt),
    pending: Boolean(user.totpSecret && !user.totpConfirmedAt),
    enabledAt: user.totpConfirmedAt,
    recoveryCodesRemaining: user.totpRecoveryHashes.length,
  });
});

authRouter.post("/2fa/setup", requireAuth, async (req, res, next) => {
  try {
    const user = req.dbUser!;
    if (user.totpConfirmedAt) {
      return res.status(409).json({ error: "Two-factor is already on. Turn it off first to re-enrol." });
    }

    const secret = generateTotpSecret();
    await prisma.user.update({
      where: { id: user.id },
      data: { totpSecret: encryptSecret(secret), totpConfirmedAt: null, totpLastStep: null },
    });

    // The secret is shown once, here, because there is nowhere else it could
    // come from — the user has to type it into their authenticator.
    res.json({ secret, uri: totpUri(secret, user.email, COMPANY.displayName) });
  } catch (err) {
    next(err);
  }
});

const codeInput = z.object({ code: z.string().min(1).max(40) });

authRouter.post("/2fa/confirm", requireAuth, mfaAttemptLimit, async (req, res, next) => {
  try {
    const parsed = codeInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter the six-digit code" });

    const user = req.dbUser!;
    if (user.totpConfirmedAt) return res.status(409).json({ error: "Two-factor is already on." });
    if (!user.totpSecret) return res.status(409).json({ error: "Start again — there is no enrolment in progress." });

    const secret = decryptSecret(user.totpSecret);
    const step = secret ? verifyTotp(secret, parsed.data.code) : null;
    if (step === null) return res.status(400).json({ error: "That code is not right. Check your phone's clock and try the next one." });

    const { codes, hashes } = generateRecoveryCodes();
    await prisma.user.update({
      where: { id: user.id },
      data: { totpConfirmedAt: new Date(), totpRecoveryHashes: hashes, totpLastStep: step },
    });
    mfaAttemptLimit.forgive(req);

    // Shown once and never again — they are stored as hashes, so this response
    // is the only time they exist in readable form.
    res.json({ enabled: true, recoveryCodes: codes });
  } catch (err) {
    next(err);
  }
});

const disableInput = z.object({
  password: z.string().min(1).max(200),
  code: z.string().min(1).max(40),
});

/**
 * Turning it off needs both factors. Requiring only the session would mean a
 * stolen session could strip the protection that the theft was supposed to run
 * into.
 */
authRouter.post("/2fa/disable", requireAuth, mfaAttemptLimit, async (req, res, next) => {
  try {
    const parsed = disableInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Your password and a current code are both required" });

    const user = req.dbUser!;
    if (!user.totpConfirmedAt || !user.totpSecret) return res.status(409).json({ error: "Two-factor is not on." });
    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      return res.status(401).json({ error: "That password is not right" });
    }

    const secret = decryptSecret(user.totpSecret);
    const matched = secret ? verifyTotp(secret, parsed.data.code) !== null : false;
    const byRecovery = !matched && consumeRecoveryCode(parsed.data.code, user.totpRecoveryHashes) !== null;
    if (!matched && !byRecovery) return res.status(401).json({ error: "That code is not right" });

    await prisma.user.update({
      where: { id: user.id },
      data: { totpSecret: null, totpConfirmedAt: null, totpRecoveryHashes: [], totpLastStep: null },
    });
    mfaAttemptLimit.forgive(req);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** A fresh set, which invalidates the old sheet. Needs the password, because the old sheet may be what an attacker has. */
authRouter.post("/2fa/recovery-codes", requireAuth, async (req, res, next) => {
  try {
    const parsed = z.object({ password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Your password is required" });

    const user = req.dbUser!;
    if (!user.totpConfirmedAt) return res.status(409).json({ error: "Two-factor is not on." });
    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      return res.status(401).json({ error: "That password is not right" });
    }

    const { codes, hashes } = generateRecoveryCodes();
    await prisma.user.update({ where: { id: user.id }, data: { totpRecoveryHashes: hashes } });
    res.json({ recoveryCodes: codes });
  } catch (err) {
    next(err);
  }
});

/* ----------------------------------------------- what you have been shown -- */

const tourRecord = z.object({
  status: z.enum(["done", "dismissed", "started"]),
  step: z.number().int().min(0).max(50).optional(),
  at: z.string().max(40),
}).strict();
const uiStatePatch = z.object({
  tours: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), tourRecord).optional(),
  welcome: z.object({
    status: z.enum(["done", "skipped"]),
    at: z.string().max(40),
    /** The onboarding's last question — one of the answers it offers, never free text. */
    heardFrom: z.enum(["search", "ai", "friend", "whatsapp", "instagram", "facebook", "youtube", "linkedin", "tiktok", "event", "other"]).optional(),
    /** What the website is for, as chosen in the onboarding. */
    purpose: z.enum(["business", "store", "portfolio", "organisation"]).optional(),
  }).strict().optional(),
  checklist: z.object({ hidden: z.boolean() }).strict().optional(),
}).strict();
const STATUS_RANK = { started: 0, dismissed: 1, done: 2 } as const;

/**
 * Records tour and welcome progress (client: lib/uiState.ts). Merged under a
 * row lock, so two tabs finishing different tours both stick, and a late
 * "started" from a slow tab never turns a finished tour back on.
 */
authRouter.patch("/ui-state", requireAuth, async (req, res, next) => {
  try {
    const parsed = uiStatePatch.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "That is not a progress record this app keeps." });
    const userId = req.dbUser!.id;
    const merged = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ uiState: unknown }>>`SELECT "uiState" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      const raw = rows[0]?.uiState;
      const current = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as {
        tours?: Record<string, z.infer<typeof tourRecord>>;
        welcome?: unknown;
        checklist?: unknown;
      };
      const tours = { ...(current.tours ?? {}) };
      for (const [id, record] of Object.entries(parsed.data.tours ?? {})) {
        const before = tours[id];
        tours[id] = before && record.status === "started" && STATUS_RANK[before.status] > 0 ? before : record;
      }
      // Bounded: tours are a fixed list in the client, so anything past this
      // many is not progress, it is somebody filling a column.
      if (Object.keys(tours).length > 30) throw Object.assign(new Error("Too many tour records."), { status: 400 });
      const next = {
        ...current,
        tours,
        ...(parsed.data.welcome ? { welcome: parsed.data.welcome } : {}),
        ...(parsed.data.checklist ? { checklist: parsed.data.checklist } : {}),
      };
      await tx.user.update({ where: { id: userId }, data: { uiState: next as Prisma.InputJsonValue } });
      return next;
    });
    res.json(merged);
  } catch (err) {
    if ((err as { status?: number }).status === 400) return res.status(400).json({ error: (err as Error).message });
    next(err);
  }
});

/* ------------------------------------------------ where you are signed in -- */

authRouter.get("/sessions", requireAuth, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store").json({ sessions: await listSessionsFor(req.dbUser!.id, req.sessionToken) });
  } catch (err) {
    next(err);
  }
});

/** "Sign out everywhere else" — the answer to a session you do not recognise. */
authRouter.post("/sessions/revoke-others", requireAuth, async (req, res, next) => {
  try {
    if (!req.sessionToken) return res.status(409).json({ error: "This request did not come from a signed-in browser." });
    res.json({ revoked: await revokeOtherSessions(req.dbUser!.id, req.sessionToken) });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------ closing an account -- */

const accountDeletionLimit = rateLimit({
  windowMs: 15 * 60_000,
  max: 5,
  message: "Too many attempts. Try again in {minutes}.",
  key: (req) => req.dbUser?.id ?? req.ip ?? "anonymous",
});

/**
 * A customer closing their own account (services/websiteDeletion.ts). Needs the
 * password, so a session left open on a shared computer cannot do it, and the
 * word DELETE, so it is not one stray click. Signs them out on the way.
 */
authRouter.post("/account/delete", requireAuth, accountDeletionLimit, async (req, res, next) => {
  try {
    const parsed = z.object({ password: z.string().min(1).max(200), confirm: z.string() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Your password is required." });
    if (parsed.data.confirm.trim() !== "DELETE") return res.status(400).json({ error: "Type DELETE in capitals to confirm. Nothing has been deleted." });
    const user = req.dbUser!;
    const result = await requestAccountDeletion({ ...user, external: Boolean(user.accessRole?.external) }, parsed.data.password);
    clearSessionCookie(res);
    res.json({
      ok: true,
      deletesOn: result.deletesOn,
      websites: result.websites,
      message: `Your account is closed and you have been signed out. Your details will be erased on ${result.deletesOn.toISOString().slice(0, 10)}; write to info@dakyx.com before then if you change your mind.`,
    });
  } catch (err) {
    if (err instanceof WebsiteError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/* ------------------------------------------- getting in without an Owner -- */

/**
 * The three links from services/accountAccess.ts, as routes.
 *
 * All four answer the same way whether or not the address is known. A reset
 * form that says "no such account" is an account-existence oracle, and one
 * that says "check your inbox" either way costs the honest user nothing.
 */

const resetRequestLimit = rateLimit({
  windowMs: 60 * 60_000,
  max: 5,
  message: "Too many password reset requests. Try again in {minutes}.",
});
const tokenAttemptLimit = rateLimit({
  windowMs: 15 * 60_000,
  max: 20,
  message: "Too many attempts. Try again in {minutes}.",
});

authRouter.post("/password/forgot", resetRequestLimit, async (req, res, next) => {
  try {
    const { email } = z.object({ email: z.string().email().max(200) }).parse(req.body ?? {});
    await requestPasswordReset(email);
    res.json({ ok: true, message: "If that address has an account, a reset link is on its way." });
  } catch (err) {
    next(err);
  }
});

/**
 * Sets a password from a reset link or from the first-password link a purchase
 * sends, and signs the person straight in — asking somebody to type the
 * password they have just chosen into a second form achieves nothing.
 */
authRouter.post("/password/token", tokenAttemptLimit, async (req, res, next) => {
  try {
    const { token, password, kind } = z
      .object({
        token: z.string().min(10).max(500),
        password: z.string().min(10).max(200),
        kind: z.enum(["PASSWORD_RESET", "SET_PASSWORD"]).default("SET_PASSWORD"),
      })
      .parse(req.body ?? {});
    await assertPasswordAcceptable(password);
    const user = await completePasswordFromToken(token, password, kind);
    const session = await createSession(user.id);
    setSessionCookie(res, session);
    const full = await prisma.user.findUnique({ where: { id: user.id }, include: WITH_ACCESS });
    res.json({ ok: true, user: full ? publicUser(full) : null });
  } catch (err) {
    if (err instanceof WeakPasswordError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

authRouter.post("/email/verify", tokenAttemptLimit, async (req, res, next) => {
  try {
    const { token } = z.object({ token: z.string().min(10).max(500) }).parse(req.body ?? {});
    const user = await verifyEmailFromToken(token);
    res.json({ ok: true, email: user.email, verifiedAt: user.emailVerifiedAt });
  } catch (err) {
    next(err);
  }
});

/** Asks for a new confirmation email, for somebody who never opened the first. */
authRouter.post("/email/verify/resend", requireAuth, resetRequestLimit, async (req, res, next) => {
  try {
    const user = req.dbUser!;
    if (user.emailVerifiedAt) return res.json({ ok: true, alreadyVerified: true });
    await sendEmailVerification(user);
    res.json({ ok: true, alreadyVerified: false });
  } catch (err) {
    next(err);
  }
});
