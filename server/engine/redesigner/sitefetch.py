"""Fetching and crawling for the Website cloner (layoutclone.py).

Every address is checked before it is fetched and on every redirect: a page or
a picture must never point the server at its own network (loopback, private
ranges, link-local, the cloud metadata address). Standard library only.
"""
import hashlib
import html
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
import zipfile
from concurrent.futures import ThreadPoolExecutor

UA = {"User-Agent": "Mozilla/5.0 (compatible; DakyX website cloner)"}
PAGE_EXT = {"", ".html", ".htm", ".php", ".asp", ".aspx", ".jsp", ".shtml", ".cfm"}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)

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




def fix_url(u):
    u = u.strip()
    if u and not re.match(r"https?://", u, re.I):
        u = "https://" + u
    return u


