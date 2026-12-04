/**
 * websitePackageImport.ts — Comprehensive HTML and ZIP package import pipeline.
 *
 * Implements full launch plan support for:
 * 1. Standalone .html and .htm files.
 * 2. Multi-page ZIP packages preserving directory hierarchy, CSS, fonts, images, and scripts.
 * 3. Security guards against Zip Slip, absolute paths, null bytes, and zip bombs.
 * 4. Local asset storage in SiteAsset and relative reference resolution.
 * 5. Visible reporting of captured assets, missing files, and external resources (no silent skips).
 * 6. Initial version snapshot creation for 1-click restore/recovery.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import JSZip from "jszip";
import type { Prisma, Site } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { WebsiteError } from "./website/site.js";
import { parseHtml, walk, attr, decodeEntities, type ElementNode } from "./website/parse.js";
import { discoverFields } from "./website/index.js";
import { detectSourceProject, extractPrebuiltEntries, buildSourceProject, type SourceProjectDetection } from "./website/sourceBuild.js";
import { assetUrl } from "./websiteAssets.js";
import { isR2Configured, getR2PublicUrl, uploadToR2 } from "../lib/r2.js";
import {
  assertImportAllowance,
  assertMediaStorageAllowance,
  recordImportUsed,
  recordMediaStorageAdded,
} from "./websiteTierPlans.js";
import type { WebsiteActor } from "./websiteActor.js";

export const MAX_PACKAGE_SIZE = 2 * 1024 * 1024 * 1024; // 2 GB compressed limit
export const MAX_UNCOMPRESSED_SIZE = 4 * 1024 * 1024 * 1024; // 4 GB uncompressed limit (zip bomb defense)
export const MAX_FILE_COUNT = 3000; // max entries in zip (a 30-page site with a full gallery runs to ~1,600)
export const MAX_SINGLE_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2 GB per single asset

export type DiscoveredPage = {
  filePath: string;
  path: string;
  title: string;
  html: string;
  editableCount: number;
  originalHtml: string;
};

export type DiscoveredAsset = {
  repoPath: string;
  filename: string;
  contentType: string;
  content: Buffer;
  size: number;
  isImage: boolean;
  isCss: boolean;
  isFont: boolean;
  isScript: boolean;
};

export type MissingAssetReference = {
  url: string;
  sourceFile: string;
  element: string;
  attribute: string;
  resolvedPath: string;
};

export type ExternalResourceReference = {
  url: string;
  sourceFile: string;
  element: string;
  host: string;
  kind: "stylesheet" | "script" | "image" | "font" | "other";
};

export type PackageAnalysis = {
  isZip: boolean;
  pages: DiscoveredPage[];
  assets: DiscoveredAsset[];
  missingAssets: MissingAssetReference[];
  externalResources: ExternalResourceReference[];
  totalBytes: number;
  warnings: string[];
  sourcePackage?: SourceProjectDetection | null;
  autoBuilt?: boolean;
};

export type ImportPackageResult = {
  siteId: string;
  siteName: string;
  pagesCount: number;
  pages: Array<{ id: string; title: string; path: string; filePath: string; fields: number }>;
  assetsCount: number;
  assets: Array<{ id: string; repoPath: string; filename: string; contentType: string; size: number }>;
  missingAssets: MissingAssetReference[];
  externalResources: ExternalResourceReference[];
  warnings: string[];
  totalBytesAdded: number;
};

/**
 * Sniffs common MIME types by extension.
 */
export function mimeTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html";
    case ".css":
      return "text/css";
    case ".js":
    case ".mjs":
      return "application/javascript";
    case ".json":
      return "application/json";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".ico":
      return "image/x-icon";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    case ".eot":
      return "application/vnd.ms-fontobject";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mp3":
      return "audio/mpeg";
    // A site's brochures and terms open in the browser rather than download
    // as an unnamed binary; the rest are what a built site carries beside its pages.
    case ".pdf":
      return "application/pdf";
    case ".txt":
      return "text/plain";
    case ".xml":
      return "application/xml";
    case ".webmanifest":
      return "application/manifest+json";
    case ".avif":
      return "image/avif";
    case ".mov":
      return "video/quicktime";
    case ".ogg":
      return "audio/ogg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
      return "audio/mp4";
    default:
      return "application/octet-stream";
  }
}

/**
 * Normalizes a relative POSIX path safely and rejects path traversal.
 */
