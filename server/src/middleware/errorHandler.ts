import type { NextFunction, Request, Response } from "express";
import * as Sentry from "@sentry/node";
import { AnalystError } from "../lib/claude.js";
import { ApifyError } from "../lib/apify.js";
import { WhatsAppError } from "../lib/whatsapp.js";
import { HubtelError } from "../lib/hubtel.js";
import { MessagingError } from "../services/messageSender.js";
import { BudgetExceeded } from "../services/budgets.js";
import { WebsiteError } from "../services/website/site.js";
import { GitHubError, GitHubNotConfiguredError } from "../lib/github.js";
import { PaystackError } from "../lib/paystack.js";
import { PaymentRefused } from "../services/payments.js";
import { PaymentEnvironmentError } from "../lib/paymentMode.js";
import { CapacityError } from "../lib/capacity.js";
import { firstLine, reportServerError } from "../services/opsAlert.js";

/**
 * The path an error happened on, safe to put in an email: no query string, and
 * any long random-looking segment (a review link's token, a checkout key)
 * replaced, because the address of a failing request is not worth a credential.
 * Percent-escapes are set aside first, so a link cut off mid-character
 * (`<token>%E2%80`) still has its token replaced.
 */
export function redactedRoute(method: string, originalUrl: string): string {
  const path = (originalUrl.split("?")[0] ?? "")
    .split("/")
    .map((segment) => {
      const bare = segment.replace(/%[0-9A-Fa-f]{0,2}/g, "");
      return /^[A-Za-z0-9_-]{24,}$/.test(bare) && !/^c[a-z0-9]{20,}$/.test(bare) ? ":token" : segment;
    })
    .join("/");
  return `${method} ${path}`.slice(0, 200);
}

/**
 * Something in the request whose escapes do not decode — `/review/%zz`, or a
 * link cut off in the middle of a character. Express's own refusal of a path
 * parameter is a URIError marked 400; a bare `decodeURIComponent` anywhere
 * else throws one with no status at all, and only accepting the first left
 * every other decoder a reported 500 that a stranger could repeat. So any
 * URIError that reaches here is answered as the request's fault — which means
 * code decoding something a request did not bring (a scraped page's
 * `mailto:`) must catch its own.
 */
function isUndecodableAddress(err: unknown): boolean {
  return err instanceof URIError;
}

/**
 * Whether the request itself was at fault, as Express's own middleware says
 * so: body-parser's malformed JSON or oversized body arrives here as an
 * http-errors object marked `expose` with a 4xx status. It still falls to the
 * 500 below, but it is somebody's malformed request rather than our accident,
 * and reporting it would let anyone spend the Sentry quota by posting `{`.
 * A vendor's error carrying a 4xx `status` (GitHub's 404, Stripe's 400) is not
 * marked `expose`, and is reported: our call failing is our accident.
 */
function isMalformedRequest(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { expose, status } = err as { expose?: unknown; status?: unknown };
  return expose === true && typeof status === "number" && status >= 400 && status < 500;
}

/**
 * Hands an unexpected error to Sentry, tagged with the route and the reference
 * the person was shown, so "it said something went wrong, reference k3x9q2mf" finds
 * the event as well as the log line. A no-op when Sentry is off (see
 * src/instrument.ts), and it cannot throw into the response: error tracking is
 * never the reason a request fails.
 */
function reportUnexpected(err: unknown, route: string, reference: string): void {
  if (isMalformedRequest(err)) return;
  try {
    Sentry.captureException(err, { level: "error", tags: { route, reference } });
  } catch {
    // Nothing to do: the log line below still has it.
  }
}

