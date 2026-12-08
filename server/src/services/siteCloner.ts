/**
 * Website cloner: one site's pages, redesigned in another site's look.
 *
 * Owner-only test tool (Dan, 8 Dec 2026). It runs `engine/redesigner/layoutclone.py`
 * as a child process, with no model and no agent anywhere in the path. The
 * script copies the design site's home page whole (its HTML, stylesheets,
 * fonts and pictures: the layout and design system), crawls the content site,
 * and writes every content page into that layout, section by section, into a
 * ZIP. There is no built-in template: the reference is the only layout. That ZIP then goes
 * through the same whole-site import a person's own upload does
 * (`commitSitePackage`), so the result opens in the editor as a website of its
 * own, and `exportSiteZip` gives the site back as a ZIP after editing.
 *
 * Bounds, because memory is most of the Railway bill and the script downloads
 * every picture a site has:
 *  - one run at a time, and a hard wall-clock limit;
 *  - a page ceiling chosen on the screen (default 60, at most 500);
 *  - the environment is an allowlist, never `process.env` — the script reads
 *    other people's pages and has no reason to hold the database URL or keys;
 *  - the script itself refuses private, loopback and link-local addresses,
 *    on every redirect too (`_check_url` in sitefetch.py).
 *
 * Jobs live in memory. A restart forgets a running job and the ZIPs it made;
 * the imported sites are in the database and stay.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, promises as fs, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { prisma } from "../lib/prisma.js";
import { downloadFromR2 } from "../lib/r2.js";
import { effectivePermissions, WITH_ACCESS } from "../lib/accessRoles.js";
import { invalidate } from "../lib/cache.js";
import { appUrl } from "./emailSender.js";
import { applyValues, editingSource, fieldValues, type FieldValue } from "./website/index.js";
import { analyzeImportPackage } from "./websitePackageImport.js";
import { commitSitePackage, compoundPagePart } from "./websiteSitePackage.js";
import type { WebsiteActor } from "./websiteActor.js";

const SCRIPT = fileURLToPath(new URL("../../engine/redesigner/layoutclone.py", import.meta.url));
const HARD_TIMEOUT_MS = 45 * 60_000;
const MAX_LOG_LINES = 400;
const KEEP_JOBS = 10;

export type ClonerJobStatus = "running" | "importing" | "done" | "failed" | "cancelled";

export interface ClonerJob {
  id: string;
  designUrl: string;
  contentUrl: string;
  maxPages: number;
  name: string;
  userId: string;
  status: ClonerJobStatus;
  startedAt: string;
  finishedAt: string | null;
  log: string[];
  error: string | null;
  /** The redesigned site's ZIP as the script wrote it, until a restart. */
  zipBytes: number | null;
  siteId: string | null;
  siteSlug: string | null;
  pageId: string | null;
  pagesCount: number | null;
  notes: string[];
}

type InternalJob = ClonerJob & { workDir: string; zipPath: string; child: ChildProcess | null };

const jobs = new Map<string, InternalJob>();

export class ClonerError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function pythonBinary(): string {
  return process.env.PYTHON_BIN?.trim() || (process.platform === "win32" ? "python" : "python3");
}

let caFile: string | null = null;
function caBundle(): string | null {
  if (caFile && existsSync(caFile)) return caFile;
  try {
    const file = path.join(tmpdir(), "dakyx-cloner-ca.pem");
    writeFileSync(file, rootCertificates.join("\n"));
    caFile = file;
  } catch {
    caFile = null;
  }
  return caFile;
}

function scriptEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    LANG: "C.UTF-8",
  };
  for (const key of ["SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const ca = caBundle();
  if (ca) env.DAKYX_ENGINE_CA_FILE = ca;
  if (!process.env.RAILWAY_ENVIRONMENT && process.env.NODE_ENV !== "production" && process.env.DAKYX_ENGINE_ALLOW_LOOPBACK) {
    env.DAKYX_ENGINE_ALLOW_LOOPBACK = process.env.DAKYX_ENGINE_ALLOW_LOOPBACK;
  }
  return env;
}

/** Whether Python and the two packages the script needs are on this machine. */
let readiness: { checkedAt: number; ready: boolean; detail: string } | null = null;
export async function clonerReadiness(): Promise<{ ready: boolean; detail: string }> {
  if (readiness && Date.now() - readiness.checkedAt < 10 * 60_000) return readiness;
  const result = await new Promise<{ ready: boolean; detail: string }>((resolve) => {
    let out = "";
    let child: ChildProcess;
    try {
      child = spawn(pythonBinary(), ["-I", "-c", "import PIL, bs4, sys; print(sys.version.split()[0], PIL.__version__, bs4.__version__)"], { env: scriptEnv(), windowsHide: true });
    } catch (error) {
      resolve({ ready: false, detail: `Python could not be started: ${(error as Error).message}` });
      return;
    }
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout?.on("data", (chunk) => (out += chunk));
    child.stderr?.on("data", (chunk) => (out += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ready: false, detail: `Python is not installed on the server (${error.message}).` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        const [py, pil, bs4] = out.trim().split(/\s+/);
        resolve({ ready: true, detail: `Python ${py}, Pillow ${pil}, Beautiful Soup ${bs4}` });
      } else {
        resolve({ ready: false, detail: /No module named/.test(out) ? `Python is installed but a package is missing: ${out.trim().split("\n").pop()}` : out.trim().slice(-300) || `Python exited with ${code}` });
      }
    });
  });
  readiness = { ...result, checkedAt: Date.now() };
  return result;
}