export function sanitizePackagePath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new WebsiteError(400, "Package entry has an invalid or empty path.");
  }
  if (rawPath.includes("\0")) {
    throw new WebsiteError(400, "Package entry contains null byte characters.");
  }
  // Standardize slashes
  const normalized = rawPath.replace(/\\/g, "/");

  // Reject windows drive letters (e.g. C:)
  if (/^[a-zA-Z]:/.test(normalized)) {
    throw new WebsiteError(400, `Unsafe absolute package path detected: ${rawPath}`);
  }
  // Reject leading slashes
  if (normalized.startsWith("/")) {
    throw new WebsiteError(400, `Unsafe absolute package path detected: ${rawPath}`);
  }

  // Parse segments and check for directory traversal (Zip Slip)
  const segments = normalized.split("/").filter(Boolean);
  const resolved: string[] = [];
  for (const seg of segments) {
    if (seg === ".") continue;
    if (seg === "..") {
      throw new WebsiteError(400, `Zip traversal vulnerability detected in path: ${rawPath}`);
    }
    resolved.push(seg);
  }

  if (resolved.length === 0) {
    throw new WebsiteError(400, "Package entry resolves to an empty path.");
  }

  return resolved.join("/");
}

/**
 * Determines whether a file path inside a package should be ignored.
 */
export function isIgnoredPackageEntry(normalizedPath: string): boolean {
  if (
    normalizedPath.startsWith("__MACOSX/") ||
    normalizedPath.endsWith(".DS_Store") ||
    normalizedPath.endsWith("Thumbs.db") ||
    normalizedPath.startsWith(".git/") ||
    normalizedPath === ".gitignore" ||
    normalizedPath.startsWith("node_modules/")
  ) {
    return true;
  }
  return false;
}

export const HTML_CONTAINER_DIRS = ["html-source", "dist", "out", "build", "pages", "templates", "public", "src/pages"];

/**
 * Finds a single common directory prefix shared by all provided HTML paths, if any.
 */
export function findCommonHtmlDirectory(filePaths: string[]): string {
  if (filePaths.length === 0) return "";
  const dirs = filePaths.map((p) => {
    const norm = p.replace(/\\/g, "/").replace(/^\/+/, "");
    const d = path.posix.dirname(norm);
    return d === "." ? "" : d;
  });
  if (dirs.length === 0 || dirs.some((d) => d === "")) return "";

  const splitDirs = dirs.map((d) => d.split("/"));
  const first = splitDirs[0];
  let common = "";
  for (let i = 0; i < first.length; i++) {
    const seg = first[i];
    if (splitDirs.every((parts) => parts[i] === seg)) {
      common = common ? `${common}/${seg}` : seg;
    } else {
      break;
    }
  }
  return common;
}

/**
 * Derives a clean route path for an HTML file.
 */
export function routePathForFile(filePath: string, hasRootIndex = true, baseDir?: string): string {
  let norm = filePath.replace(/\\/g, "/").replace(/^\/+/, "");

  if (baseDir) {
    const cleanBase = baseDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (cleanBase && norm.startsWith(`${cleanBase}/`)) {
      norm = norm.slice(cleanBase.length + 1);
    }
  }

  // Strip container directory prefix if HTML lives inside html-source/, dist/, out/, etc.
  for (const dir of HTML_CONTAINER_DIRS) {
    if (norm.startsWith(`${dir}/`)) {
      norm = norm.slice(dir.length + 1);
      break;
    }
  }

  // Strip generic build/export directory prefix (e.g. "ghacem-static-html", "static-html", "site-export")
  const firstDir = norm.split("/")[0];
  if (
    firstDir &&
    norm.includes("/") &&
    /^(?:[a-zA-Z0-9_\-]+-)?(?:static-html|static|html|site|website|export|dist|build)$/i.test(firstDir)
  ) {
    norm = norm.slice(firstDir.length + 1);
  }

  // Exact index.html / index.htm always maps to /
  if (norm.toLowerCase() === "index.html" || norm.toLowerCase() === "index.htm") {
    return "/";
  }

  // If there is no index.html in the package, home.html or home.htm acts as the root page /
  if (!hasRootIndex && (norm.toLowerCase() === "home.html" || norm.toLowerCase() === "home.htm")) {
    return "/";
  }

  if (/^index\.html?$/i.test(path.basename(norm))) {
    const dir = path.dirname(norm);
    return `/${dir}`.replace(/\/+/g, "/");
  }
  const clean = norm.replace(/\.html?$/i, "");
  return `/${clean}`.replace(/\/+/g, "/");
}

/**
 * Derives a human-readable title from HTML or filename.
 */