/**
 * The one place an unhandled error becomes a response.
 *
 * Its own module rather than an inline `app.use` in `index.ts` because deciding
 * which errors reach the user as a sentence is a rule with real consequences,
 * and a rule that can only be exercised by booting the whole application is a
 * rule nothing checks. A harness mounting one router now mounts this too, and
 * "the refusal arrives as something a person can act on" becomes an assertion
 * rather than a hope.
 *
 * Zod validation errors and an address Express cannot decode become 400s,
 * everything else 500s.
 *
 * The 500 body is deliberately uninformative in production. It used to return
 * `err.message`, which is whatever threw: a Prisma failure names the table and
 * the constraint, a fetch failure names the internal host, and a stack-shaped
 * message names the file layout. All of that is a map of the system handed to
 * whoever caused the error. The real message is on stdout, where Railway keeps
 * it, and the reference ties the two together so a user reporting "it said
 * something went wrong" can be traced to the exact log line.
 */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  res.set("Cache-Control", "private, no-store");
  if (err instanceof PaymentEnvironmentError) return res.status(409).json({ error: err.message });
  if (isMalformedRequest(err)) {
    const status = (err as { status: number }).status;
    return res.status(status).json({ error: status === 413 ? "This upload is too large. Website imports support files up to 32 MB; upload large videos through the video controls." : "The request body is not valid." });
  }
  if (err instanceof CapacityError) return res.status(err.status).set("Retry-After", String(err.retryAfter)).json({ error: err.message });
  // The address is wrong, not the server. It used to be a 500 reported to
  // Sentry, so anyone could spend the quota and the Owner's error-burst alert
  // with `%zz` and a different suffix each time. Its message is the whole raw
  // parameter — on a review link, the token; from a stranger, 15 KB of
  // whatever they typed — so it is answered before the log line too.
  if (isUndecodableAddress(err)) return res.status(400).json({ error: "That address is not valid." });
  const reference = Math.random().toString(36).slice(2, 10);
  console.error(`[${reference}]`, err);
  if (err instanceof PaystackError || err instanceof PaymentRefused) {
    return res.status(err.status).json({ error: err.message, reference });
  }

  // An upstream credential failure is not an expired DakyXTech session.
  // Use a fixed message rather than exposing GitHub's arbitrary response body.
  if (err instanceof GitHubError && err.status === 401) {
    return res.status(503).json({
      error: "GitHub rejected the connection credentials. Ask the site administrator to reconnect GitHub or update the token under Settings > Developer, then try again.",
      reference,
    });
  }

  // A setting, not a fault — and who is reading decides what the sentence is.
  // Staff can connect GitHub; a customer can only ask. It used to fall through
  // to "Something went wrong." with a 500, which on the Source files screen sent
  // customers looking for a bug.
  if (err instanceof GitHubNotConfiguredError) {
    return res.status(409).json({
      error: req.dbUser?.accessRole?.external
        ? "This website is not connected to GitHub yet, so its source files cannot be opened here. Ask DakyXTech to connect it."
        : err.message,
      reference,
    });
  }

  if (err && typeof err === "object" && "issues" in err) {
    return res.status(400).json({ error: "Validation failed", details: (err as { issues: unknown }).issues });
  }

  // The exceptions to the rule above, and the reason the rule needed one.
  //
  // "Add a ChatGPT key under Settings -> AI models" is not a leak, it is the
  // answer. These two classes are the only ones in the app whose message is
  // *written for the person reading it* — they are raised deliberately, at a
  // known point, with a sentence somebody composed. Everything else that
  // reaches here is an accident, and an accident's message is a map of the
  // system.
  //
  // This mattered: building a demo with no model connected threw a 503 saying
  // exactly what to do about it, and the Owner was shown "Something went
  // wrong." A useless sentence about a fixable problem sends somebody looking
  // for a bug that was never there.
  if (err instanceof AnalystError) {
    return res.status(err.status).json({ error: err.message, reference });
  }
  if (err instanceof ApifyError) {
    return res.status(503).json({ error: err.message, reference });
  }

  // The messaging classes belong in the same exemption and for the same
  // reason. "They haven't messaged us in 24 hours, so WhatsApp will only carry
  // an approved template" is the answer, not a leak — and rendered as
  // "Something went wrong." it sends somebody hunting for a bug in an app that
  // is working exactly as Meta requires.
  if (err instanceof WhatsAppError || err instanceof HubtelError || err instanceof MessagingError) {
    return res.status(err.status).json({ error: err.message, reference });
  }

  // A spend ceiling is the clearest case of all: it is a number the Owner typed
  // in, doing exactly what they asked it to. 402 rather than 500, and the
  // sentence names the scope, what it has spent and what it was allowed —
  // everything needed to decide between raising it and leaving it alone.
  // The website editor's refusals are all configuration or a page that moved
  // under a draft — "add the repository to the writable list", "reopen the page
  // and look at it as it is now". Every one of them is a sentence somebody
  // composed for the person reading it, and rendered as "Something went wrong."
  // it would send them looking for a bug in an editor that is working.
  if (err instanceof WebsiteError) {
    return res.status(err.status).json({ error: err.message, reference,
      ...("problems" in err ? { problems: err.problems } : {}),
      ...("conflicts" in err ? { conflicts: err.conflicts } : {}),
      ...("missing" in err ? { missing: err.missing } : {}),
      // The publish guard's reasons: what the person has to change to publish.
      ...("blockers" in err ? { blockers: err.blockers } : {}),
      ...("warnings" in err ? { warnings: err.warnings } : {}),
      ...("blockedPages" in err ? { blockedPages: err.blockedPages } : {}),
    });
  }

  if (err instanceof BudgetExceeded) {
    return res.status(402).json({ error: err.message, budget: err.state, reference });
  }

  // Everything above is a sentence somebody composed. What reaches here is an
  // accident, and a run of accidents is somebody's problem: five in ten
  // minutes emails the Owner (at most hourly). See services/opsAlert.ts.
  //
  // Sentry gets exactly these and nothing above. A refusal written for the
  // person reading it is the product working; reported, it would bury the
  // accidents under a GitHub setting somebody has not made yet. That includes
  // the composed classes that answer with a 5xx: their status says who should
  // act, not that something broke.
  const route = redactedRoute(req.method, req.originalUrl ?? req.url ?? "");
  reportServerError({ at: Date.now(), reference, route, line: firstLine(err) });
  reportUnexpected(err, route, reference);
  if (process.env.NODE_ENV === "production") {
    return res.status(500).json({ error: "Something went wrong.", reference });
  }
  res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error", reference });
}
