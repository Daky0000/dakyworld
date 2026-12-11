export type QualityIssue = { id: string; category: "Accessibility" | "Layout" | "Links" | "SEO" | "Media"; message: string; fieldId?: string };
export type QualityReport = { issues: QualityIssue[]; scanned: number; truncated: boolean; viewport: number; checkedAt: string };

function rgb(raw: string): number[] | null {
  const match = /^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(raw);
  return match && (match[4] === undefined || Number(match[4]) === 1) ? match.slice(1, 4).map(Number) : null;
}
function luminance(color: number[]) {
  return color.map(value => { const s = value / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4; }).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
}
/** Checks the rendered viewport only. Never fetch third-party URLs or claim a complete accessibility audit. */
export function scanWebsiteQuality(doc: Document): QualityReport {
  const win = doc.defaultView;
  if (!win) throw new Error("Wait for the page preview to load, then run checks again.");
  const issues: QualityIssue[] = [];
  const add = (category: QualityIssue["category"], message: string, element?: Element) => {
    if (issues.length >= 200) return;
    issues.push({ id: `${category}-${issues.length}`, category, message, fieldId: element?.closest("[data-dw-field]")?.getAttribute("data-dw-field") ?? undefined });
  };
  const visible = (element: Element) => {
    const style = win.getComputedStyle(element);
    return element.getClientRects().length > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  if (!doc.title.trim()) add("SEO", "Add a browser title in Page SEO.");
  if (!doc.querySelector('meta[name="description"]')?.getAttribute("content")?.trim()) add("SEO", "Add a search description in Page SEO.");
  const h1s = [...doc.querySelectorAll("h1")].filter(visible);
  if (h1s.length !== 1) add("Accessibility", `Use one visible H1; this viewport has ${h1s.length}.`, h1s[0]);
  let lastLevel = 0;
  for (const heading of doc.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    if (!visible(heading)) continue;
    const level = Number(heading.tagName.slice(1));
    if (lastLevel && level > lastLevel + 1) add("Accessibility", `Heading skips from H${lastLevel} to H${level}.`, heading);
    lastLevel = level;
  }
  const elements = [...doc.body.querySelectorAll<HTMLElement>("*")];
  const candidates = elements.slice(0, 2000);
  const width = doc.documentElement.clientWidth;
  for (const element of candidates) {
    if (!visible(element) || ["SCRIPT", "STYLE", "LINK", "META"].includes(element.tagName)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width > width + 2 && win.getComputedStyle(element).position !== "fixed") add("Layout", `${element.tagName.toLowerCase()} is wider than this ${width}px viewport. Check width, wrapping, and spacing.`, element);
    if (element.tagName === "IMG") {
      const image = element as HTMLImageElement;
      if (!image.hasAttribute("alt")) add("Accessibility", "Image has no alt attribute. Add a description, or an empty alt for decoration.", image);
      if (image.complete && image.naturalWidth === 0 && image.getAttribute("src")) add("Media", "Image could not load in this preview. Check its source before publishing.", image);
    }
    const labelled = (target: HTMLElement) => Boolean(target.getAttribute("aria-label")?.trim() || target.getAttribute("title")?.trim()
      || target.textContent?.trim() || [...target.querySelectorAll("img[alt]")].some(image => image.getAttribute("alt")?.trim())
      || target.getAttribute("aria-labelledby")?.split(/\s+/).some(id => doc.getElementById(id)?.textContent?.trim()));
    if (element.matches('a[href],button,[role="button"]') && !labelled(element)) add("Accessibility", "Interactive element has no accessible name.", element);
    if (element.matches('input:not([type="hidden"]):not([type="submit"]):not([type="button"]),select,textarea')) {
      const input = element as HTMLInputElement;
      if (!input.labels?.length && !input.getAttribute("aria-label") && !input.getAttribute("aria-labelledby")) add("Accessibility", "Form control needs a visible label or accessible name.", element);
    }
    if (element.tagName === "A") {
      const href = element.getAttribute("href")?.trim() ?? "";
      if (!href || href === "#") add("Links", "Link has an empty or placeholder destination.", element);
      else if (href.startsWith("#")) {
        let id = href.slice(1); try { id = decodeURIComponent(id); } catch { /* Invalid escape is reported as a missing target. */ }
        if (!doc.getElementById(id) && !doc.getElementsByName(id).length) add("Links", `Link target ${href} does not exist on this page.`, element);
      }
    }
    const ownText = [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim());
    if (!ownText) continue;
    const style = win.getComputedStyle(element);
    const foreground = rgb(style.color);
    let background: number[] | null = null;
    let at: Element | null = element;
    let uncertain = false;
    while (at) {
      const current = win.getComputedStyle(at);
      if (current.backgroundImage !== "none" || Number(current.opacity) < 1 || current.filter !== "none") { uncertain = true; break; }
      background = rgb(current.backgroundColor);
      if (background) break;
      if (!/^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/.test(current.backgroundColor)) { uncertain = true; break; }
      at = at.parentElement;
    }
    if (!foreground || uncertain) continue;
    background ??= [255, 255, 255];
    const lights = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
    const ratio = (lights[1] + .05) / (lights[0] + .05);
    const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) add("Accessibility", `Text contrast is ${ratio.toFixed(1)}:1; aim for ${large ? "3" : "4.5"}:1 on this solid background.`, element);
  }
  return { issues, scanned: candidates.length, truncated: elements.length > candidates.length || issues.length >= 200, viewport: width, checkedAt: new Date().toISOString() };
}
