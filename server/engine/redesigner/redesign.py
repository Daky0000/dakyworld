#!/usr/bin/env python3
"""Redesign a whole website in the style of another one.

    python redesign.py --design https://stille.framer.website --content https://www.example.com

You give it two sites:

  --design   the site whose LOOK you want (colours, fonts, corner radius, light/dark).
  --content  the site whose CONTENT you want redesigned (every page, text, images,
             videos, documents, links).

It then:

  1. crawls every page of the content site (same domain, robots.txt respected),
  2. reads the design site's stylesheet and inline styles to find its palette,
     display and body fonts and corner radius,
  3. extracts each content page into headings, paragraphs, image cards with captions,
     galleries, videos, documents and link lists, and drops the repeated
     header/menu/footer boilerplate,
  4. downloads and resizes the images, and fetches open-licensed copies of the
     design site's fonts (Google Fonts, Fontshare, Fontsource),
  5. writes one redesigned page per original page into a folder, with a menu that
     covers the site, a lightbox for galleries and videos, and links rewritten,
  6. zips the folder, and
  7. starts a local web server and opens the result in your browser.

Videos and documents are not copied: the new pages play and link them from where
they already live. Run without arguments to be asked for the two addresses.

Options:
  --logo FILE      your logo (PNG/SVG/JPG file or URL) to use instead of the one found on the site
  --out DIR        output folder (default: redesigns/<content-domain>/site)
  --zip FILE       zip file (default: redesigns/<content-domain>/<content-domain>-redesign.zip)
  --max-pages N    stop crawling after N pages (default: 500)
  --workers N      parallel downloads (default: 8)
  --port N         first port to try for the local server (default: 8000)
  --refresh        fetch pages again instead of using the cache
  --no-serve       do not start the local server
  --no-zip         do not write the zip file

Requires Python 3.9+, Pillow and beautifulsoup4:   pip install pillow beautifulsoup4
Only use it on sites whose content you have the right to republish.
"""
import argparse
import colorsys
import functools
import hashlib
import html
import http.server
import json
import math
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
import webbrowser
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor

try:
    from bs4 import BeautifulSoup, Comment, NavigableString, Tag
    from PIL import Image
except ImportError:
    sys.exit("Missing packages. Install them with:  pip install pillow beautifulsoup4")

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(HERE, "template")
UA = {"User-Agent": "Mozilla/5.0 (compatible; site-redesign script)"}

PAGE_EXT = {"", ".html", ".htm", ".php", ".asp", ".aspx", ".jsp", ".shtml", ".cfm"}
IMG_RE = re.compile(r"\.(jpe?g|png|gif|webp)$", re.I)
VID_RE = re.compile(r"\.(mp4|m4v|mov|webm|ogv)$", re.I)
DOC_RE = re.compile(r"\.(pdf|docx?|xlsx?|pptx?|zip|rtf|odt)$", re.I)
YT_RE = re.compile(r"(?:youtube(?:-nocookie)?\.com/(?:embed/|watch\?(?:.*&)?v=|shorts/)|youtu\.be/)([\w-]{11})")
VIMEO_RE = re.compile(r"vimeo\.com/(?:video/)?(\d{5,})")
HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
SKIP_TAGS = {"script", "style", "noscript", "template", "svg", "form", "select", "button", "input",
             "textarea", "map", "area", "head", "title", "meta", "link", "object", "embed", "canvas"}
INLINE_TAGS = {"a", "b", "strong", "i", "em", "u", "span", "font", "small", "big", "sup", "sub", "abbr",
               "cite", "code", "mark", "label", "s", "strike", "tt", "q", "time", "nobr", "wbr"}
CHROME_TAGS = {"header", "nav", "footer"}
SOCIAL = {"facebook.com": "Facebook", "instagram.com": "Instagram", "linkedin.com": "LinkedIn",
          "youtube.com": "YouTube", "vimeo.com": "Vimeo", "twitter.com": "X", "x.com": "X",
          "tiktok.com": "TikTok", "pinterest.com": "Pinterest", "github.com": "GitHub"}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def esc(s):
    return html.escape(s or "", quote=True)


def squash(s):
    return re.sub(r"\s+", " ", s or "").strip()


def slugify(s, n=60):
    s = re.sub(r"[^A-Za-z0-9]+", "-", s or "").strip("-").lower()
    return s[:n].strip("-") or "x"


def h6(s):
    return hashlib.sha1(s.encode("utf-8", "replace")).hexdigest()[:8]


# =========================================================================== HTTP
def quote_url(u):
    return urllib.parse.quote(u, safe=":/%?=&+()#;,@!$'*~[]")


# Run on the server (Website cloner in the OS), every address this script is
# given or finds is checked before it is fetched, and again on every redirect:
# a page or a picture must never be able to point it at the server's own
# network (loopback, private ranges, link-local, the cloud metadata address).
# DAKYX_ENGINE_ALLOW_LOOPBACK opens loopback only, for local tests.
_ALLOW_LOOPBACK = os.environ.get("DAKYX_ENGINE_ALLOW_LOOPBACK") == "1"
_MAX_BYTES = 40 * 1024 * 1024


def _public_host(host):
    import ipaddress
    import socket
    if not host:
        return False
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return True  # unresolvable: let the fetch itself fail
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            return False
        if ip.is_loopback and _ALLOW_LOOPBACK:
            continue
        if not ip.is_global or ip.is_multicast:
            return False
    return True


def _check_url(u):
    p = urllib.parse.urlsplit(u)
    if p.scheme not in ("http", "https"):
        raise urllib.error.URLError("only http and https addresses are fetched")
    if not _public_host(p.hostname):
        raise urllib.error.URLError("refused: %s is not a public address" % p.hostname)


class _CheckedRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _opener():
    import ssl
    ctx = ssl.create_default_context()
    ca = os.environ.get("DAKYX_ENGINE_CA_FILE")
    if ca and os.path.exists(ca):
        try:
            ctx.load_verify_locations(cafile=ca)
        except Exception:
            pass
    return urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx), _CheckedRedirect())


_OPENER = _opener()


def fetch(url, tries=3, timeout=45):
    """GET with retries. Returns (bytes, content-type, final URL) or (None, None, None)."""
    err = None
    try:
        _check_url(quote_url(url))
    except urllib.error.URLError as e:
        log("  not fetched", url, "-", e.reason)
        return None, None, None
    for t in range(tries):
        try:
            with _OPENER.open(urllib.request.Request(quote_url(url), headers=UA), timeout=timeout) as r:
                body = r.read(_MAX_BYTES + 1)
                if len(body) > _MAX_BYTES:
                    log("  too large, skipped", url)
                    return None, None, None
                return body, r.headers.get("Content-Type", ""), r.geturl()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404, 410):
                return None, None, None
            err = e
        except Exception as e:
            err = e
        time.sleep(1.2 * (t + 1))
    log("  could not fetch", url, "-", err)
    return None, None, None


def decode(b, ctype=""):
    """Bytes to text: UTF-8 if it is valid, else the declared charset, else Windows-1252."""
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        pass
    m = re.search(r"charset=([\w-]+)", ctype or "", re.I) or re.search(rb"charset=[\"']?([\w-]+)", b[:5000], re.I)
    enc = m.group(1) if m else None
    if isinstance(enc, bytes):
        enc = enc.decode("ascii", "ignore")
    for e in (enc, "cp1252", "latin-1"):
        if e:
            try:
                return b.decode(e)
            except (LookupError, UnicodeDecodeError):
                pass
    return b.decode("latin-1")


def host_of(u):
    h = urllib.parse.urlsplit(u).netloc.lower().split(":")[0]
    return h[4:] if h.startswith("www.") else h


def norm(u):
    """Canonical page URL: no fragment, lower-case host, index pages folded into their folder."""
    u = urllib.parse.urldefrag(u.strip())[0]
    p = urllib.parse.urlsplit(u)
    path = p.path or "/"
    path = re.sub(r"/index\.(html?|php|aspx?)$", "/", path, flags=re.I)
    return urllib.parse.urlunsplit((p.scheme.lower(), p.netloc.lower(), path, p.query, ""))


def is_page(u, host):
    p = urllib.parse.urlsplit(u)
    if p.scheme not in ("http", "https") or host_of(u) != host:
        return False
    ext = os.path.splitext(p.path)[1].lower()
    return ext in PAGE_EXT


# =========================================================================== 1. crawl
def crawl(start, work, max_pages, workers, refresh):
    """Breadth-first crawl of the content site. Returns {url: html}."""
    host = host_of(start)
    cache = os.path.join(work, "pages")
    os.makedirs(cache, exist_ok=True)
    index_path = os.path.join(work, "pages.json")
    index = json.load(open(index_path, encoding="utf-8")) if os.path.exists(index_path) and not refresh else {}

    robots = urllib.robotparser.RobotFileParser()
    rb, _, _ = fetch(f"{urllib.parse.urlsplit(start).scheme}://{urllib.parse.urlsplit(start).netloc}/robots.txt", tries=1)
    robots.parse(decode(rb).splitlines() if rb else [])

    def get(u):
        if u in index and os.path.exists(os.path.join(cache, index[u]["file"])):
            e = index[u]
            return u, e.get("final", u), open(os.path.join(cache, e["file"]), encoding="utf-8").read()
        if not robots.can_fetch(UA["User-Agent"], u):
            return u, None, None
        b, ct, final = fetch(u)
        if b is None or (ct and "html" not in ct.lower()):
            return u, None, None
        text = decode(b, ct)
        f = h6(u) + ".html"
        with open(os.path.join(cache, f), "w", encoding="utf-8") as fh:
            fh.write(text)
        index[u] = {"file": f, "final": norm(final or u)}
        return u, norm(final or u), text

    pages, alias, seen = {}, {}, set()
    level = [norm(start)]
    with ThreadPoolExecutor(workers) as ex:
        while level and len(pages) < max_pages:
            level = level[: max_pages - len(pages)]
            seen.update(level)
            nxt = []
            for u, final, text in ex.map(get, level):
                if text is None:
                    continue
                alias[u] = final
                if final in pages or host_of(final) != host:
                    continue
                pages[final] = text
                for m in re.finditer(r"""(?:href|src)\s*=\s*["']([^"'#]+)""", text, re.I):
                    v = norm(urllib.parse.urljoin(final, html.unescape(m.group(1))))
                    if v not in seen and v not in nxt and is_page(v, host):
                        nxt.append(v)
            level = nxt
            log(f"  {len(pages)} pages, {len(level)} queued")
    with open(index_path, "w", encoding="utf-8") as fh:
        json.dump(index, fh)
    return pages, alias


