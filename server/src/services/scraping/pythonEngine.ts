import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";

/**
 * The Python provider: `server/engine/dakyx_engine.py`, run as a child process.
 *
 * A subprocess rather than a second Railway service, on purpose. Memory is
 * almost the whole Railway bill, and a Python web service would sit resident
 * all day to do a few minutes of fetching; a process that exists only while a
 * job runs costs nothing between jobs. It also needs no internal auth, no
 * second deploy, and no queue of its own — the run row *is* the job record.
 *
 * The contract is the engine's JSON line on stdout. Everything about the
 * process is bounded here: wall-clock time, stdout size, how many run at once,
 * and what environment it sees. **The environment is an allowlist**, never
 * `process.env`: the engine reads scraped, hostile text, and it has no reason
 * to hold the database URL, the app secret or anybody's API key. The Places key
 * is passed only to `discover`, the only command that uses it.
 */

export type EngineStatus = "success" | "partial" | "retryable_failure" | "blocked" | "unsupported" | "permanent_failure";

export interface EngineError {
  reason: string;
  detail?: string;
  url?: string;
  site?: string;
}

export interface EngineResult<T = Record<string, unknown>> {
  provider: "python";
  engine_version?: string;
  status: EngineStatus;
  retrieved_at: string;
  data: T;
  errors: EngineError[];
  /** Wall-clock time the process took, measured here. */
  durationMs: number;
}

export type EngineCommand = "health" | "contacts" | "discover" | "links" | "social";

const ENGINE_PATH = fileURLToPath(new URL("../../../engine/dakyx_engine.py", import.meta.url));
const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_CONCURRENT = Math.max(1, Number(process.env.SCRAPER_ENGINE_CONCURRENCY ?? 2) || 2);
/** No single engine call may outlive this, whatever it was asked to do. */
export const ENGINE_HARD_TIMEOUT_MS = 15 * 60_000;

let running = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running += 1;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
}

function release(): void {
  running = Math.max(0, running - 1);
  waiting.shift()?.();
}

function pythonBinary(): string {
  return process.env.PYTHON_BIN?.trim() || (process.platform === "win32" ? "python" : "python3");
}

let caFile: string | null = null;
/**
 * Node's own Mozilla root list, written once for the engine to trust as well as
 * the system store. A Nix-built Python and a Windows Python can both start with
 * an incomplete store, and an unverified connection is never the answer.
 */
function caBundle(): string | null {
  if (caFile && existsSync(caFile)) return caFile;
  try {
    const path = join(tmpdir(), "dakyx-engine-ca.pem");
    writeFileSync(path, rootCertificates.join("\n"));
    caFile = path;
  } catch {
    caFile = null;
  }
  return caFile;
}

