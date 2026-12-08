#!/usr/bin/env python3
"""Rebuild a website's pages inside another website's real layout.

    python layoutclone.py --design https://reference.example --content https://www.example.com

There is no layout of its own here: the reference page is the layout. Its
HTML, stylesheets, fonts, pictures, header, sections, grids and footer are
copied, and the content site's words, pictures and links are poured into them. Every page of
the content site is then written into that layout, section by section:

  1. crawl the content site (sitefetch.crawl: same host, robots.txt respected);
  2. download the reference home page with its stylesheets, fonts and pictures,
     and drop its scripts (they would re-run the template's own animations and
     forms, and the editor freezes them anyway);
  3. split both pages into sections, and each section into slots: eyebrow,
     title, paragraphs, a list of repeated items (cards, steps, people, stats),
     pictures and buttons;
  4. for each content section pick the reference section that fits it best
     (the hero for the first, a section with cards for content with cards...),
     copy it, and fill its slots. Items are cloned or removed to match. Any
     template text left over is removed, so nothing of the reference's copy
     ("based in San Francisco") reaches the result;
  5. the header and footer keep the reference's design with the content site's
     name, menu, email, phone and copyright.

No model or agent is involved. Needs Pillow and beautifulsoup4.
"""
import argparse
import copy
import os
import re
import sys
import time
import urllib.parse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sitefetch as rd  # noqa: E402  (crawl, fetch, decode, norm, host_of, zip_dir, log)
from bs4 import BeautifulSoup, Comment, NavigableString, Tag  # noqa: E402
from PIL import Image  # noqa: E402

log = rd.log
HEADINGS = ("h1", "h2", "h3", "h4", "h5", "h6")
DROP_TAGS = ("script", "noscript", "template")
SECTION_CLASS = re.compile(r"(^|[-_\s])(section|hero|banner|cta|footer-cta)([-_\s0-9]|$)", re.I)
WORD = re.compile(r"[A-Za-zÀ-ɏЀ-ӿ]{2,}")
URL_IN_CSS = re.compile(r"url\(\s*(['\"]?)([^'\")]+)\1\s*\)")


def squash(s):
    return re.sub(r"\s+", " ", s or "").strip()


def text_of(el):
    return squash(el.get_text(" ", strip=True)) if el is not None else ""


def classes(el):
    return " ".join(el.get("class") or []) if isinstance(el, Tag) else ""


def set_text(el, text, filled):
    el.clear()
    el.append(NavigableString(text))
    filled.add(id(el))


# =========================================================================== sections
HIDDEN_CLASS = re.compile(r"(^|[-_\s])(mobile|sidebar|panel|popup|modal|offcanvas|search|cookie|preloader|loader|w-condition-invisible|badge)([-_\s0-9]|$)", re.I)


def is_hidden(el):
    st = (el.get("style") or "").replace(" ", "").lower()
    return "display:none" in st or el.has_attr("hidden") or bool(HIDDEN_CLASS.search(classes(el)))


def is_chrome(el):
    """Header, navigation and footer: handled on their own."""
    if el.name in ("header", "footer", "nav") or is_hidden(el):
        return True
    c = classes(el).lower()
    return bool(re.search(r"(^|[-_\s])(navbar|nav|menu|header|footer|topbar)([-_\s0-9]|$)", c)) and len(el.find_all(HEADINGS)) <= 1


def section_like(el):
    return el.name == "section" or bool(SECTION_CLASS.search(classes(el)))


def kids_of(node):
    return [k for k in node.find_all(recursive=False) if isinstance(k, Tag) and k.name not in DROP_TAGS + ("style", "link", "meta", "svg") and text_of(k)]


def split_sections(body, exclude=()):
    """The page's content sections, in order, with header and footer left out."""
    out = []
    skip = {id(e) for e in exclude if e is not None}

    def walk(node, depth):
        kids = [k for k in kids_of(node) if not is_chrome(k) and id(k) not in skip]
        if skip:  # a wrapper holding the header or footer is walked into, never taken whole
            inner = [k for k in kids if any(id(e) in skip for e in k.find_all(True))]
            if inner:
                for k in kids:
                    if k in inner:
                        walk(k, depth + 1)
                    elif section_like(k) or k.find(HEADINGS):
                        out.append(k)
                return
        if not kids:
            return
        secs = [k for k in kids if section_like(k)]
        with_heading = [k for k in kids if k.find(("h1", "h2", "h3"))]
        if len(kids) >= 2 and len(secs) >= max(1, len(kids) / 2):
            for k in kids:
                if not section_like(k) and sum(1 for g in kids_of(k) if section_like(g)) >= 2:
                    walk(k, depth + 1)  # a wrapper of sections beside the hero ("main-content")
                elif section_like(k) or k.find(HEADINGS) or len(text_of(k)) > 40:
                    out.append(k)
        elif depth < 8 and len(with_heading) >= 2 and not section_like(node):
            for k in kids:
                if k.find(HEADINGS) or len(text_of(k)) > 40:
                    walk(k, depth + 1) if not section_like(k) and len([g for g in kids_of(k) if g.find(("h1", "h2", "h3"))]) >= 2 else out.append(k)
        elif depth < 8 and len(kids) == 1 and not section_like(node):
            walk(kids[0], depth + 1)
        elif node.name != "body":
            out.append(node)
        else:
            out.extend(kids)

    walk(body, 0)
    if len(out) < 3:
        # Builders with generated class names (Framer, some React sites): the
        # section list is the element with the most substantial children.
        best, best_n = None, 0
        for el in body.find_all(True):
            if is_chrome(el) or id(el) in skip:
                continue
            kids = [k for k in kids_of(el) if not is_chrome(k) and id(k) not in skip and (len(text_of(k)) > 30 or k.find("img")) and not any(id(e) in skip for e in [k] + k.find_all(True))]
            if len(kids) > best_n:
                best, best_n = kids, len(kids)
        if best_n >= 3:
            out = best
    # Anything after the footer is not the page: template-shop popups, chat widgets.
    footer = next((e for e in exclude if e is not None and e.name != "header" and re.search(r"footer", e.name + classes(e), re.I)), None)
    if footer is not None and footer.sourceline is not None:
        at = (footer.sourceline, footer.sourcepos or 0)
        out = [s for s in out if s.sourceline is None or (s.sourceline, s.sourcepos or 0) < at]
    return out