export function extractPageTitle(html: string, fallbackFilename: string): string {
  const root = parseHtml(html);
  for (const el of walk(root)) {
    if (el.tag === "title" && el.innerEnd > el.innerStart) {
      // Decoded: the page list showed "Services &amp; Capabilities".
      const title = decodeEntities(html.slice(el.innerStart, el.innerEnd)).replace(/\s+/g, " ").trim();
      if (title) return title;
    }
  }
  for (const el of walk(root)) {
    if (el.tag === "h1" && el.innerEnd > el.innerStart) {
      const h1 = decodeEntities(html.slice(el.innerStart, el.innerEnd).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
      if (h1) return h1;
    }
  }
  const base = path.basename(fallbackFilename).replace(/\.html?$/i, "");
  return base.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "Page";
}

/**
 * Resolves a relative URL reference from a source file into a normalized package asset path.
 * Supports root-relative URLs, framework public/ static/ folders, and relative paths.
 */
export function resolvePackagePath(
  relativeUrl: string,
  sourceFilePath: string,
  knownAssetPaths?: Set<string>,
): string | null {
  const cleanUrl = relativeUrl.split(/[?#]/)[0].trim();
  if (!cleanUrl) return null;
  if (/^(?:https?:|\/\/|data:|mailto:|tel:|javascript:)/i.test(cleanUrl)) return null;

  const isRootRelative = cleanUrl.startsWith("/");
  const unslashed = cleanUrl.replace(/^\/+/, "");

  try {
    const sourceDir = path.dirname(sourceFilePath).replace(/\\/g, "/");
    const docRelative = sourceDir === "." || sourceDir === "" ? unslashed : path.posix.join(sourceDir, unslashed);

    if (knownAssetPaths) {
      const candidates: string[] = [];
      if (isRootRelative) {
        candidates.push(unslashed);
        candidates.push(`public/${unslashed}`);
        candidates.push(`static/${unslashed}`);
        candidates.push(`assets/${unslashed}`);
        candidates.push(docRelative);
        candidates.push(`public/${docRelative}`);
      } else {
        candidates.push(docRelative);
        candidates.push(`public/${docRelative}`);
        candidates.push(unslashed);
        candidates.push(`public/${unslashed}`);
        candidates.push(`static/${unslashed}`);
        candidates.push(`assets/${unslashed}`);
      }

      for (const dir of HTML_CONTAINER_DIRS) {
        if (sourceDir.startsWith(dir)) {
          const strippedDir = sourceDir.slice(dir.length).replace(/^\/+/, "");
          const strippedRelative = strippedDir === "" ? unslashed : path.posix.join(strippedDir, unslashed);
          candidates.push(strippedRelative);
          candidates.push(`public/${strippedRelative}`);
          candidates.push(`static/${strippedRelative}`);
        }
      }

      for (const cand of candidates) {
        try {
          const sanitized = sanitizePackagePath(cand);
          if (knownAssetPaths.has(sanitized)) {
            return sanitized;
          }
        } catch {}
      }
    }

    const combined = isRootRelative ? unslashed : docRelative;
    return sanitizePackagePath(combined);
  } catch {
    return null;
  }
}

const tooLargeInTotal = () =>
  new WebsiteError(400, `The package exceeds the maximum uncompressed size of ${Math.round(MAX_UNCOMPRESSED_SIZE / (1024 * 1024))} MB.`);
const tooLargeAlone = (name: string) =>
  new WebsiteError(400, `The file ${name} exceeds the maximum single-file size of ${Math.round(MAX_SINGLE_FILE_SIZE / (1024 * 1024))} MB.`);

/**
 * The size an entry says it will be once inflated, from the archive's central
 * directory. JSZip keeps it on the entry's private `_data` (its own typings
 * name the field and leave it commented out); null when it is not there.
 */
function declaredSize(entry: JSZip.JSZipObject): number | null {
  const raw = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data?.uncompressedSize;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const size = raw >>> 0;
  return size >= 0 ? size : null;
}

/**
 * JSZip's StreamHelper, which `internalStream` returns. Both are in JSZip's
 * documented API but not in its typings.
 */
type InflatingEntry = {
  on(event: "data", listener: (chunk: Buffer) => void): InflatingEntry;
  on(event: "error", listener: (error: Error) => void): InflatingEntry;
  on(event: "end", listener: () => void): InflatingEntry;
  pause(): InflatingEntry;
  resume(): InflatingEntry;
};

/**
 * Inflates one entry and stops the moment it outgrows what it may be.
 *
 * The declared sizes are checked before this runs, but they are only what the
 * archive claims, and a hostile one claims a few bytes for an entry that
 * inflates to gigabytes. JSZip does compare the two — after it has inflated
 * the lot. So the bytes are counted as they come, and JSZip is paused at the
 * first that is one too many: past the single-file or package limit, or past
 * the size the archive gave for it, which an honest archive never is. What is
 * inflated after that is the rest of one 16 KB block of input, and nothing
 * keeps it.
 */
function inflateWithin(entry: JSZip.JSZipObject, name: string, packageBytesLeft: number): Promise<Buffer> {
  const declared = declaredSize(entry);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const inflating = (entry as unknown as { internalStream(type: "nodebuffer"): InflatingEntry }).internalStream("nodebuffer");
    const refuse = (error: WebsiteError) => {
      if (settled) return;
      settled = true;
      inflating.pause();
      chunks.length = 0;
      reject(error);
    };
    inflating
      .on("data", (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_SINGLE_FILE_SIZE) return refuse(tooLargeAlone(name));
        if (size > packageBytesLeft) return refuse(tooLargeInTotal());
        if (declared !== null && size > declared) return refuse(new WebsiteError(400, `The file ${name} inflates to more than the ZIP says it holds, so the package was refused.`));
        chunks.push(chunk);
      })
      // Corrupt data, a bad checksum, or a size that does not match.
      .on("error", () => refuse(new WebsiteError(400, "The ZIP file is corrupted or not a valid archive.")))
      .on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, size));
      })
      .resume();
  });
}