# =========================================================================== 2. design analysis
def parse_color(v, vars_=None, depth=0):
    """CSS colour value -> (r, g, b, a) or None. Resolves var(--x, fallback)."""
    if not v:
        return None
    v = v.strip().strip("!important").strip()
    m = re.match(r"var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$", v)
    if m and depth < 6:
        if vars_ and m.group(1) in vars_:
            c = parse_color(vars_[m.group(1)], vars_, depth + 1)
            if c:
                return c
        return parse_color(m.group(2), vars_, depth + 1) if m.group(2) else None
    m = re.match(r"#([0-9a-f]{3,8})$", v, re.I)
    if m:
        h = m.group(1)
        if len(h) in (3, 4):
            h = "".join(c * 2 for c in h)
        if len(h) not in (6, 8):
            return None
        a = int(h[6:8], 16) / 255 if len(h) == 8 else 1.0
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), a)
    m = re.match(r"rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$", v)
    if m:
        a = m.group(4)
        a = (float(a[:-1]) / 100 if a.endswith("%") else float(a)) if a else 1.0
        return (round(float(m.group(1))), round(float(m.group(2))), round(float(m.group(3))), a)
    named = {"white": (255, 255, 255, 1.0), "black": (0, 0, 0, 1.0)}
    return named.get(v.lower())


def lum(c):
    def ch(x):
        x /= 255
        return x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2])