def find_header(body):
    h = body.find("header")
    if h:
        return h
    start = body.find("nav")
    if start is None:
        for el in body.find_all(True):
            if re.search(r"(^|[-_\s])(nav|navbar|menu|header)([-_\s]|$)", classes(el), re.I) and len(el.find_all("a")) >= 3:
                start = el
                break
    if start is None:
        return None
    # Up from the menu to the block that holds it, stopping before anything that
    # also holds the page's content (a wrapper of the whole page is not a header).
    top = start
    while top.parent is not None and top.parent.name != "body":
        parent = top.parent
        if parent.find("h1") or len(WORD.findall(text_of(parent))) > len(WORD.findall(text_of(top))) + 40:
            break
        top = parent
    return top


def find_footer(body):
    f = body.find_all("footer")
    if f:
        return f[-1]
    cands = [el for el in body.find_all(True) if re.search(r"(^|[-_\s])footer", classes(el), re.I)]
    cands = [el for el in cands if not any(p in cands for p in el.parents)]
    return cands[-1] if cands else None


# =========================================================================== items
def item_signature(el):
    return (el.name, classes(el))


def find_items(block):
    """The largest run of look-alike children that each carry text: cards, steps, people."""
    best, best_score = None, 0
    for cont in [block] + block.find_all(True):
        kids = [k for k in cont.find_all(recursive=False) if isinstance(k, Tag)]
        if len(kids) < 2:
            continue
        sig = Counter(item_signature(k) for k in kids)
        s, n = sig.most_common(1)[0]
        if n < 2:
            continue
        group = [k for k in kids if item_signature(k) == s and text_of(k)]
        if len(group) < 2:
            continue
        if any(len(text_of(k)) > 600 for k in group):
            continue
        # Counter digits (0-9 strips for odometer animations) and single letters are not items.
        if sum(1 for k in group if WORD.search(text_of(k))) < max(2, len(group) / 2):
            continue
        has_head = sum(1 for k in group if k.find(HEADINGS) or k.find(["strong", "b"]))
        avg = sum(len(text_of(k)) for k in group) / len(group)
        score = len(group) * (3 if has_head >= len(group) / 2 else 1) + (2 if any(k.find("img") for k in group) else 0) + min(3, avg / 40)
        # A list of links (menus, tag clouds) is not a list of items.
        if all(k.name == "a" and len(text_of(k)) < 25 for k in group) and not any(k.find("img") for k in group):
            continue
        if score > best_score:
            best, best_score = (cont, group), score
    return best


INLINE = {"span", "strong", "b", "em", "i", "br", "small", "sup", "sub", "u", "mark"}
TITLE_CLASS = re.compile(r"title|heading|headline", re.I)


def text_leaves(el):
    """Elements that hold words directly: a paragraph, or a div whose children are only inline."""
    out = []
    for d in el.find_all(True):
        if d.name in INLINE or d.name in ("a", "button", "label", "option", "style", "script"):
            continue
        if any(isinstance(k, Tag) and k.name not in INLINE for k in d.children):
            continue
        if WORD.search(text_of(d)):
            out.append(d)
    return out


def heading_of(el, skip=()):
    for h in el.find_all(["h1", "h2"]) + el.find_all(HEADINGS):
        if id(h) not in skip:
            return h
    for d in text_leaves(el):
        if id(d) not in skip and TITLE_CLASS.search(classes(d)):
            return d
    return None


def item_parts(item):
    title = item.find(HEADINGS) or next((d for d in text_leaves(item) if TITLE_CLASS.search(classes(d))), None) or item.find(["strong", "b"])
    if title is None:
        leaves = text_leaves(item)
        title = next((d for d in leaves if len(text_of(d)) < 60), None)
    paras = [p for p in item.find_all("p") if text_of(p) and (title is None or p is not title and title not in p.parents)]
    if not paras:
        paras = [d for d in text_leaves(item) if d is not title and (title is None or title not in d.parents and d not in title.parents) and len(text_of(d)) > 15]
    return title, paras


# =========================================================================== content model
def bg_url(el):
    m = re.search(r"background(?:-image)?\s*:[^;]*url\(\s*['\"]?([^'\")]+)", el.get("style") or "")
    return m.group(1) if m else None


def img_src(img, base):
    src = img.get("src") or img.get("data-src") or ""
    if (not src or src.startswith("data:")) and img.get("srcset"):
        src = img["srcset"].split(",")[-1].strip().split(" ")[0]
    if not src or src.startswith("data:"):
        return None
    return urllib.parse.urljoin(base, src)


def read_block(el, base):
    """A content section as data: what it says, not how it looks."""
    el = copy.copy(el)
    for bad in el.find_all(["script", "style", "noscript", "form", "svg", "template"]):
        bad.decompose()
    title_el = el.find(["h1", "h2"]) or el.find(HEADINGS)
    items = []
    found = find_items(el)
    item_nodes = set()
    if found:
        _, group = found
        for it in group:
            t, ps = item_parts(it)
            img = it.find("img")
            a = it if it.name == "a" else it.find("a", href=True)
            items.append({
                "title": text_of(t) if t else "",
                "text": " ".join(text_of(p) for p in ps)[:500] or (text_of(it).replace(text_of(t) if t else "", "", 1).strip()[:300]),
                "img": img_src(img, base) if img else (bg_url(it) and urllib.parse.urljoin(base, bg_url(it))),
                "alt": (img.get("alt") if img else "") or "",
                "href": urllib.parse.urljoin(base, a["href"]) if a is not None and a.get("href") else None,
            })
            item_nodes.add(id(it))
            for d in it.find_all(True):
                item_nodes.add(id(d))
    eyebrow = ""
    if title_el is not None:
        for prev in title_el.find_all_previous(True):
            if prev is el or el not in prev.parents:
                break
            t = text_of(prev)
            if prev.find(True) is None and 2 < len(t) < 70 and prev.name not in HEADINGS:
                eyebrow = t
                break
    paras = [text_of(p) for p in el.find_all(["p", "blockquote"]) if id(p) not in item_nodes and len(text_of(p)) > 1 and (title_el is None or title_el not in p.parents)]
    if not paras:  # sites that write copy in divs
        for d in el.find_all(["div", "span"]):
            if id(d) in item_nodes or d.find(True):
                continue
            t = text_of(d)
            if len(t) > 60:
                paras.append(t)
    imgs = []
    for img in el.find_all("img"):
        if id(img) in item_nodes:
            continue
        s = img_src(img, base)
        if s and not s.lower().endswith(".svg"):
            imgs.append((s, img.get("alt") or ""))
    for d in [el] + el.find_all(True):
        u = bg_url(d)
        if u and id(d) not in item_nodes:
            imgs.append((urllib.parse.urljoin(base, u), ""))
    buttons = []
    for a in el.find_all("a", href=True):
        if id(a) in item_nodes:
            continue
        t = text_of(a)
        if 1 < len(t) < 40:
            buttons.append((t, urllib.parse.urljoin(base, a["href"])))
    return {
        "id": el.get("id"),
        "eyebrow": eyebrow,
        "title": text_of(title_el) if title_el is not None else "",
        "h1": title_el is not None and title_el.name == "h1",
        "paras": paras[:8],
        "items": items[:16],
        "imgs": imgs[:8],
        "buttons": buttons[:3],
    }


