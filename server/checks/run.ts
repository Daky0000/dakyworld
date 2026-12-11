import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs every check in this folder, in its own process.
 *
 * Separate processes rather than imports, because each check owns a Prisma
 * connection and calls `$disconnect` when it is done — one long-lived process
 * sharing a client would have the first check's teardown break the second's
 * first query, which is a failure that looks like the thing under test.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const files = readdirSync(here)
  .filter((name) => name.endsWith(".ts") && name !== "run.ts")
  .sort();

let failed = 0;
const failures: string[] = [];
for (const file of files) {
  console.log(`\n\u2500\u2500 ${file} ${"\u2500".repeat(Math.max(0, 60 - file.length))}`);
  // Use the installed loader directly; no shell quoting or npx resolution is needed.
  const result = spawnSync(process.execPath, ["--import", "tsx", join(here, file)], {
    cwd: root,
    stdio: "inherit",
    timeout: 600_000,
    // Set here rather than in each check, because `middleware/auth.ts` reads it
    // into a module constant at import time — a check assigning it after its
    // own imports have run would get 401 and report a defect in the route that
    // is really a defect in the harness. It is force-disabled in production
    // regardless, so this cannot leak past a developer's machine.
    // `AGENTS_MODE=roster`: these checks hold the roster's rules — who may
    // delegate to whom, whose memory an agent is shown — which orchestrator
    // mode deliberately relaxes. `orchestrator.ts` sets its own mode.
    env: { ...process.env, DEV_NO_AUTH: "true", AGENTS_MODE: process.env.AGENTS_MODE ?? "roster" },
  });
  if (result.error) console.error(`Could not complete ${file}: ${result.error.message}`);
  if (result.status !== 0) {
    failed += 1;
    failures.push(file);
    console.error(`${file} failed (exit ${result.status ?? "none"}${result.signal ? `, signal ${result.signal}` : ""}).`);
  }
}

console.log(`\n${files.length - failed} of ${files.length} check file(s) passed`);
if (failures.length) console.error(`Failed checks: ${failures.join(", ")}`);
process.exit(failed > 0 ? 1 : 0);
