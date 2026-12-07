import { apifyConfigured } from "../../lib/apify.js";
import {
  runScreenshotActor,
  type ScreenshotJob,
  type ScreenshotRow,
  type ScreenshotRunFailure,
  type ScreenshotRunSuccess,
} from "../apifyScreenshot.js";
import { captureLocalScreenshots } from "./providers/localScreenshot.js";
import { readEngineConfig } from "./engineConfig.js";

/**
 * Hybrid Screenshot Service: "Local-First, Apify Fallback".
 *
 * Runs free local Playwright + Sharp execution first to eliminate Apify costs.
 *
 * What may go to Apify, and what may not (the same rule as providerRouter.ts):
 *  - the local browser cannot start at all: the whole batch goes to Apify. That
 *    is the provider being absent, not a failure of one page — and it is the
 *    state of the deployed containers, which ship without Chromium.
 *  - a page timed out or the capture crashed: that page goes to Apify, if the
 *    fallback switch (Settings, `capture.engine`) is on.
 *  - a page answered 403/503 or showed a bot challenge: **never**. Sending it
 *    to Apify's residential proxies would be a way round the site's refusal.
 *    It is returned as the local provider found it, with BOT_BLOCKED.
 */

/** Page errors that are ours (technical) and may be retried on Apify. */
export const SCREENSHOT_FALLBACK_CODES = new Set(["PAGE_TIMEOUT", "SCREENSHOT_FAILED"]);

export function screenshotMayFallBack(code: string | null | undefined, fallbackEnabled: boolean): boolean {
  return fallbackEnabled && Boolean(code) && SCREENSHOT_FALLBACK_CODES.has(code as string);
}

export type HybridExecutionResult =
  | (ScreenshotRunSuccess & { provider: "playwright" | "apify" | "hybrid"; fallbackOccurred?: boolean })
  | (ScreenshotRunFailure & { provider: "playwright" | "apify" | "hybrid"; fallbackOccurred?: boolean });

export async function runHybridScreenshot(
  job: ScreenshotJob,
  options: { waitMs: number },
): Promise<HybridExecutionResult> {
  const providerPreference = (process.env.SCRAPER_SCREENSHOT_PROVIDER || "playwright").toLowerCase().trim();

  // If explicitly configured for Apify only, bypass local execution
  if (providerPreference === "apify") {
    const apifyRes = await runScreenshotActor(job, options);
    return { ...apifyRes, provider: "apify" };
  }

  // 1. Attempt free local Playwright + Sharp first
  const local = await captureLocalScreenshots(job, options);

  // If local browser could not launch and Apify is available, fallback immediately
  if (local.browserError) {
    if (await apifyConfigured()) {
      console.warn(`[hybridScreenshot] Local Chromium error (${local.browserError}). Falling back to Apify.`);
      const apifyRes = await runScreenshotActor(job, options);
      return { ...apifyRes, provider: "apify", fallbackOccurred: true };
    }
    return {
      ok: false,
      actorId: "local/playwright",
      code: "ACTOR_FAILED",
      message: `Local browser could not start: ${local.browserError}`,
      costUsd: 0,
      provider: "playwright",
    };
  }

  // Pages that failed for a technical reason, and only those. A bot wall is
  // an answer from the site and stays as it is.
  const { fallbackEnabled } = await readEngineConfig().catch(() => ({ fallbackEnabled: true }));
  const needsFallbackUrls: typeof job.urls = [];
  for (const req of job.urls) {
    const row = local.rows.get(req.id);
    if (row && !row.success && screenshotMayFallBack(row.error?.code, fallbackEnabled)) {
      needsFallbackUrls.push(req);
    }
  }

  // If everything succeeded locally, return 100% free result!
  if (needsFallbackUrls.length === 0) {
    return {
      ok: true,
      actorId: "local/playwright",
      runId: `local_${Date.now()}`,
      rows: local.rows,
      costUsd: 0,
      provider: "playwright",
    };
  }

  // 2. Fallback contingency for blocked URLs
  const hasApify = await apifyConfigured();
  if (hasApify && needsFallbackUrls.length > 0) {
    console.info(
      `[hybridScreenshot] ${needsFallbackUrls.length} page(s) timed out or failed locally. Retrying them on Apify.`,
    );

    const fallbackJob: ScreenshotJob = {
      ...job,
      urls: needsFallbackUrls,
    };

    const apifyFallback = await runScreenshotActor(fallbackJob, options);
    if (apifyFallback.ok) {
      // Merge Apify successful rows into our local dataset
      for (const [id, row] of apifyFallback.rows) {
        local.rows.set(id, row);
      }
      return {
        ok: true,
        actorId: apifyFallback.actorId,
        runId: apifyFallback.runId,
        rows: local.rows,
        costUsd: apifyFallback.costUsd,
        provider: "hybrid",
        fallbackOccurred: true,
      };
    }
  }

  // If no Apify or fallback failed, return the local rows as they stand
  return {
    ok: true,
    actorId: "local/playwright",
    runId: `local_${Date.now()}`,
    rows: local.rows,
    costUsd: 0,
    provider: "playwright",
  };
}