function publicView(job: InternalJob): ClonerJob {
  const { workDir: _w, zipPath: _z, child: _c, ...rest } = job;
  return { ...rest, log: [...rest.log] };
}

export function listJobs(): ClonerJob[] {
  return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(publicView);
}

export function getJob(id: string): ClonerJob | null {
  const job = jobs.get(id);
  return job ? publicView(job) : null;
}

export function jobZipPath(id: string): { path: string; name: string } | null {
  const job = jobs.get(id);
  if (!job || !existsSync(job.zipPath)) return null;
  return { path: job.zipPath, name: `${hostOf(job.contentUrl)}-redesign.zip` };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "site";
  }
}

function pushLog(job: InternalJob, text: string) {
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trimEnd();
    if (!clean) continue;
    job.log.push(clean.slice(0, 400));
  }
  if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
}

function prune() {
  const finished = [...jobs.values()].filter((job) => job.status !== "running" && job.status !== "importing").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  while (jobs.size > KEEP_JOBS && finished.length) {
    const old = finished.shift()!;
    rmSync(old.workDir, { recursive: true, force: true });
    jobs.delete(old.id);
  }
}

/** Starts a run. One at a time: a second is refused while the first is going. */
export async function startCloneJob(input: { designUrl: string; contentUrl: string; maxPages: number; name?: string; userId: string }): Promise<ClonerJob> {
  if ([...jobs.values()].some((job) => job.status === "running" || job.status === "importing")) {
    throw new ClonerError(409, "A clone is already running. Wait for it to finish, or cancel it.");
  }
  const ready = await clonerReadiness();
  if (!ready.ready) throw new ClonerError(503, `The cloner cannot run on this server yet. ${ready.detail}`);

  const id = randomUUID();
  const workDir = path.join(tmpdir(), "dakyx-cloner", id);
  mkdirSync(workDir, { recursive: true });
  const zipPath = path.join(workDir, "redesign.zip");
  const job: InternalJob = {
    id,
    designUrl: input.designUrl,
    contentUrl: input.contentUrl,
    maxPages: input.maxPages,
    name: input.name?.trim() || `${hostOf(input.contentUrl)} in the style of ${hostOf(input.designUrl)}`,
    userId: input.userId,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    log: [],
    error: null,
    zipBytes: null,
    siteId: null,
    siteSlug: null,
    pageId: null,
    pagesCount: null,
    notes: [],
    workDir,
    zipPath,
    child: null,
  };
  jobs.set(id, job);
  prune();

  const args = [
    "-I", SCRIPT,
    "--design", input.designUrl,
    "--content", input.contentUrl,
    "--max-pages", String(input.maxPages),
    "--workers", "4",
    "--no-serve",
    "--out", path.join(workDir, "site"),
    "--zip", zipPath,
  ];
  const child = spawn(pythonBinary(), args, { cwd: workDir, env: scriptEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  job.child = child;
  pushLog(job, `Started: ${input.contentUrl} in the style of ${input.designUrl}, up to ${input.maxPages} pages.`);
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => pushLog(job, chunk));
  child.stderr?.on("data", (chunk: string) => pushLog(job, chunk));
  const timer = setTimeout(() => {
    pushLog(job, `Stopped: the run went past ${HARD_TIMEOUT_MS / 60_000} minutes.`);
    job.error = `The run went past ${HARD_TIMEOUT_MS / 60_000} minutes. Try fewer pages.`;
    child.kill();
  }, HARD_TIMEOUT_MS);
  child.on("error", (error) => {
    clearTimeout(timer);
    job.child = null;
    job.status = "failed";
    job.error = `Python could not be started: ${error.message}`;
    job.finishedAt = new Date().toISOString();
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    job.child = null;
    if (job.status === "cancelled") {
      job.finishedAt = new Date().toISOString();
      rmSync(path.join(workDir, "site"), { recursive: true, force: true });
      return;
    }
    if (code !== 0 || !existsSync(zipPath)) {
      job.status = "failed";
      job.error ??= job.log.slice(-1)[0] ?? `The script stopped with code ${code}.`;
      job.finishedAt = new Date().toISOString();
      return;
    }
    void importJob(job);
  });
  return publicView(job);
}

export function cancelJob(id: string): ClonerJob | null {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === "running" && job.child) {
    job.status = "cancelled";
    pushLog(job, "Cancelled.");
    job.child.kill();
  }
  return publicView(job);
}