def read_chrome(soup, base, host):
    """Name, logo, menu, contact details and copyright of the content site."""
    header = find_header(soup.body)
    footer = find_footer(soup.body)
    name = ""
    og = soup.find("meta", attrs={"property": "og:site_name"})
    if og and og.get("content"):
        name = squash(og["content"])
    logo = None
    if header is not None:
        brand = header.find("a", href=True)
        for a in header.find_all("a", href=True):
            href = urllib.parse.urljoin(base, a["href"])
            if rd.norm(href) == rd.norm(f"{urllib.parse.urlsplit(base).scheme}://{urllib.parse.urlsplit(base).netloc}/") or "logo" in classes(a).lower() or "brand" in classes(a).lower():
                brand = a
                break
        if brand is not None:
            img = brand.find("img")
            if img is not None:
                logo = img_src(img, base)
            if not name:
                name = text_of(brand) or (img.get("alt") if img is not None else "")
    if not name:
        t = text_of(soup.title) if soup.title else host
        name = re.split(r"\s+[|\-–—·:]\s+", t)[0] or host
    nav = []
    seen = set()
    navel = (header.find("nav") if header is not None else None) or header
    if navel is not None:
        for a in navel.find_all("a", href=True):
            t = text_of(a)
            href = urllib.parse.urljoin(base, a["href"])
            if not t or len(t) > 30 or href in seen or href.startswith(("mailto:", "tel:")):
                continue
            seen.add(href)
            nav.append((t, href))
    email = phone = None
    for a in soup.find_all("a", href=True):
        h = a["href"]
        if h.startswith("mailto:") and not email:
            email = h[7:].split("?")[0]
        if h.startswith("tel:") and not phone:
            phone = text_of(a) or h[4:]
    tagline = ""
    address = ""
    if footer is not None:
        for p in footer.find_all(["p", "address"]):
            t = text_of(p)
            if p.name == "address" or re.search(r"\b(street|road|ave|avenue|box|block|plot|city|ghana|suite)\b", t, re.I):
                address = address or t
            elif 20 < len(t) < 220 and "©" not in t and not tagline:
                tagline = t
    return {"name": name[:60], "logo": logo, "nav": nav[:7], "email": email, "phone": phone, "tagline": tagline, "address": address}