def contrast(a, b):
    la, lb = sorted((lum(a), lum(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def chroma(c):
    h, l, s = colorsys.rgb_to_hls(*(x / 255 for x in c[:3]))
    return s * (1 - abs(2 * l - 1))


def mix(a, b, t):
    return tuple(round(a[i] * (1 - t) + b[i] * t) for i in range(3))


def hexc(c):
    return "#%02x%02x%02x" % tuple(c[:3])


def rgbs(c):
    return "%d,%d,%d" % tuple(c[:3])


def first_family(v):
    v = html.unescape(v or "")
    if "var(" in v and "," not in v.split("var(")[0]:
        inner = re.findall(r'["\']([^"\']+)["\']', v)
        v = inner[0] if inner else ""
    f = v.split(",")[0].strip().strip("\"'").strip()
    f = re.sub(r"\s+Placeholder$", "", f)
    if not f or f.lower() in ("inherit", "initial", "sans-serif", "serif", "monospace", "system-ui", "-apple-system", "cursive"):
        return None
    return f


def px(v):
    nums = [float(x) for x in re.findall(r"([\d.]+)px", v or "")]
    rem = [float(x) * 16 for x in re.findall(r"([\d.]+)rem", v or "")]
    vals = nums + rem
    return max(vals) if vals else None


def analyse_design(url, work):
    """Read colours, fonts and radius from the design site's CSS and inline styles."""
    b, ct, final = fetch(url)
    if b is None:
        log("  design site could not be loaded; using the default theme")
        return {}
    page = decode(b, ct)
    soup = BeautifulSoup(page, "html.parser")
    css = [s.get_text() for s in soup.find_all("style")]
    for l in soup.find_all("link", href=True)[:40]:
        rel = " ".join(l.get("rel") or []).lower()
        if "stylesheet" in rel:
            cb, cct, _ = fetch(urllib.parse.urljoin(final, l["href"]), tries=2)
            if cb:
                css.append(decode(cb, cct))
    css = "\n".join(css)
    inline = [html.unescape(t.get("style")) for t in soup.find_all(style=True)]

    vars_ = {}
    for m in re.finditer(r"(--[\w-]+)\s*:\s*([^;{}]+)", css + ";" + ";".join(inline)):
        vars_.setdefault(m.group(1), m.group(2).strip())

    blocks = [(m.group(1), m.group(2)) for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css)]
    decls = [b for _s, b in blocks] + inline

    fg_count, bg_count, all_count = Counter(), Counter(), Counter()
    for d in decls:
        for prop, val in re.findall(r"(?<![\w-])(background-color|background|color|--framer-text-color|fill|border-color)\s*:\s*([^;]+)", d):
            c = parse_color(val.split(" ")[0] if prop == "background" and not val.strip().startswith(("rgb", "var")) else val, vars_)
            if not c or c[3] < 0.85:
                continue
            k = c[:3]
            all_count[k] += 1
            if prop in ("color", "--framer-text-color", "fill"):
                fg_count[k] += 1
            elif prop.startswith("background"):
                bg_count[k] += 1
    for v in vars_.values():
        c = parse_color(v, vars_)
        if c and c[3] >= 0.85:
            all_count[c[:3]] += 1

    theme = {}
    # explicit page background wins: html/body rules, then the theme-color meta
    for sel, body in blocks:
        if re.search(r"(^|[\s,])(html|body)\s*$", sel.strip()):
            m = re.search(r"background(?:-color)?\s*:\s*([^;]+)", body)
            c = parse_color(m.group(1), vars_) if m else None
            if c and c[3] > 0.9:
                theme["bg"] = c[:3]
    if "bg" not in theme:
        meta = soup.find("meta", attrs={"name": "theme-color"})
        c = parse_color(meta.get("content"), vars_) if meta else None
        if c:
            theme["bg"] = c[:3]

    fg = fg_count.most_common(1)[0][0] if fg_count else None
    if "bg" not in theme:
        cands = [(c, n) for c, n in (bg_count + Counter({c: 1 for c in all_count})).items() if fg and contrast(c, fg) >= 7]
        if cands:
            top = max(n for _c, n in cands)
            cands = [c for c, n in cands if n >= max(2, top * 0.08)] or [c for c, _ in cands]
            # the page background is the extreme of the high-contrast backgrounds
            theme["bg"] = min(cands, key=lum) if lum(fg) > 0.5 else max(cands, key=lum)
    if fg and theme.get("bg") and contrast(fg, theme["bg"]) >= 4.5:
        theme["fg"] = fg
    if "bg" in theme and "fg" not in theme:
        theme["fg"] = (236, 233, 226) if lum(theme["bg"]) < 0.4 else (20, 20, 20)

    accents = [(c, n) for c, n in all_count.items() if chroma(c) > 0.28]
    if accents:
        theme["accent"] = max(accents, key=lambda x: chroma(x[0]) * math.log(2 + x[1]))[0]

    # fonts: display = family used at the largest sizes, body = most used at text sizes
    size_by_fam, text_use = defaultdict(list), Counter()
    for i, d in enumerate(decls):
        fams = re.findall(r"(?:--framer-)?font-family\s*:\s*([^;]+)", d)
        if not fams:
            continue
        f = first_family(fams[0])
        if not f:
            continue
        sz = px(";".join(re.findall(r"(?:--framer-)?font-size\s*:\s*([^;]+)", d)))
        weight = 3 if i >= len(blocks) else 1  # inline styles are real usage
        if sz:
            size_by_fam[f].append(sz)
        if sz is None or sz <= 22:
            text_use[f] += weight
    big = {f: max(v) for f, v in size_by_fam.items() if max(v) >= 32}
    if big:
        theme["display_font"] = max(big, key=lambda f: (sum(1 for s in size_by_fam[f] if s >= 32), big[f]))
    if text_use:
        theme["body_font"] = text_use.most_common(1)[0][0]
    theme["font_faces"] = re.findall(r"@font-face\s*{[^}]*}", css)

    radii = Counter()
    for d in decls:
        for v in re.findall(r"border-radius\s*:\s*([\d.]+)px", d):
            if 6 <= float(v) <= 48:
                radii[round(float(v))] += 1
    if radii:
        theme["radius"] = radii.most_common(1)[0][0]
    return theme


# ------------------------------------------------------------- fonts (open sources only)
OPEN_FONT_HOSTS = ("fonts.gstatic.com", "cdn.fontshare.com", "api.fontshare.com", "cdn.jsdelivr.net", "fonts.bunny.net")


def get_font(family, weights, fontdir, faces):
    """Download woff2 files for a family from open font services. Returns [(weight, file)]."""
    slug = slugify(family, 80)
    got = []
    for w in weights:
        dst = os.path.join(fontdir, f"{slug}-{w}.woff2")
        if os.path.exists(dst):
            got.append((w, os.path.basename(dst)))
            continue
        urls = []
        for face in faces:  # the design site's own @font-face, if it is served by an open host
            if re.search(r"font-family\s*:\s*[\"']?" + re.escape(family) + r"[\"']?\s*;", face, re.I) and \
               re.search(r"font-weight\s*:\s*%d\b" % w, face) and "italic" not in face.lower():
                for u in re.findall(r"url\(\s*[\"']?([^\"')]+\.woff2)", face):
                    if any(h in u for h in OPEN_FONT_HOSTS):
                        urls.append(u)
        urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{slug}@latest/latin-{w}-normal.woff2")
        cssb, _, _ = fetch(f"https://api.fontshare.com/v2/css?f[]={slug}@{w}&display=swap", tries=1)
        if cssb:
            urls += ["https:" + u if u.startswith("//") else u for u in re.findall(r"url\(['\"]?([^'\")]+\.woff2)", decode(cssb))]
        for u in urls:
            b, _, _ = fetch(u, tries=2)
            if b and b[:4] == b"wOF2":
                with open(dst, "wb") as fh:
                    fh.write(b)
                got.append((w, os.path.basename(dst)))
                break
    return got


# =========================================================================== 3. content extraction
def inline_html(node, base):
    """Inline HTML with only a few safe tags; links become absolute (rewritten later)."""
    if isinstance(node, NavigableString):
        return "" if isinstance(node, Comment) else esc(str(node))
    if not isinstance(node, Tag) or node.name in SKIP_TAGS:
        return ""
    inner = "".join(inline_html(c, base) for c in node.children)
    n = node.name
    if n == "br":
        return "<br>"
    if n in ("b", "strong"):
        return f"<strong>{inner}</strong>" if inner.strip() else inner
    if n in ("i", "em", "cite"):
        return f"<em>{inner}</em>" if inner.strip() else inner
    if n == "a" and node.get("href"):
        href = node["href"].strip()
        if href.lower().startswith(("mailto:", "tel:")):
            return f'<a href="{esc(href)}">{inner}</a>'
        if href.lower().startswith("javascript:"):
            return inner
        return f'<a href="{esc(urllib.parse.urljoin(base, href))}" data-abs>{inner}</a>'
    return inner


def video_entry(u, title=""):
    m = YT_RE.search(u)
    if m:
        v = m.group(1)
        return {"t": "embed", "src": f"https://www.youtube.com/embed/{v}?autoplay=1&rel=0",
                "poster": f"https://i.ytimg.com/vi/{v}/hqdefault.jpg", "title": title, "host": "YouTube", "key": "yt:" + v}
    m = VIMEO_RE.search(u)
    if m:
        v = m.group(1)
        return {"t": "embed", "src": f"https://player.vimeo.com/video/{v}?autoplay=1", "poster": "", "title": title, "host": "Vimeo", "key": "vm:" + v}
    if VID_RE.search(urllib.parse.urlsplit(u).path):
        return {"t": "video", "src": quote_url(u), "poster": "", "title": title, "host": host_of(u), "key": u}
    return None


class Walker:
    """Turns a page's DOM into a flat list of content events, in reading order."""

    def __init__(self, base):
        self.base = base
        self.ev = []
        self.run = []

    def flush(self):
        h = "".join(x for x, _ in self.run).strip()
        t = squash(" ".join(y for _, y in self.run))
        h = re.sub(r"^(<br>\s*)+|(\s*<br>)+$", "", h).strip()
        if len(t) > 1 and re.search(r"\w", t):
            self.ev.append({"k": "p", "html": h, "text": t})
        self.run = []

    def text_of(self, n):
        return squash(n.get_text(" "))

    def img(self, im, link=None, caption=None):
        src = im.get("src") or im.get("data-src") or ""
        if not src and im.get("srcset"):
            src = im["srcset"].split(",")[0].split()[0]
        if not src or src.startswith("data:"):
            return
        try:
            w, h = int(im.get("width", 0) or 0), int(im.get("height", 0) or 0)
        except ValueError:
            w = h = 0
        if (w and w < 60) or (h and h < 40):
            return  # spacers, bullets, icons
        src = urllib.parse.urljoin(self.base, src.strip())
        full = src
        if im.get("srcset"):
            cands = [c.strip().split() for c in im["srcset"].split(",") if c.strip()]
            cands = [(c[0], float(re.sub(r"[^\d.]", "", c[1]) or 0) if len(c) > 1 else 0) for c in cands]
            if cands:
                full = urllib.parse.urljoin(self.base, max(cands, key=lambda c: c[1])[0])
        href = None
        if link:
            if IMG_RE.search(urllib.parse.urlsplit(link).path):
                full = link
            else:
                href = link
        self.ev.append({"k": "img", "src": src, "full": full, "alt": squash(im.get("alt") or im.get("title") or ""),
                        "href": href, "caption": caption})

    def add_video(self, u, title=""):
        v = video_entry(u, title)
        if v:
            self.ev.append({"k": "video", "v": v})
            return True
        return False

    def table(self, t):
        rows = [tr for tr in t.find_all("tr") if tr.find_parent("table") is t]
        cells = lambda tr: [c for c in tr.find_all(["td", "th"], recursive=False)]
        i = 0
        while i < len(rows):
            row = cells(rows[i])
            nxt = cells(rows[i + 1]) if i + 1 < len(rows) else []
            has_img = [bool(c.find("img")) for c in row]
            # a row of pictures followed by a row of captions (classic table-layout sites)
            if any(has_img) and nxt and not any(c.find("img") for c in nxt) and not any(c.find("table") for c in row) \
                    and sum(len(self.text_of(c)) for c in row) < 40 and any(self.text_of(c) for c in nxt):
                for col, c in enumerate(row):
                    cap = self.text_of(nxt[col]) if col < len(nxt) else ""
                    for im in c.find_all("img"):
                        a = im.find_parent("a")
                        link = urllib.parse.urljoin(self.base, a["href"].strip()) if a and a.get("href") and a in c.descendants else None
                        self.img(im, link, cap[:300] or None)
                i += 2
                continue
            for c in row:
                self.flush()
                self.walk(c)
                self.flush()
            i += 1

    def walk(self, node, link=None):
        for ch in list(node.children):
            if isinstance(ch, Comment):
                continue
            if isinstance(ch, NavigableString):
                t = str(ch)
                if t.strip() or self.run:
                    self.run.append((esc(re.sub(r"\s+", " ", t)), t))
                continue
            if not isinstance(ch, Tag):
                continue
            n = ch.name.lower()
            if n in SKIP_TAGS:
                continue
            if n == "img":
                self.flush()
                self.img(ch, link)
            elif n == "br":
                self.run.append(("<br>", " "))
            elif n in ("video", "audio"):
                self.flush()
                for s in [ch] + ch.find_all("source"):
                    if s.get("src") and self.add_video(urllib.parse.urljoin(self.base, s["src"]), ""):
                        if ch.get("poster") and self.ev:
                            self.ev[-1]["v"]["poster_src"] = urllib.parse.urljoin(self.base, ch["poster"])
                        break
            elif n in ("iframe", "frame"):
                self.flush()
                if ch.get("src"):
                    self.add_video(urllib.parse.urljoin(self.base, ch["src"]), ch.get("title", ""))
            elif n in HEADINGS:
                self.flush()
                if ch.find("img"):
                    self.walk(ch, link)
                t = self.text_of(ch)
                if t:
                    self.ev.append({"k": "h", "level": int(n[1]), "text": t})
            elif n in ("ul", "ol") and not ch.find(["img", "table"]):
                self.flush()
                items = [inline_html(li, self.base).strip() for li in ch.find_all("li", recursive=False)]
                items = [x for x in items if re.sub(r"<[^>]+>", "", x).strip()]
                if items:
                    self.ev.append({"k": "list", "items": items, "ordered": n == "ol"})
            elif n == "table":
                self.flush()
                self.table(ch)
            elif n == "a":
                href = (ch.get("href") or "").strip()
                absu = urllib.parse.urljoin(self.base, href) if href and not href.lower().startswith(("javascript:", "mailto:", "tel:")) else None
                text = self.text_of(ch)
                path = urllib.parse.urlsplit(absu).path if absu else ""
                if absu and (VID_RE.search(path) or YT_RE.search(absu) or VIMEO_RE.search(absu)) and not ch.find("img"):
                    self.flush()
                    self.add_video(absu, text)
                elif absu and DOC_RE.search(path) and not ch.find("img"):
                    self.flush()
                    self.ev.append({"k": "doc", "text": text or urllib.parse.unquote(os.path.basename(path)), "url": absu})
                elif ch.find("img"):
                    self.flush()
                    self.walk(ch, absu or link)
                    self.flush()
                else:
                    self.run.append((inline_html(ch, self.base), ch.get_text(" ")))
            elif n in INLINE_TAGS:
                if ch.find(["img", "table", "div", "p", "ul", "ol", "iframe", "video"] + list(HEADINGS)):
                    self.walk(ch, link)
                else:
                    self.run.append((inline_html(ch, self.base), ch.get_text(" ")))
            else:
                self.flush()
                self.walk(ch, link)
                self.flush()


def extract(url, text):
    soup = BeautifulSoup(text, "html.parser")
    title = squash(html.unescape(soup.title.get_text())) if soup.title else ""
    md = soup.find("meta", attrs={"name": re.compile("^description$", re.I)})
    og = soup.find("meta", attrs={"property": "og:site_name"})
    links = []  # every internal-looking link, in order, with its label (for the menu)
    for a in soup.find_all(["a", "area"], href=True):
        h = a["href"].strip()
        if h.lower().startswith(("javascript:", "mailto:", "tel:", "#")):
            continue
        label = squash(a.get_text(" ")) or squash(a.get("alt") or a.get("title") or "")
        if not label and a.find("img"):
            label = squash(a.find("img").get("alt") or "")
        links.append((norm(urllib.parse.urljoin(url, h)), label))
    emails = set(re.findall(r"mailto:([\w.+-]+@[\w-]+\.[\w.-]+)", text, re.I))
    phones = set(squash(urllib.parse.unquote(t)) for t in re.findall(r"tel:([+\d][\d\s().-]{5,})", text, re.I))
    socials = {}
    for a in soup.find_all("a", href=True):
        h_ = a["href"].strip()
        if not h_.lower().startswith("http") or "share" in h_ or "embed" in h_ or "intent" in h_:
            continue
        hh = host_of(h_)
        for dom, name in SOCIAL.items():
            if hh == dom or hh.endswith("." + dom):
                socials.setdefault(name, h_)
    logo = None
    for im in soup.find_all("img"):
        sig = " ".join([im.get("src", ""), im.get("alt", ""), " ".join(im.get("class") or []), im.get("id", "")]).lower()
        if "logo" in sig:
            logo = urllib.parse.urljoin(url, im.get("src", ""))
            break
    # page-level raw image URLs (slideshow scripts keep them out of <img> tags)
    raw_imgs = []
    for m in re.findall(r"""["'(]([^"'()<>\s]+?\.(?:jpe?g|png|webp))["')]""", text, re.I):
        u = urllib.parse.urljoin(url, html.unescape(m.strip()))
        if host_of(u) == host_of(url) and u not in raw_imgs:
            raw_imgs.append(u)

    for t in soup.find_all(CHROME_TAGS):
        t.decompose()
    body = soup.body or soup
    w = Walker(url)
    w.walk(body)
    w.flush()
    return {"url": url, "title": title, "desc": squash(md.get("content")) if md else "",
            "site_name": squash(og.get("content")) if og else "", "events": w.ev, "links": links,
            "emails": emails, "phones": phones, "socials": socials, "logo": logo, "raw_imgs": raw_imgs}


def event_sig(e):
    if e["k"] in ("p", "h"):
        return "t:" + e["text"].lower()[:200]
    if e["k"] == "img":
        return "i:" + e["src"]
    if e["k"] == "list":
        return "l:" + "|".join(e["items"])[:300]
    return None


def strip_boilerplate(pages):
    """Drop blocks that repeat on many pages (menus, banners, footers in old layouts)."""
    n = len(pages)
    if n < 4:
        return
    cnt = Counter()
    for p in pages.values():
        cnt.update({s for s in (event_sig(e) for e in p["events"]) if s})
    limit = max(3, int(n * 0.3))
    for p in pages.values():
        p["events"] = [e for e in p["events"] if (event_sig(e) is None or cnt[event_sig(e)] < limit)]


SEP = re.compile(r"\s+[-|–—·:•\u0095]\s+|\s*[|•\u0095]\s*")


def site_name_from(pages, home):
    parts = Counter()
    for p in pages.values():
        for x in {squash(y) for y in SEP.split(p["title"]) if squash(y)}:
            parts[x] += 1
    # prefer the part of the HOME title that other pages repeat (big photo galleries
    # can otherwise outvote it with their own repeated titles)
    if home:
        own = [squash(y) for y in SEP.split(home["title"]) if squash(y)]
        own = [x for x in own if parts[x] >= 3]
        if own:
            return max(own, key=lambda x: parts[x])
    if parts:
        name, c = parts.most_common(1)[0]
        if c >= max(2, len(pages) * 0.15):
            return name
    if home and home["site_name"]:
        return home["site_name"]
    return host_of(home["url"]).split(".")[0].capitalize() if home else "Site"


def short_title(title, site):
    parts = [squash(y) for y in SEP.split(title) if squash(y)]
    parts = [x for x in parts if x.lower() != site.lower()] or parts
    return parts[0] if parts else title


# =========================================================================== 4. images
class Images:
    def __init__(self, work, out, bg, workers):
        self.raw = os.path.join(work, "img")
        self.dst = os.path.join(out, "assets", "img")
        os.makedirs(self.raw, exist_ok=True)
        os.makedirs(self.dst, exist_ok=True)
        self.bg, self.workers = bg, workers
        self.local, self.size, self.done = {}, {}, {}

    def path(self, u):
        ext = os.path.splitext(urllib.parse.urlsplit(u).path)[1].lower() or ".img"
        return os.path.join(self.raw, h6(u) + h6(u[::-1]) + ext[:6])

    def download(self, urls):
        urls = [u for u in dict.fromkeys(urls) if u and u.startswith("http")]
        todo = [u for u in urls if not os.path.exists(self.path(u))]
        log(f"images: {len(urls)} referenced, {len(urls) - len(todo)} cached, downloading {len(todo)}")

        def get(u):
            b, ct, _ = fetch(u, tries=2)
            if b and not (ct and "html" in ct.lower()):
                with open(self.path(u) + ".part", "wb") as fh:
                    fh.write(b)
                os.replace(self.path(u) + ".part", self.path(u))
        done = 0
        with ThreadPoolExecutor(self.workers) as ex:
            for _ in ex.map(get, todo):
                done += 1
                if done % 200 == 0:
                    log(f"  {done}/{len(todo)}")
        for u in urls:
            p = self.path(u)
            if os.path.exists(p):
                try:
                    with Image.open(p) as im:
                        self.size[u] = im.size
                        self.local[u] = p
                except Exception:
                    pass

    def ok(self, u, minw=150, minh=100):
        s = self.size.get(u)
        return bool(s) and s[0] >= minw and s[1] >= minh

    def width(self, u):
        return self.size.get(u, (0, 0))[0]

    def get(self, u, maxw=1800):
        """Resized JPEG under assets/img; returns its site-relative URL or None."""
        if u not in self.local:
            return None
        k = (u, maxw)
        if k in self.done:
            return self.done[k]
        base = slugify(os.path.splitext(os.path.basename(urllib.parse.unquote(urllib.parse.urlsplit(u).path)))[0], 40)
        name = f"{base}-{h6(u)}{'-' + str(maxw) if self.width(u) > maxw else ''}.jpg"
        out = os.path.join(self.dst, name)
        if not os.path.exists(out):
            try:
                im = Image.open(self.local[u])
                im.seek(0)
                if im.mode in ("RGBA", "LA", "P"):
                    im = im.convert("RGBA")
                    bgim = Image.new("RGB", im.size, tuple(self.bg))
                    bgim.paste(im, mask=im.split()[-1])
                    im = bgim
                else:
                    im = im.convert("RGB")
                if im.width > maxw:
                    im = im.resize((maxw, round(im.height * maxw / im.width)), Image.LANCZOS)
                im.save(out, "JPEG", quality=80, optimize=True, progressive=True)
            except Exception as e:
                log("  could not convert", u, e)
                self.done[k] = None
                return None
        self.done[k] = "assets/img/" + name
        return self.done[k]


# =========================================================================== 5. structure
def build_sections(events, imgs):
    """Group events into sections (one per heading) of render blocks."""
    secs = [{"h": None, "blocks": []}]
    i = 0
    while i < len(events):
        e = events[i]
        k = e["k"]
        cur = secs[-1]["blocks"]
        if k == "h":
            if e["level"] <= 3:
                if secs[-1]["h"] is None and not secs[-1]["blocks"]:
                    secs[-1]["h"] = e["text"]
                else:
                    secs.append({"h": e["text"], "blocks": []})
            else:
                cur.append({"t": "sub", "text": e["text"]})
        elif k == "img":
            if not imgs.ok(e["src"]) and not imgs.ok(e["full"]):
                i += 1
                continue
            cap = e.get("caption")
            if cap is None and i + 1 < len(events) and events[i + 1]["k"] == "p" and len(events[i + 1]["text"]) <= 180:
                cap = events[i + 1]["text"]
                i += 1
            cur.append({"t": "card", "src": e["src"], "full": e["full"] if imgs.ok(e["full"]) else e["src"],
                        "alt": e["alt"], "href": e["href"], "caption": cap or ""})
        elif k == "p":
            cur.append({"t": "p", "html": e["html"], "text": e["text"]})
        elif k == "list":
            cur.append({"t": "list", "items": e["items"], "ordered": e["ordered"]})
        elif k == "video":
            cur.append({"t": "video", "v": e["v"]})
        elif k == "doc":
            cur.append({"t": "doc", "text": e["text"], "url": e["url"]})
        i += 1
    # merge runs: consecutive cards -> grid, videos -> video grid, docs -> doc list
    for s in secs:
        out = []
        for b in s["blocks"]:
            t = b["t"]
            group = {"card": "cards", "video": "videos", "doc": "docs"}.get(t)
            if group:
                if out and out[-1]["t"] == group:
                    out[-1]["items"].append(b)
                else:
                    out.append({"t": group, "items": [b]})
            elif t == "p" and out and out[-1]["t"] == "prose":
                out[-1]["items"].append(b)
            elif t == "p":
                out.append({"t": "prose", "items": [b]})
            else:
                out.append(b)
        # a lone wide picture without caption reads better as a figure
        for j, b in enumerate(out):
            if b["t"] == "cards" and len(b["items"]) == 1 and imgs.width(b["items"][0]["full"]) >= 900:
                out[j] = {"t": "figure", "item": b["items"][0]}
        # de-duplicate videos and documents
        for b in out:
            if b["t"] == "videos":
                seen, keep = set(), []
                for v in b["items"]:
                    if v["v"]["key"] not in seen:
                        seen.add(v["v"]["key"])
                        keep.append(v)
                b["items"] = keep
            if b["t"] == "docs":
                b["items"] = list({d["url"]: d for d in b["items"]}.values())
        s["blocks"] = out
    return [s for s in secs if s["blocks"] or s["h"]]


def page_kind(p, imgs):
    """'gallery' (mostly pictures), 'video' (mostly a film), 'media' (one picture) or 'page'."""
    words = sum(len(e["text"]) for e in p["events"] if e["k"] in ("p", "h", "list") and "text" in e)
    pics = [e for e in p["events"] if e["k"] == "img" and (imgs.ok(e["src"]) or imgs.ok(e["full"]))]
    vids = [e for e in p["events"] if e["k"] == "video"]
    raw = [u for u in p["raw_imgs"] if imgs.ok(u, 400, 250)]
    if vids and words < 400 and len(pics) <= 2:
        return "video"
    if words < 300 and (len(pics) >= 3 or len(raw) >= 4):
        return "gallery"
    if words < 80 and len(pics) <= 2 and pics:
        return "media"
    return "page"


def gallery_images(p, imgs):
    out = []
    for e in p["events"]:
        if e["k"] == "img":
            u = e["full"] if imgs.ok(e["full"]) else e["src"]
            if imgs.ok(u) and u not in out:
                out.append(u)
    for u in p["raw_imgs"]:
        if imgs.ok(u, 400, 250) and u not in out:
            out.append(u)
    return out


# =========================================================================== 6. render
ARROW = '<svg class="arr" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 9.5l7-7M4 2.5h5.5V8" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>'


def btn(label, href, kind="solid", extra="", attrs=""):
    return (f'<a class="btn btn-{kind} {extra}" href="{esc(href)}" {attrs}><span class="roll"><span>{label}</span>'
            f'<span aria-hidden="true">{label}</span></span>{ARROW}</a>')


class Site:
    def __init__(self, a):
        self.a = a

    # ---------------------------------------------------------------- helpers
    def link(self, u):
        """Rewrite an absolute URL to the local page if we built one."""
        if not u:
            return u
        n = norm(u)
        n = self.alias.get(n, n)
        frag = urllib.parse.urldefrag(u)[1]
        if n in self.fname:
            return self.fname[n] + ("#" + frag if frag else "")
        return u

    def rewrite(self, h):
        return re.sub(r'href="([^"]+)" data-abs', lambda m: self.ext_attr(html.unescape(m.group(1))), h)

    def ext_attr(self, u):
        loc = self.link(u)
        if loc.startswith("http"):
            return f'href="{esc(loc)}" target="_blank" rel="noopener"'
        return f'href="{esc(loc)}"'

    def lb_entry(self, v):
        e = {"t": v["t"], "src": v["src"], "title": v.get("title") or ""}
        p = self.imgs.get(v["poster_src"], 900) if v.get("poster_src") else None
        e["poster"] = p or v.get("poster") or ""
        return e

    # ---------------------------------------------------------------- chrome
    def head(self, title, desc):
        return f"""<!DOCTYPE html>
<html lang="{self.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)}</title>
<meta name="description" content="{esc(desc[:300])}">
<meta name="theme-color" content="{hexc(self.theme['bg'])}">
<link rel="icon" href="{self.favicon}">
<link rel="stylesheet" href="assets/css/style.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
"""

    def header(self, active):
        logo = self.logo_html()
        cta = btn(self.cta_label, self.cta_href, "ghost", "header-cta")
        if len(self.nav) <= 6:
            links = "".join(f'<a href="{f}"{" aria-current=page" if f == active else ""}>{esc(l)}</a>' for f, l in self.nav)
            menu = f'<nav class="nav" aria-label="Main">{links}</nav>'
        else:
            trig = "".join(f'<button class="mega-trigger" data-group="g{i}" aria-expanded="false" aria-controls="mega">{esc(g)}</button>'
                           for i, (g, _items) in enumerate(self.groups))
            cols = "".join(f'<div class="mega-col" data-group="g{i}"><h5>{esc(g)}</h5>' +
                           "".join(f'<a href="{f}"{" aria-current=page" if f == active else ""}>{esc(l)}</a>' for f, l in items) + "</div>"
                           for i, (g, items) in enumerate(self.groups))
            if self.feature:
                f, im, t = self.feature
                cols += f'<a class="mega-feature" href="{f}"><img src="{im}" alt="" loading="lazy"><span>{esc(t)}<small>{esc(self.name)}</small></span></a>'
            menu = (f'<div class="mega-wrap" data-group="g0"><nav aria-label="Main" style="display:contents">{trig}</nav>'
                    f'<div class="mega rd-cols-{min(4, len(self.groups))}" id="mega">{cols}</div></div>')
        mob = "".join(f'<div class="m-group"><h5>{esc(g)}</h5><nav aria-label="{esc(g)}">' +
                      "".join(f'<a href="{f}">{esc(l)}</a>' for f, l in items) + "</nav></div>" for g, items in self.groups)
        return f"""<header class="site-header">
  {logo}
  {menu}
  {cta}
  <button class="menu-btn" aria-expanded="false" aria-controls="mobile-menu">Menu</button>
</header>
<div class="mobile-menu" id="mobile-menu" role="dialog" aria-modal="true" aria-label="Menu">
  <button class="close">Close</button>
  <nav class="m-group" aria-label="Home"><a href="index.html">Home</a></nav>
  {mob}
  <div class="small dim">{esc(self.name)}</div>
</div>
"""

    def logo_html(self):
        if self.logo_img:
            show_name = self.logo_ratio < 2.6
            return (f'<a class="logo{" rd-logo-wide" if not show_name else ""}" href="index.html" aria-label="{esc(self.name)}, home"><img class="{self.logo_cls}" src="{self.logo_img}" alt="{esc(self.name)}">'
                    f'{f"<span>{esc(self.short)}</span>" if show_name else ""}</a>')
        return f'<a class="logo" href="index.html" aria-label="{esc(self.name)}, home"><span>{esc(self.short)}</span></a>'

    def footer(self):
        word = "".join(f'<span style="--i:{i}">{esc(c)}</span>' for i, c in enumerate(self.word))
        cols = "".join(f'<ul><li><h5>{esc(g)}</h5></li>' + "".join(f'<li><a href="{f}">{esc(l)}</a></li>' for f, l in items[:10]) + "</ul>"
                       for g, items in self.groups[:4])
        contact = "".join(f'<li><a href="mailto:{esc(e)}">{esc(e)}</a></li>' for e in self.emails[:2])
        contact += "".join(f'<li><a href="tel:{esc(re.sub(r"[^+0-9]", "", t))}">{esc(t)}</a></li>' for t in self.phones[:2])
        contact += "".join(f'<li><a href="{esc(u)}" target="_blank" rel="noopener">{esc(n)}</a></li>' for n, u in list(self.socials.items())[:5])
        contact += f'<li><a href="{esc(self.origin)}" target="_blank" rel="noopener">Original site ↗</a></li>'
        mail = self.emails[0] if self.emails else ""
        return f"""<section class="cta wrap" aria-labelledby="cta-h">
  <h2 id="cta-h" class="display d-xl split">Get in touch.</h2>
  <p class="lead fade" style="margin-top:22px;max-width:560px">{esc(self.tagline)}</p>
  <div class="row fade">{btn(self.cta_label, self.cta_href, "solid", "btn-lg")}
    {f'<a class="mail" href="mailto:{esc(mail)}">or write to {esc(mail)}</a>' if mail else ''}</div>
</section>
<footer class="site-footer wrap">
  <div class="foot-cols all rd-foot">
    {cols}
    <ul class="addr"><li><h5>Contact</h5></li><li>{esc(self.name)}</li>{contact}</ul>
  </div>
  {f'<div class="rd-brandmark fade"><img class="{self.logo_cls}" src="{self.logo_img}" alt="{esc(self.name)}" loading="lazy"></div>' if self.logo_img and self.logo_ratio >= 2.6 else f'<div class="wordmark-wrap"><div class="wordmark" aria-hidden="true">{word}</div></div>'}
  <div class="foot-base"><span>© {esc(self.name)}. Content from {esc(host_of(self.origin))}.</span><a href="#main">Back to top ↑</a></div>
</footer>
<div class="lb" role="dialog" aria-modal="true" aria-hidden="true" aria-label="Viewer">
  <div class="lb-top"><div><h4></h4><span></span></div><button class="lb-close" aria-label="Close viewer">Close</button></div>
  <div class="lb-stage"><img alt=""></div>
  <div class="lb-bottom"><div class="lb-thumbs"></div>
    <div style="display:flex;gap:8px;align-items:center"><span class="lb-count small dim"></span>
      <button class="lb-nav lb-prev" aria-label="Previous">&larr;</button><button class="lb-nav lb-next" aria-label="Next">&rarr;</button></div></div>
</div>
<script src="assets/js/main.js" defer></script>
</body>
</html>
"""

    # ---------------------------------------------------------------- blocks
    def card_html(self, c, sub):
        thumb = self.imgs.get(c["full"], 900) or self.imgs.get(c["src"], 900)
        if not thumb:
            return ""
        title = c["caption"] or c["alt"] or ""
        short = title if len(title) <= 90 else re.split(r"(?<=[.!?])\s", title)[0][:90].rstrip() + ("…" if len(title) > 90 else "")
        href = c.get("href")
        target = self.pages.get(self.alias.get(norm(href), norm(href))) if href else None
        entries, nimg, nvid = [], 0, 0
        if target and target["kind"] in ("gallery", "media", "video"):
            own = self.imgs.get(c["full"])
            gal = [self.imgs.get(u) for u in gallery_images(target, self.imgs)]
            vids = [self.lb_entry(v["v"]) for v in target["events"] if v["k"] == "video"]
            seen = []
            for x in ([own] if own else []) + gal:
                if x and x not in seen:
                    seen.append(x)
            entries = seen[:1] + vids + seen[1:]
            nimg, nvid = len(seen), len(vids)
        elif href and not IMG_RE.search(href):
            loc = self.link(href)
            ext = loc.startswith("http")
            return (f'<a class="item fade" href="{esc(loc)}"{" target=_blank rel=noopener" if ext else ""}>'
                    f'<div class="ph"><img src="{thumb}" alt="{esc(c["alt"])}" loading="lazy" decoding="async"><span class="plus" aria-hidden="true">→</span></div>'
                    f'{f"<h3>{esc(short)}</h3>" if short else ""}</a>')
        if not entries:
            full = self.imgs.get(c["full"]) or thumb
            entries, nimg = [full], 1
        badge = (f"<span class=n>{nimg} images</span>" if nimg > 1 else "") + (f'<span class="vbadge">▶ {nvid} video{"s" if nvid > 1 else ""}</span>' if nvid else "")
        return (f'<button class="item fade" data-images="{esc(json.dumps(entries))}" data-title="{esc(short or sub)}" data-sub="{esc(title if title != short else sub)}">'
                f'<div class="ph"><img src="{thumb}" alt="{esc(c["alt"])}" loading="lazy" decoding="async">{badge}<span class="plus" aria-hidden="true">+</span></div>'
                f'{f"<h3>{esc(short)}</h3>" if short else ""}</button>')

    def block_html(self, b, sub):
        t = b["t"]
        if t == "prose":
            return '<div class="rd-prose fade">' + "".join(f"<p>{self.rewrite(p['html'])}</p>" for p in b["items"]) + "</div>"
        if t == "sub":
            return f'<h3 class="rd-h3 fade">{esc(b["text"])}</h3>'
        if t == "list":
            items = b["items"]
            if len(items) >= 4 and all('data-abs' in x and len(re.sub(r"<[^>]+>", "", x)) < 70 for x in items):
                links = "".join(re.sub(r'<a href="([^"]+)" data-abs>(.*?)</a>.*', lambda m: f'<a {self.ext_attr(html.unescape(m.group(1)))}>{m.group(2)}</a>', x, flags=re.S) for x in items)
                return f'<div class="linklist fade"><div class="linkgroup">{links}</div></div>'
            tag = "ol" if b["ordered"] else "ul"
            return f'<{tag} class="rd-list fade">' + "".join(f"<li>{self.rewrite(x)}</li>" for x in items) + f"</{tag}>"
        if t == "cards":
            cells = "".join(self.card_html(c, sub) for c in b["items"])
            if not cells:
                return ""
            dense = " dense" if len(b["items"]) > 8 else ""
            return f'<div class="grid{dense} rd-grid">{cells}</div>'
        if t == "figure":
            c = b["item"]
            full = self.imgs.get(c["full"]) or self.imgs.get(c["src"])
            if not full:
                return ""
            cap = c["caption"] or ""
            return (f'<figure class="rd-figure fade"><button data-images="{esc(json.dumps([full]))}" data-title="{esc(cap or sub)}" data-sub="{esc(sub)}">'
                    f'<img src="{self.imgs.get(c["full"], 1800) or full}" alt="{esc(c["alt"])}" loading="lazy"></button>'
                    f'{f"<figcaption>{esc(cap)}</figcaption>" if cap else ""}</figure>')
        if t == "videos":
            cards = ""
            for v in b["items"]:
                e = self.lb_entry(v["v"])
                poster = e["poster"] or self.fallback_poster
                title = v["v"].get("title") or "Video"
                cards += (f'<button class="vcard fade" data-images="{esc(json.dumps([e]))}" data-title="{esc(title)}" data-sub="Video · {esc(v["v"]["host"])}">'
                          f'<div class="ph"><img src="{esc(poster)}" alt="" loading="lazy"><i class="play" aria-hidden="true"></i><span class="src">{esc(v["v"]["host"])}</span></div>'
                          f'<h3>{esc(title)}</h3></button>')
            return f'<div class="vgrid">{cards}</div>'
        if t == "docs":
            rows = "".join(f'<a href="{esc(quote_url(d["url"]))}" target="_blank" rel="noopener"><b>↓</b><span>{esc(d["text"])}</span>'
                           f'<em>{esc(os.path.splitext(urllib.parse.urlsplit(d["url"]).path)[1][1:].upper() or "FILE")}</em></a>' for d in b["items"])
            return f'<div class="doclist fade">{rows}</div>'
        return ""

    def sections_html(self, secs, sub):
        out = ""
        for s in secs:
            blocks = list(s["blocks"])
            head = ""
            if s["h"]:
                intro = ""
                if blocks and blocks[0]["t"] == "prose" and sum(len(p["text"]) for p in blocks[0]["items"]) < 900:
                    intro = self.block_html(blocks.pop(0), sub)
                head = (f'<div class="rd-head{" rd-split" if intro else ""}"><h2 class="display d-l split">{esc(s["h"])}</h2>{intro}</div>')
            body = "".join(self.block_html(b, s["h"] or sub) for b in blocks)
            if head or body.strip():
                out += f'<section class="section wrap rd-section">{head}{body}</section>\n'
        return out

    # ---------------------------------------------------------------- pages
    def wide_photo(self, u):
        """Big enough for a full-screen hero and not a banner strip."""
        w, h = self.imgs.size.get(u, (0, 0))
        return w >= 900 and h >= w * 0.38

    def hero_image(self, p):
        best = None
        for e in p["events"][:40]:
            if e["k"] == "img":
                u = e["full"] if self.imgs.ok(e["full"]) else e["src"]
                if self.wide_photo(u) and (best is None or self.imgs.width(u) > self.imgs.width(best)):
                    best = u
        if not best and p["kind"] == "gallery":
            g = [u for u in gallery_images(p, self.imgs) if self.wide_photo(u)]
            best = g[0] if g else None
        return best

    def page_body(self, p):
        label = p["label"]
        lead = p["desc"]
        events = p["events"]
        if not lead:
            for e in events:
                if e["k"] == "p" and 40 <= len(e["text"]) <= 320:
                    lead = e["text"]
                    events = [x for x in events if x is not e]
                    break
        hero = self.hero_image(p)
        h1 = p["h1"] or label
        events = [e for e in events if not (e["k"] == "h" and e["text"] == p["h1"])]
        secs = build_sections(events, self.imgs)
        if hero:
            meta = [esc(self.name), esc(label), esc(host_of(self.origin))]
            out = f"""<section class="hero page-hero">
  <div class="hero-media color"><img src="{self.imgs.get(hero, 2000)}" alt="" fetchpriority="high"></div>
  <div class="wrap">
    <div class="hero-inner"><h1 class="display d-xxl split">{esc(h1)}</h1>
      <div class="hero-copy fade" style="--d:300ms">{f'<p class="lead">{esc(lead)}</p>' if lead else ''}</div></div>
    <div class="hero-meta">{''.join(f'<span>{m}</span>' for m in meta)}</div>
  </div>
</section>
"""
        else:
            out = f"""<section class="section wrap text-hero">
  <div class="section-head"><div><span class="eyebrow fade">{esc(self.name)}</span><h1 class="display d-xxl split" style="margin-top:22px">{esc(h1)}</h1></div>
  {f'<p class="lead fade">{esc(lead)}</p>' if lead else '<span></span>'}</div>
</section>
"""
        if p["kind"] == "gallery":
            gal = [self.imgs.get(u) for u in gallery_images(p, self.imgs)]
            gal = [g for g in gal if g]
            if gal:
                cells = "".join(
                    f'<button class="item fade" data-images="{esc(json.dumps(gal[i:] + gal[:i]))}" data-title="{esc(h1)}" data-sub="{i + 1} / {len(gal)}">'
                    f'<div class="ph"><img src="{self.imgs.get(u, 900)}" alt="" loading="lazy"></div></button>'
                    for i, u in enumerate([u for u in gallery_images(p, self.imgs) if self.imgs.get(u)]))
                out += f'<section class="section wrap rd-section"><div class="grid dense rd-grid">{cells}</div></section>'
                secs = [s for s in secs if any(b["t"] not in ("cards", "figure") for b in s["blocks"])]
        out += self.sections_html(secs, label)
        return out, lead

    def pager(self, f):
        order = [x for x, _ in self.nav_flat]
        if f not in order or len(order) < 2:
            return ""
        i = order.index(f)
        pf, nf = order[i - 1], order[(i + 1) % len(order)]
        lab = dict(self.nav_flat)
        return (f'<nav class="pager wrap" aria-label="Previous and next page"><a class="prev" href="{pf}"><small>← Previous</small><span>{esc(lab[pf])}</span></a>'
                f'<a class="next" href="{nf}"><small>Next →</small><span>{esc(lab[nf])}</span></a></nav>')

    def home_body(self, p):
        hero = self.hero_image(p) or self.site_hero
        lead = p["desc"] or self.tagline
        h1 = p["h1"] or self.name
        events = [e for e in p["events"] if not (e["k"] == "h" and e["text"] == p["h1"])]
        statement = next((e for e in events if e["k"] == "p" and len(e["text"]) >= 120), None)
        if statement:
            events = [e for e in events if e is not statement]
        out = f"""<section class="hero" aria-labelledby="hero-h">
  <div class="hero-media color">{f'<img src="{self.imgs.get(hero, 2000)}" alt="" fetchpriority="high">' if hero else ''}</div>
  <div class="wrap">
    <div class="hero-inner"><h1 id="hero-h" class="display d-xxl split">{esc(h1)}</h1>
      <div class="hero-copy fade" style="--d:450ms"><p class="lead">{esc(lead)}</p>{btn("Explore", "#work", "solid")}</div></div>
    <div class="hero-meta"><span>{esc(self.name)}</span><span>{esc(host_of(self.origin))}</span><span>Scroll <i class="scroll-cue" aria-hidden="true"></i></span></div>
  </div>
</section>
"""
        if statement:
            out += f"""<div class="panel-sheet"><section class="statement" aria-label="About">
  <p class="display d-l scrub">{esc(statement["text"][:420])}</p></section></div>
"""
        cards = ""
        for f, label in self.nav_flat[:12]:
            q = self.by_file.get(f)
            if not q:
                continue
            im = self.hero_image(q) or next((u for u in gallery_images(q, self.imgs) if self.imgs.width(u) >= 600), None)
            if not im:
                continue
            d = q["desc"] or next((e["text"] for e in q["events"] if e["k"] == "p" and len(e["text"]) > 40), "")
            cards += (f'<a class="hcard" href="{f}"><div class="ph"><img src="{self.imgs.get(im, 1400)}" alt="" loading="lazy"></div>'
                      f'<div class="cap"><h3>{esc(label)}</h3><div><p>{esc(d[:150])}</p><span class="go">Explore {ARROW}</span></div></div></a>')
        if cards:
            out += f"""<section class="htrack" id="work" aria-labelledby="work-h">
  <div class="htrack-pin"><div class="htrack-row">
    <div class="htrack-intro"><h2 id="work-h" class="display d-l split">Explore {esc(self.short)}.</h2><p class="lead fade">{len(self.nav_flat)} sections, every page redesigned.</p></div>
    {cards}</div><div class="htrack-bar" aria-hidden="true"><b></b></div></div>
</section>
"""
        else:
            out += '<span id="work"></span>'
        out += self.sections_html(build_sections(events, self.imgs), self.name)
        return out

    # ---------------------------------------------------------------- build
    def build(self, pages_raw, alias, theme, work, out):
        self.alias = alias
        self.origin = self.a.content
        self.theme = theme
        self.imgs = Images(work, out, theme["bg"], self.a.workers)

        log("extract: reading pages")
        pages = {}
        for u, t in pages_raw.items():
            try:
                pages[u] = extract(u, t)
            except Exception as e:  # one broken page must not stop the whole site
                log("  skipped", u, "-", e)
        home_url = self.alias.get(norm(self.a.content), norm(self.a.content))
        if home_url not in pages:
            home_url = next(iter(pages))
        home = pages[home_url]
        self.lang = (re.search(r'<html[^>]*\blang="([\w-]+)"', pages_raw[home_url], re.I) or [None, "en"])[1]
        self.name = site_name_from(pages, home)
        self.short = self.name if len(self.name) <= 26 else " ".join(self.name.split()[:2])
        label = host_of(self.origin).split(".")[0]
        self.word = (label if len(label) <= 12 else self.short.split()[0]).upper()

        # boilerplate menus/footers go, but first collect the links they hold
        link_pages = defaultdict(set)
        labels = defaultdict(Counter)
        for u, p in pages.items():
            for l, lab in p["links"]:
                l = self.alias.get(l, l)
                if l in pages and l != u:
                    link_pages[l].add(u)
                    if lab:
                        labels[l][lab] += 1
        strip_boilerplate(pages)

        # alt texts that repeat across the site or are only a credit line make poor captions
        alt_n = Counter(e["alt"].lower() for p in pages.values() for e in p["events"] if e["k"] == "img" and e["alt"])
        site_bits = {self.name.lower(), host_of(self.origin)}
        for p in pages.values():
            for e in p["events"]:
                if e["k"] == "img" and e["alt"]:
                    al = e["alt"].lower()
                    if alt_n[al] >= 5 or "©" in al or "copyright" in al or al in site_bits or re.fullmatch(r"[\w-]+\.(jpe?g|png|gif|webp)", al):
                        e["alt"] = ""
                if e["k"] == "img" and e.get("caption") and ("©" in e["caption"] or e["caption"].lower() in site_bits):
                    e["caption"] = None
        # a menu label shared by several different pages (e.g. a logo's alt text) says nothing
        label_targets = defaultdict(set)
        for l, c in labels.items():
            for x in c:
                label_targets[x.lower()].add(l)
        for l in labels:
            for x in list(labels[l]):
                if len(label_targets[x.lower()]) >= 3 or x.lower() in site_bits or "©" in x:
                    del labels[l][x]

        # images
        want = []
        for p in pages.values():
            for e in p["events"]:
                if e["k"] == "img":
                    want += [e["src"], e["full"]]
                if e["k"] == "video" and e["v"].get("poster_src"):
                    want.append(e["v"]["poster_src"])
            want += p["raw_imgs"][:80]
            if p["logo"]:
                want.append(p["logo"])
        self.imgs.download(want)

        for u, p in pages.items():
            p["kind"] = page_kind(p, self.imgs)
            h1 = next((e["text"] for e in p["events"] if e["k"] == "h" and e["level"] == 1), "")
            p["h1"] = h1 if len(h1) < 90 else ""
            p["label"] = short_title(p["title"], self.name) or h1 or os.path.basename(urllib.parse.urlsplit(u).path) or self.name
        self.pages = pages

        # file names
        self.fname, used = {}, set()
        for u in sorted(pages, key=lambda x: (x != home_url, len(x), x)):
            if u == home_url:
                f = "index.html"
            else:
                path = urllib.parse.urlsplit(u).path
                q = urllib.parse.urlsplit(u).query
                parts = [x for x in re.sub(r"\.(html?|php|aspx?|jsp|shtml|cfm)$", "", path, flags=re.I).split("/") if x]
                base = slugify(parts[-1]) if parts else "page"
                if base == "index" and len(parts) > 1:
                    base = slugify(parts[-2])
                if q:
                    base += "-" + slugify(q, 30)
                f, k = base + ".html", 2
                while f in used or f == "index.html":
                    f = (slugify("-".join(parts[-2:])) if k == 2 and len(parts) > 1 else f"{base}-{k}") + ".html"
                    k += 1
            used.add(f)
            self.fname[u] = f
        for a_, b_ in list(alias.items()):
            if b_ in self.fname:
                self.fname.setdefault(a_, self.fname[b_])
        self.by_file = {self.fname[u]: p for u, p in pages.items()}

        # menu: pages linked from many pages (the old menus), in home-page order
        n = len(pages)
        # threshold relative to the most-linked page, so photo-only pages without a menu don't dilute it
        top = max((len(v) for k_, v in link_pages.items() if k_ != home_url), default=0)
        nav = [l for l, src in link_pages.items() if len(src) >= max(2, top * 0.45) and l != home_url and pages[l]["kind"] not in ("media",)]
        order = {l: i for i, (l, _x) in enumerate(home["links"])}
        nav.sort(key=lambda l: order.get(self.alias.get(l, l), 10 ** 6))
        if len(nav) < 2:
            nav = [self.alias.get(l, l) for l, _x in home["links"]]
            nav = [l for l in dict.fromkeys(nav) if l in pages and l != home_url and pages[l]["kind"] == "page"][:12]
        nav = nav[:40]

        def lab(l):
            p = pages[l]
            cands = [x for x, _c in labels[l].most_common(4) if 1 < len(x) <= 32]
            return cands[0] if cands else (p["label"] if len(p["label"]) <= 40 else p["label"][:38] + "…")
        self.nav_flat = [(self.fname[l], lab(l)) for l in nav]
        self.nav = self.nav_flat
        # menu groups: by folder when the site has folders, else even columns
        dirs = defaultdict(list)
        for l in nav:
            parts = [x for x in urllib.parse.urlsplit(l).path.split("/") if x]
            dirs[parts[0] if len(parts) > 1 else ""].append(l)
        if 2 <= len(dirs) <= 5 and all(len(v) >= 2 for v in dirs.values()):
            self.groups = [((k.replace("-", " ").replace("_", " ").title() or "Pages"), [(self.fname[l], lab(l)) for l in v]) for k, v in dirs.items()]
        else:
            k = max(1, math.ceil(len(nav) / max(1, min(4, math.ceil(len(nav) / 6)))))
            chunks = [nav[i:i + k] for i in range(0, len(nav), k)] or [[]]
            names = ["Explore", "More", "Also", "Other"]
            self.groups = [(names[i] if len(chunks) > 1 else "Pages", [(self.fname[l], lab(l)) for l in c]) for i, c in enumerate(chunks)]

        # contact, logo, hero
        self.emails = sorted({e for p in pages.values() for e in p["emails"]}, key=lambda e: (host_of("http://" + e.split("@")[1]) != host_of(self.origin), e))
        self.phones = sorted({t for p in pages.values() for t in p["phones"]})
        self.socials = {}
        for p in pages.values():
            for k_, v in p["socials"].items():
                self.socials.setdefault(k_, v)
        contact = next((self.fname[l] for l in pages if re.search(r"contact|kontakt|about|om-oss", l, re.I) and pages[l]["kind"] == "page"), None)
        self.cta_label = "Contact"
        self.cta_href = contact or (f"mailto:{self.emails[0]}" if self.emails else self.origin)
        self.tagline = home["desc"] or next((e["text"] for e in home["events"] if e["k"] == "p" and 40 <= len(e["text"]) <= 220), f"{self.name} – {host_of(self.origin)}")

        logo_file = None
        if self.a.logo:  # a logo the user supplied wins over the one found on the site
            if re.match(r"https?://", self.a.logo):
                self.imgs.download([self.a.logo])
                logo_file = self.imgs.local.get(self.a.logo)
            elif os.path.exists(self.a.logo):
                logo_file = self.a.logo
            if not logo_file:
                log("  --logo could not be read:", self.a.logo)
        if not logo_file and home["logo"] and home["logo"] in self.imgs.local:
            logo_file = self.imgs.local[home["logo"]]
        self.logo_img = self.logo_cls = None
        self.logo_ratio = 1
        if logo_file and logo_file.lower().endswith(".svg"):
            shutil.copy(logo_file, os.path.join(out, "assets", "img", "logo.svg"))
            self.logo_img, self.logo_cls, self.logo_ratio = "assets/img/logo.svg", "", 3
        elif logo_file:
            try:
                with Image.open(logo_file) as im:
                    im = im.convert("RGBA")
                    bbox = im.split()[3].getbbox()
                    if bbox:
                        im = im.crop(bbox)  # trim transparent margins
                    if im.width > 1400:
                        im = im.resize((1400, round(im.height * 1400 / im.width)), Image.LANCZOS)
                    self.logo_ratio = im.width / max(1, im.height)
                    sm_ = im.resize((48, max(1, round(48 / self.logo_ratio))))
                    pix = sm_.load()
                    px_ = [pix[x, y] for x in range(sm_.width) for y in range(sm_.height) if pix[x, y][3] > 128]
                    avg = tuple(sum(c[i] for c in px_) / max(1, len(px_)) for i in range(3)) if px_ else (128, 128, 128)
                    dst = os.path.join(out, "assets", "img", "logo.png")
                    im.save(dst)
                    self.logo_img = "assets/img/logo.png"
                    self.logo_cls = "rd-logo-inv" if contrast(avg, theme["bg"]) < 2 else ""
            except Exception:
                pass
        self.favicon = "assets/favicon.svg"
        letter = esc(self.short[:1].upper())
        with open(os.path.join(out, "assets", "favicon.svg"), "w", encoding="utf-8") as fh:
            fh.write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="{hexc(theme["bg"])}"/>'
                     f'<text x="32" y="44" font-family="Arial, sans-serif" font-size="36" font-weight="700" text-anchor="middle" fill="{hexc(theme["accent"])}">{letter}</text></svg>')

        all_imgs = sorted((u for u in self.imgs.size if self.wide_photo(u)), key=lambda u: -self.imgs.width(u))
        self.site_hero = all_imgs[0] if all_imgs else None
        self.fallback_poster = self.imgs.get(self.site_hero, 900) if self.site_hero else ""
        feat = next(((f, l) for f, l in self.nav_flat if self.by_file.get(f) and self.hero_image(self.by_file[f])), None)
        self.feature = (feat[0], self.imgs.get(self.hero_image(self.by_file[feat[0]]), 900), feat[1]) if feat else None

        # write pages
        log(f"render: {len(pages)} pages")
        for u, p in pages.items():
            f = self.fname[u]
            try:
                if u == home_url:
                    body, desc = self.home_body(p), self.tagline
                    title = self.name
                else:
                    body, lead = self.page_body(p)
                    desc = p["desc"] or lead or self.tagline
                    title = f'{p["label"]} · {self.name}'
                doc = self.head(title, desc) + self.header(f) + '<main id="main">' + body + self.pager(f) + "</main>" + self.footer()
            except Exception as e:
                log("  could not render", u, "-", e)
                continue
            with open(os.path.join(out, f), "w", encoding="utf-8") as fh:
                fh.write(doc)
        kinds = Counter(p["kind"] for p in pages.values())
        log(f"render: done ({', '.join(f'{v} {k}' for k, v in kinds.items())}); menu has {len(self.nav_flat)} entries")
        return len(pages)


# =========================================================================== theme CSS
EXTRA_CSS = """
/* ---- redesign: generic content blocks ---- */
.rd-section { padding-top: clamp(50px, 6vw, 90px); padding-bottom: 0; }
.rd-head { margin-bottom: clamp(26px, 3vw, 44px); }
.rd-head.rd-split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr); gap: clamp(28px, 5vw, 80px); align-items: start; }
.rd-head.rd-split .rd-prose { margin: 0; }
.rd-prose { max-width: 72ch; margin: 0 0 clamp(26px, 3vw, 40px); font-size: clamp(16px, 1.15vw, 18.5px); line-height: 1.6; color: var(--cream-dim); }
.rd-prose p + p { margin-top: 1em; }
.rd-prose a, .rd-list a { color: var(--cream); border-bottom: 1px solid var(--line-strong); }
.rd-prose a:hover, .rd-list a:hover { color: var(--accent); }
.rd-prose strong { color: var(--cream); }
.rd-h3 { font-family: var(--display); font-weight: 500; font-size: clamp(22px, 2vw, 30px); letter-spacing: -0.03em; margin: 34px 0 14px; }
.rd-list { margin: 0 0 32px; padding-left: 1.2em; display: grid; gap: 8px; color: var(--cream-dim); max-width: 72ch; }
.rd-list li::marker { color: var(--accent); }
.rd-grid { margin-bottom: clamp(30px, 4vw, 56px); }
a.item { color: inherit; }
.rd-figure { margin: 0 0 clamp(30px, 4vw, 56px); }
.rd-figure button { display: block; width: 100%; cursor: zoom-in; border-radius: var(--radius); overflow: hidden; }
.rd-figure img { width: 100%; height: auto; }
.rd-figure figcaption { margin-top: 12px; font-size: 14px; color: var(--cream-dim); }
.vgrid, .doclist, .linklist { margin-bottom: clamp(30px, 4vw, 56px); }
.logo img { height: 34px; width: auto; max-width: 180px; object-fit: contain; }
.logo.rd-logo-wide { line-height: 0; }
.logo.rd-logo-wide img { height: 48px; max-width: 220px; filter: drop-shadow(0 1px 6px rgba(0,0,0,.45)); }
.rd-brandmark { margin: clamp(50px, 7vw, 90px) 0 0; }
.rd-brandmark img { width: min(100%, 1100px); height: auto; }
.rd-brandmark img.rd-logo-inv { filter: invert(1) hue-rotate(180deg); }
@media (max-width: 700px) { .logo.rd-logo-wide img { height: 40px; } }
.logo img.rd-logo-inv { filter: invert(1) hue-rotate(180deg); }
.mega.rd-cols-1 { grid-template-columns: 1fr 1fr 1fr 1.15fr; }
.mega.rd-cols-1 .mega-col { grid-column: span 3; columns: 3 200px; column-gap: 26px; }
.mega.rd-cols-1 .mega-col h5 { column-span: all; }
.mega.rd-cols-2 { grid-template-columns: repeat(2, 1fr) 1.15fr; }
.mega.rd-cols-3 { grid-template-columns: repeat(3, 1fr) 1.15fr; }
.mega-col a { break-inside: avoid; }
.rd-foot { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); }
@media (max-width: 900px) { .rd-head.rd-split { grid-template-columns: 1fr; } }
"""


def themed_css(css, th):
    bg, fg, ac = th["bg"], th["fg"], th["accent"]
    dark = lum(bg) < 0.4
    panel = [mix(bg, fg, t) for t in (0.045, 0.075, 0.11)]
    muted = mix(fg, bg, 0.45)
    root = {
        "--bg": hexc(bg), "--panel": hexc(panel[0]), "--panel-2": hexc(panel[1]), "--panel-3": hexc(panel[2]),
        "--cream": hexc(fg), "--cream-dim": f"rgba({rgbs(fg)}, 0.66)", "--muted": hexc(muted), "--accent": hexc(ac),
        "--line": f"rgba({rgbs(fg)}, 0.12)", "--line-strong": f"rgba({rgbs(fg)}, 0.28)",
        "--radius": f"{th['radius']}px", "--radius-lg": f"{round(th['radius'] * 1.45)}px",
        "--display": th["display_stack"], "--body": th["body_stack"],
    }
    for k, v in root.items():
        css = re.sub(rf"({re.escape(k)}\s*:\s*)[^;]+;", lambda m: m.group(1) + v + ";", css, count=1)
    css = re.sub(r"rgba\(\s*236\s*,\s*233\s*,\s*226\s*,", f"rgba({rgbs(fg)},", css)
    for d in ("11,11,11", "8,8,8", "16,17,18", "20,21,22"):
        a, b, c = d.split(",")
        css = re.sub(rf"rgba\(\s*{a}\s*,\s*{b}\s*,\s*{c}\s*,", f"rgba({rgbs(bg)},", css)
    css = css.replace("#141516", hexc(panel[0]))
    if not dark:
        css += "\n.hero-media img, .page-hero .hero-media img { filter: saturate(.9); }\n"
    return th["font_css"] + css + EXTRA_CSS


def make_theme(design, out, work):
    th = analyse_design(design, work) if design else {}
    bg = th.get("bg", (11, 11, 11))
    fg = th.get("fg", (236, 233, 226) if lum(bg) < 0.4 else (20, 20, 20))
    if contrast(fg, bg) < 4.5:
        fg = (236, 233, 226) if lum(bg) < 0.4 else (20, 20, 20)
    ac = th.get("accent", (210, 78, 28))
    if contrast(ac, bg) < 2.2:
        ac = mix(ac, fg, 0.35)
    fontdir = os.path.join(out, "assets", "fonts")
    os.makedirs(fontdir, exist_ok=True)
    font_css, stacks = "", {}
    for role, default, weights in (("display_font", '"Clash Grotesk"', (500, 600)), ("body_font", '"Schibsted Grotesk"', (400, 500, 600, 700))):
        fam = th.get(role)
        got = get_font(fam, weights, fontdir, th.get("font_faces", [])) if fam else []
        if got:
            for w, f in got:
                font_css += f'@font-face {{ font-family: "{fam}"; src: url("../fonts/{f}") format("woff2"); font-weight: {w}; font-style: normal; font-display: swap; }}\n'
            stacks[role] = f'"{fam}", {default}, system-ui, sans-serif'
        else:
            if fam:
                log(f"  font '{fam}' is not on an open font service; using {default} instead")
            stacks[role] = f"{default}, system-ui, sans-serif"
    theme = {"bg": bg, "fg": fg, "accent": ac, "radius": th.get("radius", 22),
             "display_stack": stacks["display_font"], "body_stack": stacks["body_font"], "font_css": font_css,
             "display_font": th.get("display_font"), "body_font": th.get("body_font")}
    log(f"design: background {hexc(bg)}, text {hexc(fg)}, accent {hexc(ac)}, radius {theme['radius']}px, "
        f"display font {th.get('display_font') or 'default'}, body font {th.get('body_font') or 'default'}")
    return theme


# =========================================================================== output, zip, serve
def zip_dir(folder, zpath, root_name):
    os.makedirs(os.path.dirname(os.path.abspath(zpath)), exist_ok=True)
    n = 0
    with zipfile.ZipFile(zpath + ".part", "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for r, _, fs in os.walk(folder):
            for f in sorted(fs):
                p = os.path.join(r, f)
                stored = f.lower().endswith((".jpg", ".jpeg", ".png", ".woff2", ".gif", ".webp"))
                z.write(p, os.path.join(root_name, os.path.relpath(p, folder)), zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED)
                n += 1
    os.replace(zpath + ".part", zpath)
    log(f"zip: {n} files, {os.path.getsize(zpath) / 1e6:.1f} MB")


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve(folder, port):
    handler = functools.partial(QuietHandler, directory=folder)
    for p in range(port, port + 50):
        try:
            httpd = http.server.ThreadingHTTPServer(("127.0.0.1", p), handler)
            break
        except OSError:
            continue
    else:
        log("no free port found; open the folder's index.html directly")
        return
    url = f"http://127.0.0.1:{p}/"
    print(f"\nPreview running at {url}  (press Ctrl+C to stop)\n", flush=True)
    try:
        webbrowser.open(url)
    except Exception:
        pass
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        httpd.server_close()


def ask(prompt):
    try:
        v = input(prompt).strip()
    except EOFError:
        v = ""
    return v


def fix_url(u):
    u = u.strip()
    if u and not re.match(r"https?://", u, re.I):
        u = "https://" + u
    return u


def main():
    ap = argparse.ArgumentParser(description="Redesign every page of a website in the style of another site.")
    ap.add_argument("--design", help="site whose look to use")
    ap.add_argument("--content", help="site whose pages to redesign")
    ap.add_argument("--logo", help="logo file or URL to use")
    ap.add_argument("--out")
    ap.add_argument("--zip")
    ap.add_argument("--max-pages", type=int, default=500)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument("--no-serve", action="store_true")
    ap.add_argument("--no-zip", action="store_true")
    a = ap.parse_args()
    a.design = fix_url(a.design or ask("Site to take the design from (e.g. https://stille.framer.website): "))
    a.content = fix_url(a.content or ask("Site to redesign (e.g. https://www.example.com): "))
    if not a.content:
        sys.exit("A site to redesign is required.")

    dom = host_of(a.content)
    root = os.path.join(os.getcwd(), "redesigns", dom)
    out = os.path.abspath(a.out or os.path.join(root, "site"))
    zpath = os.path.abspath(a.zip or os.path.join(root, f"{dom}-redesign.zip"))
    work = os.path.join(os.getcwd(), "redesigns", ".cache", dom)
    os.makedirs(work, exist_ok=True)
    if os.path.isdir(out):
        shutil.rmtree(out)  # always a clean build; the cache keeps downloads
    shutil.copytree(os.path.join(TEMPLATE, "assets"), os.path.join(out, "assets"))
    t0 = time.time()

    log(f"== design: {a.design or '(default theme)'}")
    theme = make_theme(a.design, out, work)
    css_path = os.path.join(out, "assets", "css", "style.css")
    with open(css_path, encoding="utf-8") as fh:
        css = fh.read()
    with open(css_path, "w", encoding="utf-8") as fh:
        fh.write(themed_css(css, theme))

    log(f"== content: {a.content}")
    pages, alias = crawl(a.content, work, a.max_pages, a.workers, a.refresh)
    if not pages:
        sys.exit("No pages could be loaded from the content site.")
    n = Site(a).build(pages, alias, theme, work, out)

    if not a.no_zip:
        zip_dir(out, zpath, f"{dom}-redesign")
    log(f"finished {n} pages in {time.time() - t0:.0f}s")
    print("\nWebsite folder:", out)
    if not a.no_zip:
        print("Zip file:      ", zpath)
    if not a.no_serve:
        serve(out, a.port)


if __name__ == "__main__":
    main()