function engineEnv(command: EngineCommand, extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    LANG: "C.UTF-8",
  };
  // Windows cannot resolve DNS or load the interpreter without these.
  for (const key of ["SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const ca = caBundle();
  if (ca) env.DAKYX_ENGINE_CA_FILE = ca;
  if (process.env.DAKYX_ENGINE_USER_AGENT) env.DAKYX_ENGINE_USER_AGENT = process.env.DAKYX_ENGINE_USER_AGENT;
  // The committed checks serve fixtures on 127.0.0.1. These two open loopback
  // (never private ranges or the metadata address) and drop the politeness
  // delay, so they are forwarded only off Railway and outside production.
  if (!process.env.RAILWAY_ENVIRONMENT && process.env.NODE_ENV !== "production") {
    for (const key of ["DAKYX_ENGINE_ALLOW_LOOPBACK", "DAKYX_ENGINE_DOMAIN_DELAY"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value == null) continue;
    // Only discover may hold the Places key.
    if (key === "GOOGLE_MAPS_API_KEY" && command !== "discover") continue;
    env[key] = value;
  }
  return env;
}

function failure(status: EngineStatus, reason: string, detail: string, startedAt: number): EngineResult {
  return {
    provider: "python",
    status,
    retrieved_at: new Date().toISOString(),
    data: {},
    errors: [{ reason, detail: detail.slice(0, 300) }],
    durationMs: Date.now() - startedAt,
  };
}

export interface EngineCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra environment, from the allowlist's callers only. */
  env?: Record<string, string | undefined>;
}

/**
 * Runs one engine command. Never throws: a missing interpreter is
 * `unsupported`, a crash, a timeout or unreadable output is
 * `retryable_failure` — the two outcomes the router may send to Apify — and
 * the engine's own verdict is returned as it gave it.
 */
export async function runEngine<T = Record<string, unknown>>(
  command: EngineCommand,
  args: string[],
  options: EngineCallOptions = {},
): Promise<EngineResult<T>> {
  const startedAt = Date.now();
  if (!existsSync(ENGINE_PATH)) {
    return failure("unsupported", "engine_missing", `No engine at ${ENGINE_PATH}`, startedAt) as EngineResult<T>;
  }
  if (options.signal?.aborted) return failure("retryable_failure", "aborted", "Stopped before it started.", startedAt) as EngineResult<T>;

  await acquire();
  try {
    return await new Promise<EngineResult<T>>((resolve) => {
      const timeoutMs = Math.min(options.timeoutMs ?? 120_000, ENGINE_HARD_TIMEOUT_MS);
      let stdout = "";
      let stderr = "";
      let settled = false;
      const child = spawn(pythonBinary(), ["-I", ENGINE_PATH, command, ...args], {
        env: engineEnv(command, options.env ?? {}),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const finish = (res: EngineResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(res as EngineResult<T>);
      };
      const kill = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const timer = setTimeout(() => {
        kill();
        finish(failure("retryable_failure", "engine_timeout", `No answer within ${Math.round(timeoutMs / 1000)}s.`, startedAt));
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        kill();
        finish(failure("retryable_failure", "aborted", "Stopped.", startedAt));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.length > MAX_STDOUT) {
          kill();
          finish(failure("retryable_failure", "engine_output_too_large", "The engine printed more than it is allowed to.", startedAt));
        }
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 4000) stderr += chunk;
      });
      child.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          finish(failure("unsupported", "python_not_installed", `${pythonBinary()} was not found on this server.`, startedAt));
        } else {
          finish(failure("retryable_failure", "engine_spawn_failed", err.message, startedAt));
        }
      });
      child.on("close", (code) => {
        const line = stdout.trim().split("\n").pop() ?? "";
        try {
          const parsed = JSON.parse(line) as Omit<EngineResult, "durationMs">;
          if (!parsed || typeof parsed.status !== "string") throw new Error("no status");
          finish({ ...parsed, errors: parsed.errors ?? [], data: parsed.data ?? {}, durationMs: Date.now() - startedAt });
        } catch {
          finish(
            failure(
              "retryable_failure",
              "engine_crashed",
              `Exit ${code ?? "?"}; ${stderr.trim().split("\n").pop() ?? "no output"}`,
              startedAt,
            ),
          );
        }
      });
    });
  } finally {
    release();
  }
}

export interface EngineHealth {
  available: boolean;
  python: string | null;
  engineVersion: string | null;
  playwright: boolean;
  placesApiKey: boolean;
  reason: string | null;
  checkedAt: string;
}

let healthCache: { at: number; value: EngineHealth } | null = null;

/** Cached for five minutes: the answer only changes on a deploy. */
export async function engineHealth(options: { fresh?: boolean; placesKey?: string | null } = {}): Promise<EngineHealth> {
  if (!options.fresh && healthCache && Date.now() - healthCache.at < 5 * 60_000) return healthCache.value;
  const res = await runEngine<{ python?: string; engine_version?: string; playwright?: boolean }>("health", [], { timeoutMs: 20_000 });
  const value: EngineHealth = {
    available: res.status === "success",
    python: res.data.python ?? null,
    engineVersion: res.data.engine_version ?? null,
    playwright: Boolean(res.data.playwright),
    placesApiKey: Boolean(options.placesKey),
    reason: res.status === "success" ? null : (res.errors[0]?.detail ?? res.errors[0]?.reason ?? res.status),
    checkedAt: new Date().toISOString(),
  };
  healthCache = { at: Date.now(), value };
  return value;
}

/**
 * One boot line saying whether this container can run the engine. The live
 * database cannot be read from outside, so the boot log is how a deploy's
 * Python is confirmed — on each service, since the API and the worker are
 * built separately (Nixpacks and Railpack).
 */
export async function logEngineHealth(where: string, placesKey: string | null): Promise<void> {
  const health = await engineHealth({ fresh: true, placesKey });
  console.log(
    health.available
      ? `  → Scraping engine (${where}): Python ${health.python}, engine ${health.engineVersion}. Contact sweeps run here first${
          placesKey ? "; Maps searches too (Places key saved)" : "; Maps searches stay on Apify until a Places key is saved"
        }.`
      : `  → Scraping engine (${where}) unavailable: ${health.reason}. Supported jobs fall back to Apify.`,
  );
}