# =========================================================================== reference template
class Reference:
    def __init__(self, url, out, work):
        self.url = url
        self.out = out
        self.refdir = os.path.join(out, "assets", "ref")
        os.makedirs(self.refdir, exist_ok=True)
        self.saved = {}
        self.css_texts = []
        b, ct, final = rd.fetch(url)
        if b is None:
            sys.exit("The design site could not be loaded.")
        self.base = final or url
        self.html = rd.decode(b, ct)
        self.soup = BeautifulSoup(self.html, "html.parser")
        self.fonts_link = self._webfont_link()
        self._prepare()

    def _webfont_link(self):
        """Webflow and others load Google fonts from a script; that script is dropped, so its families become a stylesheet link."""
        m = re.search(r"WebFont\.load\(\s*\{\s*google\s*:\s*\{\s*families\s*:\s*\[([^\]]+)\]", self.html)
        if not m:
            return None
        fams = re.findall(r"[\"']([^\"']+)[\"']", m.group(1))
        if not fams:
            return None
        q = "|".join(urllib.parse.quote(f.replace(" ", "+"), safe="+:,") for f in fams)
        return "https://fonts.googleapis.com/css?family=" + q + "&display=swap"

    def save(self, url, kind=""):
        """Downloads one reference file into assets/ref/ once; returns its name there, or None."""
        url = urllib.parse.urljoin(self.base, url)
        if url in self.saved:
            return self.saved[url]
        if not url.startswith("http"):
            return None
        b, ct, _ = rd.fetch(url, tries=2)
        if b is None:
            self.saved[url] = None
            return None
        path = urllib.parse.urlsplit(url).path
        ext = os.path.splitext(path)[1].lower()[:6] or {"text/css": ".css"}.get((ct or "").split(";")[0], ".bin")
        name = rd.h6(url) + "-" + re.sub(r"[^A-Za-z0-9._-]", "-", os.path.basename(path))[-40:].strip("-")
        if not name.endswith(ext):
            name += ext
        if ext == ".css" or "css" in (ct or ""):
            css = rd.decode(b, ct)
            self.css_texts.append(css)
            css = self._rewrite_css(css, url)
            with open(os.path.join(self.refdir, name), "w", encoding="utf-8") as fh:
                fh.write(css)
        else:
            with open(os.path.join(self.refdir, name), "wb") as fh:
                fh.write(b)
        self.saved[url] = name
        return name

    def _rewrite_css(self, css, css_url):
        def rep(m):
            u = m.group(2).strip()
            if u.startswith(("data:", "#")):
                return m.group(0)
            n = self.save(urllib.parse.urljoin(css_url, u))
            return f'url("{n}")' if n else m.group(0)
        css = re.sub(r"@import\s+(?:url\()?['\"]([^'\"]+)['\"]\)?\s*;", lambda m: f'@import url("{self.save(urllib.parse.urljoin(css_url, m.group(1))) or m.group(1)}");', css)
        return URL_IN_CSS.sub(rep, css)

    def _prepare(self):
        s = self.soup
        for el in s.find_all(DROP_TAGS):
            el.decompose()
        for c in s.find_all(string=lambda t: isinstance(t, Comment)):
            c.extract()
        # Webflow-style entrance animations start hidden and wait for a script that is gone.
        for el in s.find_all(style=True):
            st = el["style"]
            st2 = re.sub(r"(?:^|;)\s*(opacity\s*:\s*0(?:\.0\d*)?|transform\s*:[^;]*|filter\s*:\s*blur[^;]*|visibility\s*:\s*hidden)\s*(?=;|$)", "", st, flags=re.I).strip(" ;")
            if st2 != st:
                if st2:
                    el["style"] = st2
                else:
                    del el["style"]
        for el in s.find_all(True):
            for attr in ("data-w-id", "data-wf-page", "data-wf-site", "data-wf-domain"):
                if el.has_attr(attr):
                    del el[attr]
        for el in s.select(".w-form-done, .w-form-fail, .w-webflow-badge, #__framer-badge-container"):
            el.decompose()
        # Loading screens and page-transition curtains wait for a script to lift them.
        curtain = re.compile(r"(^|[-_\s])(pre-?loader|loader|loading|splash|page-?transition|curtain)([-_\s0-9]|$)", re.I)
        for el in list(s.find_all(True)):
            if el.parent is None:
                continue
            label = " ".join([classes(el), el.get("id") or "", el.get("data-framer-name") or ""])
            if curtain.search(label) and len(WORD.findall(text_of(el))) < 15:
                el.decompose()
        for form in s.find_all("form"):
            form["action"] = "#"
            form["onsubmit"] = "return false"
        # The template's stylesheets, saved locally.
        for link in s.find_all("link", href=True):
            rel = " ".join(link.get("rel") or []).lower()
            if "stylesheet" in rel:
                n = self.save(link["href"], "css")
                if n:
                    link["href"] = "{ROOT}assets/ref/" + n
                    for a in ("integrity", "crossorigin"):
                        if link.has_attr(a):
                            del link[a]
            elif "icon" in rel or "preload" in rel or "preconnect" in rel or "dns-prefetch" in rel or "canonical" in rel or "alternate" in rel:
                link.decompose()
        if self.fonts_link and s.head:
            s.head.append(BeautifulSoup(f'<link rel="stylesheet" href="{self.fonts_link}">', "html.parser"))
        for st in s.find_all("style"):
            if st.string:
                st.string = self._rewrite_css(st.string, self.base)
        for meta in s.find_all("meta"):
            if (meta.get("property") or meta.get("name") or "").lower() in ("og:title", "og:description", "og:image", "twitter:title", "twitter:description", "twitter:image", "description", "generator"):
                meta.decompose()
        for st in s.find_all("style"):
            if st.string:
                # Page-level "hide until the animation script reveals it" rules; the script is gone.
                st.string = re.sub(r"(visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0\d*)?(?![\d.]))\s*(!important)?\s*;?", "", st.string, flags=re.I)
            self.css_texts.append(st.string or "")
        # Classes whose stylesheet paints a picture behind them: hero and banner backgrounds.
        self.bg_classes = set()
        for css in self.css_texts:
            for m in re.finditer(r"([^{}]+)\{[^}]*background(?:-image)?\s*:[^;}]*url\(", css):
                for cls in re.findall(r"\.([A-Za-z0-9_-]+)", m.group(1).split(",")[-1]):
                    self.bg_classes.add(cls)
        self.header = find_header(s.body)
        self.footer = find_footer(s.body)
        self.sections = split_sections(s.body, (self.header, self.footer))
        self.profiles = [self.profile(el) for el in self.sections]
        log(f"design: {len(self.sections)} sections, header {'found' if self.header else 'not found'}, footer {'found' if self.footer else 'not found'}")

    def profile(self, el):
        found = find_items(el)
        imgs = len([i for i in el.find_all("img") if not (i.get("src") or "").lower().endswith(".svg")]) + sum(1 for d in el.find_all(True) if bg_url(d))
        return {
            "h1": el.find("h1") is not None,
            "items": len(found[1]) if found else 0,
            "item_imgs": bool(found and any(k.find("img") for k in found[1])),
            "imgs": imgs,
            "paras": len(el.find_all("p")),
            "form": el.find("form") is not None,
            "words": len(WORD.findall(text_of(el))),
        }

    def save_images(self, root_el):
        """Pictures the template keeps (icons, patterns, decorations) are saved too."""
        for img in root_el.find_all("img"):
            src = img.get("src")
            if not src or src.startswith(("{ROOT}", "data:")):
                continue
            n = self.save(src)
            if n:
                img["src"] = "{ROOT}assets/ref/" + n
            for a in ("srcset", "sizes", "loading"):
                if img.has_attr(a):
                    del img[a]
        for d in root_el.find_all(style=True):
            u = bg_url(d)
            if u and not u.startswith("{ROOT}"):
                n = self.save(u)
                if n:
                    d["style"] = d["style"].replace(u, "{ROOT}assets/ref/" + n)


# =========================================================================== matching
def fit(c, p, used, pos, n_ref, index):
    s = 0.0
    if index == 0:
        s += 8 if p["h1"] else -4
    elif p["h1"]:
        s -= 6
    ci = len(c["items"])
    if ci and p["items"]:
        s += 4 - min(3, abs(ci - p["items"]) / 2)
        if any(i["img"] for i in c["items"]) == p["item_imgs"]:
            s += 1.5
    elif ci and not p["items"]:
        s -= 3
    elif p["items"] and not ci:
        s -= 2.5
    if p["form"]:
        s += 3 if re.search(r"contact|get in touch|enquir|message", (c["title"] + " " + c["eyebrow"]), re.I) else -5
    if len(c["paras"]) >= 2 and p["paras"] == 0:
        s -= 3  # long copy in a section built for a line or two
    if c["imgs"] and p["imgs"]:
        s += 1
    if not c["imgs"] and p["imgs"] > 2 and not p["items"]:
        s -= 1
    if p["words"] < 6:
        s -= 4  # a marquee or a decoration: nothing to say
    s -= 2.5 * used.get(pos, 0)
    s -= abs(pos / max(1, n_ref - 1) - index / max(1, n_ref - 1)) * 1.5
    return s