async function uniqueSlug(base: string): Promise<string> {
  const clean = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "clone";
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = attempt === 0 ? clean : `${clean}-${randomUUID().slice(0, 6)}`;
    if (!(await prisma.site.findUnique({ where: { slug }, select: { id: true } }))) return slug;
  }
  return `${clean}-${randomUUID().slice(0, 8)}`;
}

/** The ZIP becomes a website in the editor, owned by whoever started the run. */
async function importJob(job: InternalJob) {
  job.status = "importing";
  job.zipBytes = (await fs.stat(job.zipPath)).size;
  // The site folder is no longer needed once the ZIP exists.
  rmSync(path.join(job.workDir, "site"), { recursive: true, force: true });
  rmSync(path.join(job.workDir, "clones"), { recursive: true, force: true });
  pushLog(job, `Adding the redesigned site to the editor (${(job.zipBytes / 1024 / 1024).toFixed(1)} MB)...`);
  let siteId: string | null = null;
  try {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: job.userId }, include: WITH_ACCESS });
    const slug = await uniqueSlug(`clone-${hostOf(job.contentUrl)}`);
    const base = (await appUrl()).replace(/\/+$/, "");
    const site = await prisma.site.create({
      data: {
        name: job.name.slice(0, 120),
        slug,
        publicUrl: `${base}/website/${slug}`,
        clientId: null,
        hostedEnabled: false,
        settings: { cloner: { designUrl: job.designUrl, contentUrl: job.contentUrl, clonedAt: new Date().toISOString(), jobId: job.id } },
        members: { create: { userId: user.id, role: "MANAGER" } },
      },
      select: { id: true, slug: true },
    });
    siteId = site.id;
    const actor: WebsiteActor = { dbUser: user, permissions: effectivePermissions(user), headers: {} };
    const buffer = await fs.readFile(job.zipPath);
    const analysis = await analyzeImportPackage({ buffer, filename: path.basename(job.zipPath), autoBuild: false });
    const result = await commitSitePackage({ req: actor, siteId: site.id, analysis });
    await invalidate(`public:${site.id}`, "pages").catch(() => undefined);
    const home = result.pages.find((page) => page.path === "/") ?? result.pages[0];
    job.siteId = site.id;
    job.siteSlug = site.slug;
    job.pageId = home?.id ?? null;
    job.pagesCount = result.pagesCount;
    job.notes = result.notes;
    job.status = "done";
    pushLog(job, `Done: ${result.pagesCount} pages and ${result.assetsCount} files are in the editor.`);
  } catch (error) {
    job.status = "failed";
    const reason = String((error as Error).message ?? error).split("\n").map((line) => line.trim()).filter(Boolean).pop() ?? "unknown error";
    job.error = `The site was redesigned, but adding it to the editor failed: ${reason.slice(0, 300)} The ZIP can still be downloaded.`;
    pushLog(job, job.error);
    if (siteId) await prisma.site.delete({ where: { id: siteId } }).catch(() => undefined);
  } finally {
    job.finishedAt = new Date().toISOString();
  }
}

