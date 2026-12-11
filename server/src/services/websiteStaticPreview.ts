import type { Site, SitePage } from "@prisma/client";
import { buildPreview } from "./website/index.js";
import { pageUrl } from "./website/site.js";
import { tailwindCdnCss } from "./website/cdnStyles.js";
import { embedWebsiteAssets } from "./websiteAssets.js";

/** Static srcdoc previews keep the correct page base and include private unpublished assets. */
export async function websiteStaticPreview(site: Site, page: SitePage, html: string) {
  const css = await tailwindCdnCss(html);
  const preview = buildPreview(html, pageUrl(site, page), undefined, false, css);
  return embedWebsiteAssets(site, preview.html);
}