# =========================================================================== filling
class Filler:
    def __init__(self, site):
        self.site = site

    def img(self, url):
        return self.site.image(url)

    def fill_block(self, ref_el, c, page_url):
        el = copy.copy(ref_el)
        filled = set()
        pool = self.site.pool_iter()
        # ---- items first, so the rest of the section knows which nodes are theirs
        found = find_items(el)
        item_ids = set()
        if found:
            cont, group = found
            want = len(c["items"])
            if want == 0:
                for g in group:
                    g.decompose()
                group = []
            else:
                while len(group) < want and len(group) < 16:
                    clone = copy.copy(group[len(group) % max(1, len(group))])
                    group[-1].insert_after(clone)
                    group.append(clone)
                for extra in group[want:]:
                    extra.decompose()
                group = group[:want]
            for g, it in zip(group, c["items"]):
                self.fill_item(g, it, filled, pool, page_url)
                item_ids.add(id(g))
                for d in g.find_all(True):
                    item_ids.add(id(d))
        # ---- title, eyebrow, paragraphs
        title_el = heading_of(el, item_ids)
        if title_el is not None:
            set_text(title_el, c["title"] or c["eyebrow"] or (c["paras"][0][:80] if c["paras"] else ""), filled)
            if c["eyebrow"]:
                for prev in title_el.find_all_previous(True):
                    if prev is el or el not in prev.parents:
                        break
                    if prev.find(True) is None and 1 < len(text_of(prev)) < 70 and prev.name not in HEADINGS and id(prev) not in item_ids:
                        set_text(prev, c["eyebrow"], filled)
                        break
        paras = [p for p in el.find_all("p") if id(p) not in item_ids and id(p) not in filled and (title_el is None or title_el not in p.parents)]
        if not paras:
            paras = [d for d in text_leaves(el) if id(d) not in item_ids and id(d) not in filled and d is not title_el and len(text_of(d)) > 40 and d.find_parent("form") is None]
        texts = list(c["paras"]) if (c["title"] or not title_el) else list(c["paras"][1:])
        if paras:
            for p, t in zip(paras, texts):
                set_text(p, t, filled)
            if len(texts) > len(paras):
                last = paras[-1]
                for t in texts[len(paras):]:
                    np_ = copy.copy(last)
                    set_text(np_, t, filled)
                    last.insert_after(np_)
                    last = np_
            for p in paras[len(texts):]:
                p.decompose()
        elif texts and title_el is not None:
            last = title_el
            for t in texts:
                np_ = self.site.soup_new("p")
                np_.string = t
                filled.add(id(np_))
                last.insert_after(np_)
                last = np_
        # ---- pictures outside the items
        imgs = list(c["imgs"])
        # A background painted by the stylesheet (the hero's photograph) takes the content's first picture.
        cands = []
        for n, d in enumerate([el] + el.find_all(True)):
            if id(d) in item_ids or bg_url(d) or not any(cls in self.site.ref.bg_classes for cls in (d.get("class") or [])):
                continue
            rank = 2 if re.search(r"background|(^|[-_\s])bg([-_\s]|$)|cover|banner|hero", classes(d), re.I) else 0
            rank += 1 if not text_of(d) else 0  # a layer behind the words, not a box holding them
            if re.search(r"icon|logo|arrow|avatar|shape|pattern", classes(d), re.I):
                rank = -1
            if rank >= 2:
                cands.append((-rank, n, d))
        for _, _, d in sorted(cands, key=lambda x: (x[0], x[1])):
            if not imgs:
                break
            if True:
                src = imgs.pop(0)[0]
                d["style"] = (d.get("style", "").rstrip("; ") + ("; " if d.get("style") else "") + f"background-image:url('{self.img(src)}');background-size:cover;background-position:center").strip("; ")
        for img in el.find_all("img"):
            if id(img) in item_ids or (img.get("src") or "").lower().endswith(".svg"):
                continue
            if re.search(r"logo", classes(img) + " " + (img.get("alt") or ""), re.I):
                if self.site.chrome and self.site.chrome.get("logo"):
                    img["src"] = self.img(self.site.chrome["logo"])
                    img["alt"] = self.site.chrome["name"]
                else:
                    img.decompose()
                continue
            src, alt = imgs.pop(0) if imgs else (None, "")
            if src:
                img["src"] = self.img(src)
                img["alt"] = alt or c["title"]
                for a in ("srcset", "sizes"):
                    if img.has_attr(a):
                        del img[a]
        for d in [el] + el.find_all(True):
            if id(d) in item_ids:
                continue
            u = bg_url(d)
            if u:
                src = imgs.pop(0)[0] if imgs else None
                if src:
                    d["style"] = d["style"].replace(u, self.img(src))
        # ---- buttons
        buttons = list(c["buttons"])
        for a in el.find_all("a"):
            if id(a) in item_ids:
                continue
            if not text_of(a) and not a.find("img"):
                continue
            leaf = self.text_leaf(a)
            if buttons:
                t, href = buttons.pop(0)
                if leaf is not None:
                    set_text(leaf, t, filled)
                a["href"] = self.site.link(href, page_url)
            elif a.find("img") is None:
                a.decompose()
        # The content section's anchor, so "#about" menus still land.
        if c.get("id"):
            el["id"] = c["id"]
        self.clean(el, filled)
        self.site.ref.save_images(el)
        return el

    def text_leaf(self, a):
        """Where a button's words live: the element whose text it is, not the icon beside it."""
        leaves = [d for d in a.find_all(True) if d.find(True) is None and text_of(d)]
        if not leaves:
            return a if text_of(a) else None
        # Some buttons repeat their label for a hover roll; the first copy is the label.
        return leaves[0]

    def fill_item(self, g, it, filled, pool, page_url):
        t_el, p_els = item_parts(g)
        if t_el is not None:
            set_text(t_el, it["title"] or it["text"][:60], filled)
        if p_els:
            set_text(p_els[0], it["text"] if it["title"] else "", filled)
            for p in p_els[1:]:
                p.decompose()
        imgs = [i for i in g.find_all("img") if not (i.get("src") or "").lower().endswith(".svg")]
        for i, img in enumerate(imgs):
            src = it["img"] if i == 0 and it["img"] else None
            if src:
                img["src"] = self.img(src)
                img["alt"] = it.get("alt") or it["title"]
                for a in ("srcset", "sizes"):
                    if img.has_attr(a):
                        del img[a]
        for d in [g] + g.find_all(True):
            u = bg_url(d)
            if u:
                src = it["img"]
                if src:
                    d["style"] = d["style"].replace(u, self.img(src))
        links = [g] if g.name == "a" else g.find_all("a")
        for a in links:
            if it["href"]:
                a["href"] = self.site.link(it["href"], page_url)
            elif a.has_attr("href"):
                a["href"] = "#"

    def clean(self, el, filled):
        """Template words nobody filled are removed: none of the reference's copy may survive."""
        for t in list(el.find_all(string=True)):
            if isinstance(t, Comment):
                t.extract()
                continue
            if not WORD.search(str(t)) and not re.search(r"\d", str(t)):
                continue
            node, keep = t.parent, False
            while node is not None and node is not el.parent:
                if id(node) in filled:
                    keep = True
                    break
                if node.name in ("form", "option", "select", "button", "label", "style", "textarea"):
                    keep = True  # form controls keep their generic labels
                    break
                node = node.parent
            if not keep:
                t.extract()
        for inp in el.find_all(["input", "textarea"]):
            if inp.get("placeholder") and re.search(r"heritage|lorem|example", inp["placeholder"], re.I):
                inp["placeholder"] = ""