/**
 * Unpacks and analyzes an incoming HTML file or ZIP package without persisting yet.
 */
export async function analyzeImportPackage(input: {
  buffer: Buffer;
  filename?: string;
  autoBuild?: boolean;
}): Promise<PackageAnalysis> {
  const { buffer, filename = "import.html", autoBuild = true } = input;
  if (!buffer || buffer.length === 0) {
    throw new WebsiteError(400, "Choose a non-empty file or ZIP package to import.");
  }
  if (buffer.length > MAX_PACKAGE_SIZE) {
    throw new WebsiteError(413, `The package exceeds the maximum import size limit of ${Math.round(MAX_PACKAGE_SIZE / (1024 * 1024))} MB.`);
  }

  const isZip =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);

  const rawEntries: Array<{ path: string; content: Buffer }> = [];

  if (!isZip) {
    // Standalone HTML or HTM file
    const safePath = sanitizePackagePath(filename.toLowerCase().endsWith(".htm") ? filename : `${filename.replace(/\.html?$/i, "")}.html`);
    rawEntries.push({ path: safePath, content: buffer });
  } else {
    // Process ZIP package
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch {
      throw new WebsiteError(400, "The ZIP file is corrupted or not a valid archive.");
    }

    const zipFiles = Object.values(zip.files);
    if (zipFiles.length === 0) {
      throw new WebsiteError(400, "The ZIP archive is empty.");
    }
    if (zipFiles.length > MAX_FILE_COUNT) {
      throw new WebsiteError(400, `The package contains too many files (${zipFiles.length}). The maximum is ${MAX_FILE_COUNT}.`);
    }

    const wanted: Array<{ entry: JSZip.JSZipObject; path: string }> = [];
    for (const entry of zipFiles) {
      if (entry.dir) continue;
      const sanitized = sanitizePackagePath(entry.name);
      if (isIgnoredPackageEntry(sanitized)) continue;
      wanted.push({ entry, path: sanitized });
    }

    // Strip single common top-level directory if present (e.g. zip created of parent folder)
    if (wanted.length > 0 && wanted.every((w) => w.path.includes("/"))) {
      const firstSegment = wanted[0].path.split("/")[0];
      if (wanted.every((w) => w.path.startsWith(`${firstSegment}/`))) {
        for (const item of wanted) {
          item.path = item.path.slice(firstSegment.length + 1);
        }
      }
    }

    // Sizes are judged before anything is inflated. This used to inflate each
    // entry and then measure it, so a single entry of a few kilobytes that
    // inflates to gigabytes had taken the memory before the check could run.
    // An archive states every entry's size up front; a package that says it is
    // too big is refused on its word.
    let declaredTotal = 0;
    for (const { entry, path: sanitized } of wanted) {
      const declared = declaredSize(entry) ?? 0;
      if (declared > MAX_SINGLE_FILE_SIZE) throw tooLargeAlone(sanitized);
      declaredTotal += declared;
      if (declaredTotal > MAX_UNCOMPRESSED_SIZE) throw tooLargeInTotal();
    }

    // And one that says it is small is held to it while it inflates.
    let uncompressedTotal = 0;
    for (const { entry, path: sanitized } of wanted) {
      const content = await inflateWithin(entry, sanitized, MAX_UNCOMPRESSED_SIZE - uncompressedTotal);
      uncompressedTotal += content.length;
      if (uncompressedTotal > MAX_UNCOMPRESSED_SIZE) throw tooLargeInTotal();
      if (content.length > MAX_SINGLE_FILE_SIZE) throw tooLargeAlone(sanitized);

      rawEntries.push({ path: sanitized, content });
    }
  }

  // Separate HTML pages and Assets
  const pages: DiscoveredPage[] = [];
  const assets: DiscoveredAsset[] = [];
  let totalBytes = 0;

  let activeEntries = rawEntries;
  let htmlEntries = activeEntries.filter((e) => /\.(html|htm)$/i.test(e.path));
  let sourcePackage: SourceProjectDetection | null = null;
  let autoBuilt = false;

  if (htmlEntries.length === 0) {
    const pkgJson = activeEntries.find((e) => e.path.endsWith("package.json"))?.content.toString("utf8");
    sourcePackage = detectSourceProject(activeEntries.map((e) => e.path), pkgJson);

    if (sourcePackage.isSourceProject) {
      // 1. Try extracting prebuilt entries from out/ or dist/
      const prebuilt = extractPrebuiltEntries(activeEntries);
      if (prebuilt && prebuilt.length > 0) {
        activeEntries = prebuilt;
        htmlEntries = activeEntries.filter((e) => /\.(html|htm)$/i.test(e.path));
        autoBuilt = true;
      } else if (autoBuild !== false) {
        // 2. Try automated local build
        try {
          const built = await buildSourceProject(activeEntries);
          activeEntries = built.entries;
          htmlEntries = activeEntries.filter((e) => /\.(html|htm)$/i.test(e.path));
          autoBuilt = true;
        } catch (buildErr) {
          const msg = buildErr instanceof Error ? buildErr.message : String(buildErr);
          throw new WebsiteError(400, `${sourcePackage.guidance} (Auto-build error: ${msg})`);
        }
      } else {
        throw new WebsiteError(400, sourcePackage.guidance);
      }
    }
  }

  const commonHtmlDir = findCommonHtmlDirectory(htmlEntries.map((e) => e.path));
  const hasRootIndex = htmlEntries.some((e) => {
    let norm = e.path.replace(/\\/g, "/").replace(/^\/+/, "");
    if (commonHtmlDir && norm.startsWith(`${commonHtmlDir}/`)) {
      norm = norm.slice(commonHtmlDir.length + 1);
    }
    for (const dir of HTML_CONTAINER_DIRS) {
      if (norm.startsWith(`${dir}/`)) {
        norm = norm.slice(dir.length + 1);
        break;
      }
    }
    return norm.toLowerCase() === "index.html" || norm.toLowerCase() === "index.htm";
  });

  for (const entry of activeEntries) {
    totalBytes += entry.content.length;
    const isHtml = /\.(html|htm)$/i.test(entry.path);
    if (isHtml) {
      const htmlText = entry.content.toString("utf8");
      const title = extractPageTitle(htmlText, entry.path);
      const routePath = routePathForFile(entry.path, hasRootIndex, commonHtmlDir);
      const fields = discoverFields(htmlText).fields;
      const editableCount = fields.filter((f) => f.kind !== "container" && f.tag !== "title" && f.tag !== "meta").length;

      pages.push({
        filePath: entry.path,
        path: routePath,
        title,
        html: htmlText,
        editableCount,
        originalHtml: htmlText,
      });
    } else {
      const contentType = mimeTypeFromPath(entry.path);
      assets.push({
        repoPath: entry.path,
        filename: path.basename(entry.path),
        contentType,
        content: entry.content,
        size: entry.content.length,
        isImage: contentType.startsWith("image/"),
        isCss: contentType === "text/css",
        isFont: contentType.startsWith("font/") || contentType.includes("fontobject"),
        isScript: contentType.includes("javascript"),
      });
    }
  }

  if (pages.length === 0) {
    if (sourcePackage && sourcePackage.isSourceProject) {
      throw new WebsiteError(400, sourcePackage.guidance);
    }
    throw new WebsiteError(400, "No HTML pages were found in the imported package. Provide at least one .html or .htm file.");
  }

  // Ensure root / index page exists or designate home/main/first as root
  let hasRoot = pages.some((p) => p.path === "/");
  if (!hasRoot) {
    const indexCandidate = pages.find((p) => /^index\.html?$/i.test(path.basename(p.filePath)));
    if (indexCandidate) {
      const rootDir = path.dirname(indexCandidate.filePath).replace(/\\/g, "/");
      indexCandidate.path = "/";
      hasRoot = true;
      if (rootDir && rootDir !== ".") {
        for (const p of pages) {
          if (p !== indexCandidate && p.filePath.startsWith(`${rootDir}/`)) {
            const subNorm = p.filePath.slice(rootDir.length + 1);
            p.path = routePathForFile(subNorm, true);
          }
        }
      }
    } else {
      const homeCandidate = pages.find((p) => /^\/(?:home|main|default)$/i.test(p.path));
      if (homeCandidate) {
        homeCandidate.path = "/";
        hasRoot = true;
      } else if (pages.length === 1) {
        pages[0].path = "/";
        hasRoot = true;
      }
    }
  }

  // Always sort root "/" page first so editor opens the homepage
  pages.sort((a, b) => (a.path === "/" ? -1 : b.path === "/" ? 1 : 0));

  // Create lookup for local assets
  const assetPaths = new Set(assets.map((a) => a.repoPath));
  const missingAssets: MissingAssetReference[] = [];
  const externalResources: ExternalResourceReference[] = [];
  const warnings: string[] = [];

  // Scan pages for asset references and report missing or external
  for (const page of pages) {
    const root = parseHtml(page.html);
    for (const node of walk(root)) {
      // Check href attributes on link elements
      if (node.tag === "link") {
        const href = attr(node, "href");
        const rel = attr(node, "rel")?.toLowerCase() || "";
        if (href) {
          if (/^(?:https?:|\/\/)/i.test(href)) {
            try {
              const u = new URL(href.startsWith("//") ? `https:${href}` : href);
              externalResources.push({
                url: href,
                sourceFile: page.filePath,
                element: "link",
                host: u.hostname,
                kind: rel.includes("stylesheet") ? "stylesheet" : rel.includes("font") ? "font" : "other",
              });
            } catch {}
          } else if (!href.startsWith("data:") && !href.startsWith("#") && !href.startsWith("mailto:") && !href.startsWith("tel:") && !href.startsWith("javascript:")) {
            const resolved = resolvePackagePath(href, page.filePath, assetPaths);
            if (resolved && !assetPaths.has(resolved) && !pages.some((p) => p.filePath === resolved)) {
              missingAssets.push({
                url: href,
                sourceFile: page.filePath,
                element: `<link rel="${rel}">`,
                attribute: "href",
                resolvedPath: resolved,
              });
            }
          }
        }
      }

      // Check src on scripts
      if (node.tag === "script") {
        const src = attr(node, "src");
        if (src) {
          if (/^(?:https?:|\/\/)/i.test(src)) {
            try {
              const u = new URL(src.startsWith("//") ? `https:${src}` : src);
              externalResources.push({
                url: src,
                sourceFile: page.filePath,
                element: "script",
                host: u.hostname,
                kind: "script",
              });
            } catch {}
          } else if (!src.startsWith("data:")) {
            const resolved = resolvePackagePath(src, page.filePath, assetPaths);
            if (resolved && !assetPaths.has(resolved)) {
              missingAssets.push({
                url: src,
                sourceFile: page.filePath,
                element: "<script>",
                attribute: "src",
                resolvedPath: resolved,
              });
            }
          }
        }
      }

      // Check src and srcset on images
      if (node.tag === "img" || node.tag === "source") {
        const src = attr(node, "src");
        if (src) {
          if (/^(?:https?:|\/\/)/i.test(src)) {
            try {
              const u = new URL(src.startsWith("//") ? `https:${src}` : src);
              externalResources.push({
                url: src,
                sourceFile: page.filePath,
                element: `<${node.tag}>`,
                host: u.hostname,
                kind: "image",
              });
            } catch {}
          } else if (!src.startsWith("data:")) {
            const resolved = resolvePackagePath(src, page.filePath, assetPaths);
            if (resolved && !assetPaths.has(resolved)) {
              missingAssets.push({
                url: src,
                sourceFile: page.filePath,
                element: `<${node.tag}>`,
                attribute: "src",
                resolvedPath: resolved,
              });
            }
          }
        }

        const srcset = attr(node, "srcset");
        if (srcset) {
          const candidates = srcset.split(",").map((c) => c.trim().split(/\s+/)[0]).filter(Boolean);
          for (const cand of candidates) {
            if (/^(?:https?:|\/\/)/i.test(cand)) {
              try {
                const u = new URL(cand.startsWith("//") ? `https:${cand}` : cand);
                externalResources.push({
                  url: cand,
                  sourceFile: page.filePath,
                  element: `<${node.tag} srcset>`,
                  host: u.hostname,
                  kind: "image",
                });
              } catch {}
            } else if (!cand.startsWith("data:")) {
              const resolved = resolvePackagePath(cand, page.filePath, assetPaths);
              if (resolved && !assetPaths.has(resolved)) {
                missingAssets.push({
                  url: cand,
                  sourceFile: page.filePath,
                  element: `<${node.tag} srcset>`,
                  attribute: "srcset",
                  resolvedPath: resolved,
                });
              }
            }
          }
        }
      }

      // Check inline styles for background images
      const style = attr(node, "style");
      if (style && /url\s*\(/i.test(style)) {
        const urlMatches = style.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi);
        for (const match of urlMatches) {
          const bgUrl = match[1]?.trim();
          if (!bgUrl) continue;
          if (/^(?:https?:|\/\/)/i.test(bgUrl)) {
            try {
              const u = new URL(bgUrl.startsWith("//") ? `https:${bgUrl}` : bgUrl);
              externalResources.push({
                url: bgUrl,
                sourceFile: page.filePath,
                element: `<${node.tag} style>`,
                host: u.hostname,
                kind: "image",
              });
            } catch {}
          } else if (!bgUrl.startsWith("data:")) {
            const resolved = resolvePackagePath(bgUrl, page.filePath, assetPaths);
            if (resolved && !assetPaths.has(resolved)) {
              missingAssets.push({
                url: bgUrl,
                sourceFile: page.filePath,
                element: `<${node.tag} style="background: url(...)">`,
                attribute: "style",
                resolvedPath: resolved,
              });
            }
          }
        }
      }
    }
  }

  // Scan CSS files for font and image references
  for (const asset of assets) {
    if (!asset.isCss) continue;
    const cssText = asset.content.toString("utf8");
    const urlMatches = cssText.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi);
    for (const match of urlMatches) {
      const targetUrl = match[1]?.trim();
      if (!targetUrl || targetUrl.startsWith("data:")) continue;
      if (/^(?:https?:|\/\/)/i.test(targetUrl)) {
        try {
          const u = new URL(targetUrl.startsWith("//") ? `https:${targetUrl}` : targetUrl);
          externalResources.push({
            url: targetUrl,
            sourceFile: asset.repoPath,
            element: "@import or url()",
            host: u.hostname,
            kind: "other",
          });
        } catch {}
      } else {
        const resolved = resolvePackagePath(targetUrl, asset.repoPath, assetPaths);
        if (resolved && !assetPaths.has(resolved)) {
          missingAssets.push({
            url: targetUrl,
            sourceFile: asset.repoPath,
            element: "css url()",
            attribute: "url",
            resolvedPath: resolved,
          });
        }
      }
    }
  }

  if (missingAssets.length > 0) {
    warnings.push(`${missingAssets.length} linked asset${missingAssets.length === 1 ? " is" : "s are"} missing from the package.`);
  }

  return {
    isZip,
    pages,
    assets,
    missingAssets,
    externalResources,
    totalBytes,
    warnings,
    sourcePackage,
    autoBuilt,
  };
}