/** Sites the cloner made, newest first. */
export async function clonedSites() {
  const sites = await prisma.site.findMany({
    where: { slug: { startsWith: "clone-" } },
    select: { id: true, name: true, slug: true, publicUrl: true, settings: true, createdAt: true, _count: { select: { pages: true } }, pages: { where: { path: "/" }, select: { id: true }, take: 1 } },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return sites
    .map((site) => {
      const cloner = (site.settings as { cloner?: { designUrl?: string; contentUrl?: string; clonedAt?: string } } | null)?.cloner;
      if (!cloner) return null;
      return { id: site.id, name: site.name, slug: site.slug, publicUrl: site.publicUrl, designUrl: cloner.designUrl ?? null, contentUrl: cloner.contentUrl ?? null, clonedAt: cloner.clonedAt ?? site.createdAt.toISOString(), pages: site._count.pages, homePageId: site.pages[0]?.id ?? null };
    })
    .filter((site): site is NonNullable<typeof site> => site !== null);
}

/* ------------------------------------------------------------------ export */

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `../` enough times to climb from a page's folder back to the site's root. */
function rootFrom(filePath: string): string {
  const depth = filePath.split("/").length - 1;
  return depth > 0 ? "../".repeat(depth) : "";
}

function relativeFile(fromFile: string, toFile: string): string {
  const rel = path.posix.relative(path.posix.dirname(fromFile), toFile);
  return rel || path.posix.basename(toFile);
}

/**
 * The page HTML with the hosted addresses taken back out: `/website/<slug>/assets/dw/x`
 * becomes `assets/dw/x` from the page's own folder, and `/website/<slug>-<page>`
 * becomes the other page's file. Exported for the check.
 */
export function localiseHtml(html: string, input: { slug: string; filePath: string; pageFiles: ReadonlyMap<string, string> }): string {
  const slug = escapeRegex(input.slug);
  const origin = "(?:https?://[^/\"'\\s)]+)?";
  const root = rootFrom(input.filePath);
  let out = html.replace(new RegExp(`${origin}/website/${slug}/assets/dw/`, "g"), `${root}assets/dw/`);
  out = out.replace(new RegExp(`${origin}/website/${slug}-([a-z0-9-]+)(?=[?#"'\\s)<]|$)`, "g"), (match, part: string) => {
    const file = input.pageFiles.get(part);
    return file ? relativeFile(input.filePath, file) : match;
  });
  out = out.replace(new RegExp(`${origin}/website/${slug}/?(?=[?#"'\\s)<]|$)`, "g"), () => {
    const home = input.pageFiles.get("home");
    return home ? relativeFile(input.filePath, home) : "./";
  });
  return out;
}

/**
 * The whole site as it stands in the editor, unpublished edits included, as a
 * ZIP that opens from disk: every page under its own file name and every file
 * the pages use under `assets/dw/`.
 */
export async function exportSiteZip(siteId: string): Promise<{ buffer: Buffer; filename: string }> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { id: true, slug: true, name: true } });
  if (!site) throw new ClonerError(404, "That website is not here.");
  const pages = await prisma.sitePage.findMany({
    where: { siteId },
    select: { path: true, filePath: true, sourceHtml: true, publishedHtml: true, draft: true },
    orderBy: [{ sortOrder: "asc" }, { path: "asc" }],
  });
  if (!pages.length) throw new ClonerError(400, "This website has no pages to export.");

  const pageFiles = new Map<string, string>();
  for (const page of pages) pageFiles.set(compoundPagePart(page.path), page.filePath);

  const zip = new JSZip();
  const folder = zip.folder(site.slug)!;
  for (const page of pages) {
    let html = page.publishedHtml || page.sourceHtml || "";
    const draft = page.draft && typeof page.draft === "object" && !Array.isArray(page.draft) ? (page.draft as Record<string, FieldValue>) : {};
    if (Object.keys(draft).length) {
      try {
        html = applyValues(editingSource(html, draft), fieldValues(draft)).html;
      } catch {
        // The page as it stands, when the draft cannot be laid over it.
      }
    }
    const local = localiseHtml(html, { slug: site.slug, filePath: page.filePath, pageFiles });
    folder.file(page.filePath, local);
  }

  // Files in batches, so a site's worth of pictures is never one query.
  const assets = await prisma.siteAsset.findMany({ where: { siteId, repoPath: { startsWith: "assets/dw/" } }, select: { id: true, repoPath: true, contentType: true } });
  for (let start = 0; start < assets.length; start += 40) {
    const ids = assets.slice(start, start + 40).map((asset) => asset.id);
    const rows = await prisma.siteAsset.findMany({ where: { id: { in: ids } }, select: { repoPath: true, contentType: true, content: true } });
    for (const row of rows) {
      const bytes = row.content ? Buffer.from(row.content) : await downloadFromR2(row.repoPath).catch(() => null);
      if (!bytes) continue;
      if (/^text\/css|javascript/.test(row.contentType)) {
        // A stylesheet names its fonts and pictures by their hosted address; they sit beside it now.
        const text = bytes.toString("utf8").replace(new RegExp(`(?:https?://[^/"'\\s)]+)?/website/${escapeRegex(site.slug)}/assets/dw/`, "g"), "");
        folder.file(row.repoPath, text);
      } else {
        folder.file(row.repoPath, bytes);
      }
    }
  }
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
  return { buffer, filename: `${site.slug}.zip` };
}