# =========================================================================== the site
class Site:
    def __init__(self, ref, out, work, content_url):
        self.ref = ref
        self.out = out
        self.work = work
        self.host = rd.host_of(content_url)
        self.imgdir = os.path.join(out, "assets", "img")
        os.makedirs(self.imgdir, exist_ok=True)
        self.images = {}  # url -> file name, filled after download
        self.wanted = []
        self.pool = []
        self.page_files = {}
        self.root = ""
        self.chrome = None
        self._pool_i = 0

    def soup_new(self, tag):
        return self.ref.soup.new_tag(tag)

    def pool_iter(self):
        def gen():
            if not self.pool:
                return
            while True:
                self._pool_i += 1
                yield self.pool[self._pool_i % len(self.pool)]
        return gen()

    def image(self, url):
        if url not in self.images:
            self.images[url] = None
            self.wanted.append(url)
        return "{IMG:" + url + "}"

    def link(self, href, page_url):
        if not href:
            return "#"
        if href.startswith(("mailto:", "tel:", "#", "javascript:")):
            return href
        u, frag = urllib.parse.urldefrag(href)
        n = rd.norm(u)
        if n in self.page_files:
            here = self.page_files.get(rd.norm(page_url), "index.html")
            if n == rd.norm(page_url) and frag:
                return "#" + frag
            rel = os.path.relpath(self.page_files[n], os.path.dirname(here) or ".").replace("\\", "/")
            return rel + ("#" + frag if frag else "")
        return href

    def download_images(self, workers):
        log(f"images: {len(self.wanted)} to download")

        def one(url):
            name = rd.h6(url)
            for ext in (".jpg", ".png", ".webp", ".gif"):
                if os.path.exists(os.path.join(self.imgdir, name + ext)):
                    return url, name + ext
            b, ct, _ = rd.fetch(url, tries=2)
            if b is None:
                return url, None
            try:
                from io import BytesIO
                im = Image.open(BytesIO(b))
                im.load()
                if im.width > 1800:
                    im = im.resize((1800, round(im.height * 1800 / im.width)), Image.LANCZOS)
                if im.mode in ("RGBA", "LA", "P"):
                    im = im.convert("RGBA")
                    path = os.path.join(self.imgdir, name + ".png")
                    im.save(path, optimize=True)
                    return url, name + ".png"
                im = im.convert("RGB")
                path = os.path.join(self.imgdir, name + ".jpg")
                im.save(path, quality=82, optimize=True, progressive=True)
                return url, name + ".jpg"
            except Exception:
                ext = os.path.splitext(urllib.parse.urlsplit(url).path)[1].lower()
                if ext == ".svg":
                    with open(os.path.join(self.imgdir, name + ".svg"), "wb") as fh:
                        fh.write(b)
                    return url, name + ".svg"
                return url, None

        with ThreadPoolExecutor(workers) as ex:
            for i, (u, n) in enumerate(ex.map(one, self.wanted)):
                self.images[u] = n
                if (i + 1) % 100 == 0:
                    log(f"  {i + 1}/{len(self.wanted)}")

    # ------------------------------------------------------------------ chrome
    def fill_header(self, el, chrome, page_url):
        el = copy.copy(el)
        filled = set()
        # logo: the content site's own, or its name in the template's place
        logo_link = None
        for a in el.find_all("a", href=True):
            if a.find("img") or re.search(r"logo|brand", classes(a), re.I):
                logo_link = a
                break
        if logo_link is None:
            # a logo that is a bare picture, not a link
            for img in el.find_all("img"):
                if re.search(r"logo|brand", classes(img) + " " + (img.get("alt") or ""), re.I):
                    logo_link = img.wrap(self.soup_new("a"))
                    logo_link["href"] = "#"
                    logo_link["style"] = "display:inline-flex;align-items:center;color:inherit;text-decoration:none"
                    break
        if logo_link is not None:
            logo_link["href"] = "{ROOT}index.html"
            img = logo_link.find("img")
            if chrome["logo"] and img is not None:
                img["src"] = self.image(chrome["logo"])
                img["alt"] = chrome["name"]
                for a in ("srcset", "sizes"):
                    if img.has_attr(a):
                        del img[a]
                filled.add(id(logo_link))
            else:
                logo_link.clear()
                span = self.soup_new("span")
                span.string = chrome["name"]
                span["style"] = "font-weight:700;font-size:22px;letter-spacing:-0.02em;white-space:nowrap;color:inherit"
                logo_link.append(span)
                filled.add(id(span))
        # menu
        for dd in el.find_all(True, class_=re.compile(r"dropdown|mega-menu|megamenu|sub-?menu", re.I)):
            if dd.parent is not None:
                dd.decompose()
        menu = [a for a in el.find_all("a", href=True) if a is not logo_link and not a["href"].startswith(("mailto:", "tel:")) and text_of(a) and len(text_of(a)) < 30]
        nav = chrome["nav"] or [("Home", f"https://{self.host}/")]
        if menu:
            # The template's menu entries are look-alike siblings (often <li>s
            # around the links): keep the first unit, clone it to fit.
            first = menu[0]
            unit = first
            while unit.parent is not None and unit.parent is not el:
                sibs = [s for s in unit.parent.find_all(recursive=False) if item_signature(s) == item_signature(unit)]
                if len(sibs) >= 2:
                    break
                unit = unit.parent
            if unit.parent is None or unit.parent is el:
                unit = first
            for s in [s for s in unit.parent.find_all(recursive=False) if s is not unit and s.name == unit.name]:
                s.decompose()
            for a in menu[1:]:
                if a.parent is not None and unit not in a.parents and a is not unit and not a.find_parent(True, class_=re.compile(r"button|btn|cta", re.I)):
                    a.decompose()
            for extra in unit.find_all(True, class_=re.compile(r"icon|plus|arrow|caret", re.I)):
                extra.decompose()
            last = unit
            for i, (t, href) in enumerate(nav):
                u = unit if i == 0 else copy.copy(unit)
                a = u if u.name == "a" else u.find("a")
                if a is None:
                    continue
                leaf = self.text_leaf(a)
                if leaf is not None:
                    set_text(leaf, t, filled)
                a["href"] = self.link(href, page_url)
                for attr in ("aria-current", "target"):
                    if a.has_attr(attr):
                        del a[attr]
                a["class"] = [c for c in (a.get("class") or []) if c != "w--current"]
                filled.add(id(a))
                if i:
                    last.insert_after(u)
                    last = u
        self.fill_contacts(el, chrome, filled)
        Filler(self).clean(el, filled)
        self.ref.save_images(el)
        return el

    def text_leaf(self, a):
        return Filler(self).text_leaf(a)

    def fill_contacts(self, el, chrome, filled):
        for a in el.find_all("a", href=True):
            if a["href"].startswith("mailto:"):
                if chrome["email"]:
                    a["href"] = "mailto:" + chrome["email"]
                    leaf = self.text_leaf(a)
                    if leaf is not None:
                        set_text(leaf, chrome["email"], filled)
                    filled.add(id(a))
                else:
                    a.decompose()
            elif a["href"].startswith("tel:"):
                if chrome["phone"]:
                    a["href"] = "tel:" + re.sub(r"[^\d+]", "", chrome["phone"])
                    leaf = self.text_leaf(a)
                    if leaf is not None:
                        set_text(leaf, chrome["phone"], filled)
                    filled.add(id(a))
                else:
                    a.decompose()
        for t in list(el.find_all(string=True)):
            s = str(t)
            if "@" in s and re.search(r"[\w.-]+@[\w-]+\.\w+", s) and chrome["email"]:
                t.replace_with(re.sub(r"[\w.-]+@[\w-]+\.[\w.]+", chrome["email"], s))
                filled.add(id(t.parent)) if t.parent is not None else None

    def fill_footer(self, el, chrome, page_url):
        el = copy.copy(el)
        filled = set()
        heads = el.find_all(HEADINGS)
        big = heads[0] if heads else None
        if big is not None:
            set_text(big, chrome["tagline"] or chrome["name"], filled)
            for h in heads[1:]:
                if len(text_of(h)) < 30:
                    filled.add(id(h))  # column titles ("Pages", "Contact") are generic
        links = [a for a in el.find_all("a", href=True) if not a["href"].startswith(("mailto:", "tel:")) and text_of(a)]
        nav = list(chrome["nav"])
        for a in links:
            if nav:
                t, href = nav.pop(0)
                leaf = self.text_leaf(a)
                if leaf is not None:
                    set_text(leaf, t, filled)
                a["href"] = self.link(href, page_url)
                filled.add(id(a))
            elif not a.find("img"):
                a.decompose()
        self.fill_contacts(el, chrome, filled)
        for t in list(el.find_all(string=True)):
            if "©" in str(t) or re.search(r"copyright", str(t), re.I):
                t.replace_with(f"© {time.strftime('%Y')} {chrome['name']}")
                if t.parent is not None:
                    filled.add(id(t.parent))
        if chrome["address"]:
            for t in list(el.find_all(string=True)):
                if re.search(r"\b(based in|street|road|suite|avenue|ave|california|new york|london)\b", str(t), re.I):
                    t.replace_with(chrome["address"])
                    if t.parent is not None:
                        filled.add(id(t.parent))
                    break
        # the footer's own logo
        for img in el.find_all("img"):
            a = img.find_parent("a") or img
            if re.search(r"logo|brand", classes(a) + " " + classes(img) + " " + (img.get("alt") or ""), re.I):
                if chrome["logo"]:
                    img["src"] = self.image(chrome["logo"])
                else:
                    span = self.soup_new("span")
                    span.string = chrome["name"]
                    span["style"] = "font-weight:700;font-size:24px;color:inherit"
                    img.replace_with(span)
                    filled.add(id(span))
                filled.add(id(a))
        Filler(self).clean(el, filled)
        self.ref.save_images(el)
        return el

    # ------------------------------------------------------------------ pages
    def file_for(self, url):
        p = urllib.parse.urlsplit(url).path
        if p in ("", "/"):
            return "index.html"
        p = p.strip("/")
        if re.search(r"\.html?$", p, re.I):
            return re.sub(r"\.htm$", ".html", p, flags=re.I)
        p = re.sub(r"\.(php|aspx?)$", "", p, flags=re.I)
        return p + "/index.html"

    def build(self, pages, workers):
        chrome = None
        content = {}
        for url, html in pages.items():
            soup = BeautifulSoup(html, "html.parser")
            if soup.body is None:
                continue
            if chrome is None or rd.norm(url) == rd.norm(f"https://{self.host}/") or rd.norm(url).rstrip("/").endswith(self.host):
                chrome = read_chrome(soup, url, self.host)
            header, footer = find_header(soup.body), find_footer(soup.body)
            for el in (header, footer):
                if el is not None:
                    el.decompose()
            for el in list(soup.body.find_all(True)):
                if el.parent is not None and is_hidden(el) and not el.find("h1"):
                    el.decompose()
            blocks = [read_block(s, url) for s in split_sections(soup.body)]
            blocks = [b for b in blocks if b["title"] or b["paras"] or b["items"]]
            if not blocks:
                continue
            title = text_of(soup.title) if soup.title else chrome["name"]
            desc = soup.find("meta", attrs={"name": re.compile("^description$", re.I)})
            content[url] = {"title": title, "desc": desc.get("content") if desc else "", "blocks": blocks}
            self.page_files[rd.norm(url)] = self.file_for(url)
            for b in blocks:
                for src, _ in b["imgs"]:
                    if src not in self.pool:
                        self.pool.append(src)
                for it in b["items"]:
                    if it["img"] and it["img"] not in self.pool:
                        self.pool.append(it["img"])
        if not content:
            sys.exit("No page of the content site had readable sections.")
        self.chrome = chrome
        # one file per page; two urls on one file keep the first
        seen = {}
        for u in list(self.page_files):
            f = self.page_files[u]
            if f in seen:
                del self.page_files[u]
            seen[f] = u
        log(f"content: {len(content)} pages, {len(self.pool)} pictures, menu {len(chrome['nav'])} entries")

        filler = Filler(self)
        written = {}
        for url, page in content.items():
            f = self.page_files.get(rd.norm(url))
            if not f or f in written:
                continue
            doc = copy.copy(self.ref.soup)
            body = doc.body
            # the reference's header/sections/footer are found again on the copy by position
            ref_secs = self.ref.sections
            used = {}
            new_blocks = []
            if not ref_secs:
                sys.exit("The design site's page has no sections this tool can recognise.")
            chosen = []
            for i, c in enumerate(page["blocks"]):
                scores = [fit(c, p, used, j, len(ref_secs), min(i, len(ref_secs) - 1)) for j, p in enumerate(self.ref.profiles)]
                order = sorted(range(len(scores)), key=lambda k: -scores[k])
                want_words = min(4, len(WORD.findall(" ".join([c["title"]] + c["paras"] + [it["title"] for it in c["items"]]))))
                block, j = None, order[0]
                # The best fit that actually shows the content; a section that would come out
                # empty (its slots did not match) gives way to the next best.
                for k in order[:5]:
                    attempt = filler.fill_block(ref_secs[k], c, url)
                    if len(WORD.findall(text_of(attempt))) >= want_words:
                        block, j = attempt, k
                        break
                    block = block or attempt
                used[j] = used.get(j, 0) + 1
                new_blocks.append(block)
                chosen.append(j)
            # Assemble inside the template's own wrappers: the hero where the
            # hero was, every other section where the template's sections sit
            # (its main wrapper often carries the background and the layer that
            # the footer slides out from under).
            twins = [self.find_by_path(doc, self.path_in(s)) for s in ref_secs]
            parents = Counter(id(t.parent) for t in twins if t is not None)
            main_parent = parents.most_common(1)[0][0] if parents else None
            main_anchor = next((t for t in twins if t is not None and id(t.parent) == main_parent), None)
            for t in twins:
                if t is not None:
                    t["data-dwc-old"] = "1"
            for b, j in zip(new_blocks, chosen):
                twin = twins[j]
                if b is new_blocks[0] and twin is not None and id(twin.parent) != main_parent:
                    twin.insert_before(b)
                elif main_anchor is not None:
                    main_anchor.insert_before(b)
                else:
                    body.append(b)
            for old in doc.find_all(attrs={"data-dwc-old": "1"}):
                old.decompose()
            kept = list(new_blocks)
            if self.ref.header is not None:
                hnode = self.find_by_path(doc, self.path_in(self.ref.header))
                if hnode is not None:
                    new = self.fill_header(self.ref.header, chrome, url)
                    hnode.replace_with(new)
                    kept.append(new)
            if self.ref.footer is not None:
                fnode = self.find_by_path(doc, self.path_in(self.ref.footer))
                if fnode is not None:
                    new = self.fill_footer(self.ref.footer, chrome, url)
                    fnode.replace_with(new)
                    kept.append(new)
                    # Nothing after the footer is the page: template-shop popups, chat widgets.
                    top = new
                    while top.parent is not None and top.parent is not body:
                        top = top.parent
                    for sib in list(top.find_next_siblings()):
                        if sib.name not in ("style", "link"):
                            sib.decompose()
            # Whatever else the template carries (side panels, mobile menus,
            # template-shop badges) loses its words; nothing of its copy survives.
            keep_ids = {id(k) for k in kept}
            for t in list(body.find_all(string=True)):
                if not WORD.search(str(t)):
                    continue
                if t.find_parent("style") is not None or any(id(p) in keep_ids for p in t.parents):
                    continue
                t.extract()
            for el in list(body.find_all(True)):
                if el.parent is not None and is_hidden(el) and not any(id(p) in keep_ids for p in el.parents) and id(el) not in keep_ids and not text_of(el):
                    el.decompose()
            if doc.title:
                doc.title.string = page["title"]
            elif doc.head:
                t = doc.new_tag("title")
                t.string = page["title"]
                doc.head.append(t)
            if page["desc"] and doc.head:
                m = doc.new_tag("meta")
                m["name"] = "description"
                m["content"] = page["desc"]
                doc.head.append(m)
            if doc.html is not None:
                for a in ("data-wf-page", "data-wf-site", "data-wf-domain"):
                    if doc.html.has_attr(a):
                        del doc.html[a]
            written[f] = str(doc)
        self.ref.save_images(self.ref.soup)
        self.download_images(workers)
        n = 0
        for f, html in written.items():
            depth = f.count("/")
            root = "../" * depth
            html = html.replace("{ROOT}", root)
            html = re.sub(r"\{IMG:([^}]+)\}", lambda m: (root + "assets/img/" + self.images[m.group(1)]) if self.images.get(m.group(1)) else "", html)
            path = os.path.join(self.out, f)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(html)
            n += 1
        return n

    @staticmethod
    def path_in(el):
        """The element's position from <html> as child indexes, to find its twin in a copy."""
        path = []
        node = el
        while node.parent is not None:
            siblings = [c for c in node.parent.contents if isinstance(c, Tag)]
            path.append(siblings.index(node))
            node = node.parent
        return list(reversed(path))

    @staticmethod
    def find_by_path(doc, path):
        node = doc
        for i in path:
            kids = [c for c in node.contents if isinstance(c, Tag)]
            if i >= len(kids):
                return None
            node = kids[i]
        return node


