import { SETTING, getSetting, isEnvManaged, setSetting } from "../../lib/settings.js";

/**
 * Which provider does the work, and when Apify may take over.
 *
 * Stored as one JSON setting so a change needs no deploy, with two variables
 * that pin it from the deployment when the Owner wants the UI unable to change
 * it: `SCRAPER_DEFAULT_PROVIDER` (python | apify) and `SCRAPER_APIFY_FALLBACK`
 * (true | false). The screenshot path keeps its own older variable,
 * `SCRAPER_SCREENSHOT_PROVIDER`, read in hybridScreenshotService.ts.
 *
 * The shipped answer is Python first with the fallback on, because that is the
 * operating model this was built for. **Turning the fallback off never turns
 * Apify off**: an Apify-only capability (LinkedIn, Facebook, Instagram, the SEO
 * audit) still runs on Apify, and so does any capability set to "apify" here.
 * The switch only stops Apify being used as a *rescue* for a Python job.
 */

export type ScrapeProvider = "python" | "apify";
/** The workloads the Python engine can do. Everything else is Apify by definition. */
export type EngineCapability = "contacts" | "discover";
export const ENGINE_CAPABILITIES: EngineCapability[] = ["contacts", "discover"];

export interface EngineConfig {
  /** The provider for a supported workload unless the capability says otherwise. */
  defaultProvider: ScrapeProvider;
  /** False stops Apify rescuing a Python job that failed for a technical reason. */
  fallbackEnabled: boolean;
  /** Per-capability choice. Missing means `defaultProvider`. */
  capabilities: Partial<Record<EngineCapability, ScrapeProvider>>;
}

export const ENGINE_DEFAULTS: EngineConfig = {
  defaultProvider: "python",
  fallbackEnabled: true,
  capabilities: {},
};

function asProvider(value: unknown): ScrapeProvider | null {
  return value === "python" || value === "apify" ? value : null;
}

function asBool(value: string | undefined): boolean | null {
  if (value == null) return null;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return null;
}

/** Reads a stored value defensively: a bad JSON setting is the shipped answer, never a crash. */
export function parseEngineConfig(raw: string | null, env: NodeJS.ProcessEnv = process.env): EngineConfig {
  let stored: Partial<EngineConfig> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") stored = parsed;
    } catch {
      stored = {};
    }
  }
  const capabilities: EngineConfig["capabilities"] = {};
  for (const cap of ENGINE_CAPABILITIES) {
    const choice = asProvider((stored.capabilities as Record<string, unknown> | undefined)?.[cap]);
    if (choice) capabilities[cap] = choice;
  }
  return {
    defaultProvider: asProvider(env.SCRAPER_DEFAULT_PROVIDER?.trim().toLowerCase()) ?? asProvider(stored.defaultProvider) ?? ENGINE_DEFAULTS.defaultProvider,
    fallbackEnabled: asBool(env.SCRAPER_APIFY_FALLBACK) ?? (typeof stored.fallbackEnabled === "boolean" ? stored.fallbackEnabled : ENGINE_DEFAULTS.fallbackEnabled),
    capabilities,
  };
}

export async function readEngineConfig(): Promise<EngineConfig> {
  return parseEngineConfig(await getSetting(SETTING.CAPTURE_ENGINE).catch(() => null));
}

export async function writeEngineConfig(patch: Partial<EngineConfig>): Promise<EngineConfig> {
  const current = parseEngineConfig(await getSetting(SETTING.CAPTURE_ENGINE), {});
  const next: EngineConfig = {
    defaultProvider: asProvider(patch.defaultProvider) ?? current.defaultProvider,
    fallbackEnabled: typeof patch.fallbackEnabled === "boolean" ? patch.fallbackEnabled : current.fallbackEnabled,
    capabilities: { ...current.capabilities },
  };
  for (const cap of ENGINE_CAPABILITIES) {
    const value = (patch.capabilities as Record<string, unknown> | undefined)?.[cap];
    if (value === null) delete next.capabilities[cap];
    else if (asProvider(value)) next.capabilities[cap] = value as ScrapeProvider;
  }
  await setSetting(SETTING.CAPTURE_ENGINE, JSON.stringify(next));
  return readEngineConfig();
}

export function engineEnvManaged() {
  return {
    defaultProvider: Boolean(process.env.SCRAPER_DEFAULT_PROVIDER?.trim()),
    fallbackEnabled: asBool(process.env.SCRAPER_APIFY_FALLBACK) != null,
    placesKey: isEnvManaged(SETTING.GOOGLE_PLACES_KEY),
  };
}

export async function placesApiKey(): Promise<string | null> {
  return (await getSetting(SETTING.GOOGLE_PLACES_KEY).catch(() => null))?.trim() || null;
}