/**
 * Rewrites relative references in HTML to hosted asset URLs when needed.
 */
export function rewritePageAssetReferences(
  html: string,
  pageFilePath: string,
  site: Pick<Site, "publicUrl">,
  knownAssets: DiscoveredAsset[],
): string {
  let updated = html;
  const pageDir = path.dirname(pageFilePath).replace(/\\/g, "/");

  for (const asset of knownAssets) {
    const hosted = isR2Configured() ? getR2PublicUrl(asset.repoPath) : assetUrl(site, asset.repoPath);

    // Matches relative references to this asset
    const exactPath = asset.repoPath;
    const webPath = exactPath.replace(/^(?:public|static)\//, "");

    const relativeVariants = new Set<string>([
      `"${exactPath}"`,
      `'${exactPath}'`,
      `"./${exactPath}"`,
      `'./${exactPath}'`,
      `"/${exactPath}"`,
      `'/${exactPath}'`,
    ]);

    if (webPath !== exactPath) {
      relativeVariants.add(`"${webPath}"`);
      relativeVariants.add(`'${webPath}'`);
      relativeVariants.add(`"./${webPath}"`);
      relativeVariants.add(`'./${webPath}'`);
      relativeVariants.add(`"/${webPath}"`);
      relativeVariants.add(`'/${webPath}'`);
    }

    // Relative from page directory
    if (pageDir !== "." && pageDir !== "") {
      const relFromPage = path.posix.relative(pageDir, exactPath);
      relativeVariants.add(`"${relFromPage}"`);
      relativeVariants.add(`'${relFromPage}'`);
      if (webPath !== exactPath) {
        const relWeb = path.posix.relative(pageDir, webPath);
        relativeVariants.add(`"${relWeb}"`);
        relativeVariants.add(`'${relWeb}'`);
      }
    }

    for (const variant of relativeVariants) {
      if (updated.includes(variant)) {
        const quote = variant[0];
        updated = updated.split(variant).join(`${quote}${hosted}${quote}`);
      }
    }
  }

  return healWebflowFouc(updated);
}

/** Neutralize Webflow FOUC lockup if present so subsequent sections remain visible outside Webflow. */
export function healWebflowFouc(html: string): string {
  if (!html.includes("w-mod-ix3") || html.includes("data-dw-wmod-heal")) return html;
  const healScript = '<script data-dw-wmod-heal>if(typeof document!=="undefined"&&document.documentElement)document.documentElement.classList.add("w-mod-ix3");</script>';
  const headClose = html.indexOf("</head>");
  return headClose !== -1 ? html.slice(0, headClose) + healScript + html.slice(headClose) : healScript + html;
}

/**
 * Commits an unpacked package (pages and assets) transactionally into a Site.
 */
export async function commitPackageToSite(input: {
  req: WebsiteActor;
  siteId: string;
  analysis: PackageAnalysis;
}): Promise<ImportPackageResult> {
  const { req, siteId, analysis } = input;
  const site = await prisma.site.findUniqueOrThrow({
    where: { id: siteId },
    select: { id: true, name: true, publicUrl: true },
  });

  // Verify quotas and allowances
  await assertImportAllowance(req, siteId);
  for (const asset of analysis.assets) {
    await assertMediaStorageAllowance(req, asset.size, siteId, "image");
  }
  const totalAssetBytes = analysis.assets.reduce((sum, a) => sum + a.size, 0);
  if (totalAssetBytes > 0) {
    await assertMediaStorageAllowance(req, totalAssetBytes, siteId, "quota-only");
  }

  // Pre-rewrite HTML references for each page
  const preparedPages = analysis.pages.map((page) => {
    const rewrittenHtml = rewritePageAssetReferences(page.html, page.filePath, site, analysis.assets);
    return {
      ...page,
      rewrittenHtml,
    };
  });

  // Upload assets to Cloudflare R2 if configured
  if (isR2Configured()) {
    for (const asset of analysis.assets) {
      if (asset.content) {
        await uploadToR2(asset.content, {
          mimeType: asset.contentType,
          key: asset.repoPath,
        }).catch((err) => {
          console.warn(`[packageImport] Failed to upload ${asset.repoPath} to Cloudflare R2:`, err);
        });
      }
    }
  }

  // Database transaction: persist pages and assets
  const { createdPages, createdAssets } = await prisma.$transaction(async (tx) => {
    const createdAssetsList: Array<{ id: string; repoPath: string; filename: string; contentType: string; size: number }> = [];

    // 1. Insert or update assets
    for (const asset of analysis.assets) {
      const record = await tx.siteAsset.upsert({
        where: { siteId_repoPath: { siteId, repoPath: asset.repoPath } },
        create: {
          siteId,
          repoPath: asset.repoPath,
          filename: asset.filename,
          contentType: asset.contentType,
          content: asset.content,
          size: asset.size,
          alt: "",
        },
        update: {
          filename: asset.filename,
          contentType: asset.contentType,
          content: asset.content,
          size: asset.size,
        },
        select: { id: true, repoPath: true, filename: true, contentType: true, size: true },
      });
      createdAssetsList.push(record);
    }

    // 2. Insert or update pages and their initial version snapshot
    const createdPagesList: Array<{ id: string; title: string; path: string; filePath: string; fields: number }> = [];

    for (const page of preparedPages) {
      // Find existing or create new
      let pageRecord = await tx.sitePage.findFirst({
        where: { siteId, OR: [{ filePath: page.filePath }, { path: page.path }] },
        select: { id: true },
      });

      if (pageRecord) {
        pageRecord = await tx.sitePage.update({
          where: { id: pageRecord.id },
          data: {
            title: page.title,
            filePath: page.filePath,
            path: page.path,
            sourceHtml: page.rewrittenHtml,
          },
          select: { id: true },
        });
      } else {
        pageRecord = await tx.sitePage.create({
          data: {
            siteId,
            title: page.title,
            filePath: page.filePath,
            path: page.path,
            sourceHtml: page.rewrittenHtml,
          },
          select: { id: true },
        });
      }

      // 3. Create version 1 (snapshot of original imported source for recovery)
      const nextVersionNumber = ((await tx.sitePageVersion.count({ where: { pageId: pageRecord.id } })) || 0) + 1;
      await tx.sitePageVersion.create({
        data: {
          pageId: pageRecord.id,
          number: nextVersionNumber,
          html: page.rewrittenHtml,
          values: { initialImport: true, filePath: page.filePath, fields: page.editableCount },
          publishedById: req.dbUser?.id ?? null,
        },
      });

      createdPagesList.push({
        id: pageRecord.id,
        title: page.title,
        path: page.path,
        filePath: page.filePath,
        fields: page.editableCount,
      });
    }

    // 4. Record audit event with visible results (no silent skips)
    await tx.siteAuditEvent.create({
      data: {
        siteId,
        kind: "PACKAGE_IMPORTED",
        summary: `Imported ${analysis.isZip ? "ZIP package" : "HTML page"} with ${createdPagesList.length} page${createdPagesList.length === 1 ? "" : "s"} and ${createdAssetsList.length} asset${createdAssetsList.length === 1 ? "" : "s"}`,
        actorName: req.dbUser?.name ?? "Website editor",
        actorId: req.dbUser?.id,
        detail: {
          pagesCount: createdPagesList.length,
          assetsCount: createdAssetsList.length,
          totalBytesAdded: totalAssetBytes,
          missingAssetsCount: analysis.missingAssets.length,
          missingAssets: analysis.missingAssets,
          externalResourcesCount: analysis.externalResources.length,
        },
      },
    });

    return { createdPages: createdPagesList, createdAssets: createdAssetsList };
  });

  // Track quotas used
  if (totalAssetBytes > 0) {
    recordMediaStorageAdded(req, totalAssetBytes);
  }
  await recordImportUsed(req, siteId);

  return {
    siteId: site.id,
    siteName: site.name,
    pagesCount: createdPages.length,
    pages: createdPages,
    assetsCount: createdAssets.length,
    assets: createdAssets,
    missingAssets: analysis.missingAssets,
    externalResources: analysis.externalResources,
    warnings: analysis.warnings,
    totalBytesAdded: totalAssetBytes,
  };
}