def main():
    ap = argparse.ArgumentParser(description="Rebuild every page of a website inside another website's layout.")
    ap.add_argument("--design", required=True)
    ap.add_argument("--content", required=True)
    ap.add_argument("--out")
    ap.add_argument("--zip")
    ap.add_argument("--max-pages", type=int, default=60)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument("--no-serve", action="store_true")
    ap.add_argument("--no-zip", action="store_true")
    a = ap.parse_args()
    a.design, a.content = rd.fix_url(a.design), rd.fix_url(a.content)
    dom = rd.host_of(a.content)
    out = os.path.abspath(a.out or os.path.join(os.getcwd(), "clones", dom, "site"))
    zpath = os.path.abspath(a.zip or os.path.join(os.getcwd(), "clones", dom, f"{dom}-clone.zip"))
    work = os.path.join(os.getcwd(), "clones", ".cache", dom)
    os.makedirs(work, exist_ok=True)
    if os.path.isdir(out):
        import shutil
        shutil.rmtree(out)
    os.makedirs(out)
    t0 = time.time()
    log(f"== design: {a.design}")
    ref = Reference(a.design, out, work)
    log(f"== content: {a.content}")
    pages, _alias = rd.crawl(a.content, work, a.max_pages, a.workers, a.refresh)
    if not pages:
        sys.exit("No pages could be loaded from the content site.")
    n = Site(ref, out, work, a.content).build(pages, a.workers)
    if not a.no_zip:
        rd.zip_dir(out, zpath, f"{dom}-clone")
    log(f"finished {n} pages in {time.time() - t0:.0f}s")
    print("\nWebsite folder:", out)
    if not a.no_zip:
        print("Zip file:      ", zpath)


if __name__ == "__main__":
    main()
