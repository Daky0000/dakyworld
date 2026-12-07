#!/usr/bin/env python3
"""
DakyXTech scraping engine: the Python provider (single file, standard library only).

This is the default provider for the OS's supported scraping workloads. Apify is
kept as the secondary provider; the OS decides when to fall back (see
server/src/services/scraping/providerRouter.ts). This file never calls Apify.

Commands:
  health                                               Report what this engine can do here
  discover   "<query>" "<location>" [--max-results N] [--out FILE.csv] [--no-csv]
                                                       Google Places API (New) business discovery
  contacts   <url> [<url> ...] [--max-pages N]         Emails, phones and social links a business publishes
  links      <url> [--max-pages N]                     Broken-link check across the same site
  screenshot <url> [--out DIR]                         Desktop and mobile screenshots (needs Playwright)
  seo        <url>                                     Basic page-load timings (needs Playwright)
  social     <linkedin|facebook|instagram> <url>       Reports unsupported_or_not_authorised. No scraping.

Every command prints one JSON result:
  {"provider": "python", "engine_version": ..., "status": ..., "retrieved_at": ..., "data": ..., "errors": [...]}
status is one of: success | partial | retryable_failure | blocked | unsupported | permanent_failure

Built-in controls:
  - http/https only; private, loopback, link-local, reserved, CGNAT and cloud
    metadata destinations blocked (SSRF)
  - the connection is made to the address that was checked, so a second DNS
    answer cannot swap in an internal one (DNS rebinding)
  - every redirect hop is re-checked; at most 5 hops
  - robots.txt is read (through the same guarded fetch) before a site is fetched
  - per-domain delay, response size cap, bounded decompression
  - 401, 403, 429 and bot challenges are reported as "blocked" and never retried
  - transient failures are retried a bounded number of times with backoff and jitter
  - no CAPTCHA, login or access-control bypass; no proxies

Why the standard library only: the OS runs this inside its existing Railway
containers, which have Python but no pip. Playwright stays optional.
"""

import argparse
import csv
import http.client
import ipaddress
import json
import os
import random
import re
import socket
import ssl
import sys
import time
import zlib
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib import robotparser
from urllib.parse import urljoin, urlparse, urlunparse

try:
    from playwright.sync_api import sync_playwright
except ImportError:  # optional: only screenshot and seo need it
    sync_playwright = None

ENGINE_VERSION = "1.1.0"

# ---- Settings ----------------------------------------------------------------
USER_AGENT = os.environ.get("DAKYX_ENGINE_USER_AGENT") or "DakyXTechEngine/1.1 (+https://dakyx.com)"
TIMEOUT = 10
MAX_BYTES = 2_000_000
MAX_REDIRECTS = 5
DOMAIN_DELAY = float(os.environ.get("DAKYX_ENGINE_DOMAIN_DELAY", "1.0"))
TRANSIENT_ATTEMPTS = 2       # one retry for a connection error or a 5xx
MAX_LINKS_TO_CHECK = 300
MAX_CONTACT_URLS = 40
PLACES_HOST = "places.googleapis.com"
PLACES_PATH = "/v1/places:searchText"
PLACES_PAGE_SIZE = 20
PLACES_MAX_RESULTS = 60
CONTACT_PATHS = ["", "/contact", "/contact-us", "/about", "/about-us"]
SOCIAL_PLATFORMS = {"linkedin", "facebook", "instagram"}
BLOCK_REASONS = {"robots_disallowed", "private_address_blocked", "http_401", "http_403", "http_429",
                 "challenge_detected"}
PERMANENT_REASONS = {"invalid_url_scheme", "dns_failed", "missing_api_key", "unknown_platform"}
BLOCKED_HOSTNAMES = {"localhost", "metadata.google.internal", "metadata", "instance-data"}

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
MAILTO_RE = re.compile(r"mailto:([^\"'?\s<>]+)", re.IGNORECASE)
TEL_RE = re.compile(r"href=[\"']tel:([^\"']+)[\"']", re.IGNORECASE)
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
CHALLENGE_RE = re.compile(r"just a moment\.\.\.|attention required!|checking your browser|captcha|verify you are human",
                          re.IGNORECASE)
# Numbers written in the page text rather than linked. Only two shapes, both
# hard to hit by accident: an international number with its +, and a Ghanaian
# local number (0 + network digit + 8). Anything looser reads prices, dates and
# version numbers as phones. These are reported as uncertain, as the Apify
# contact actor does, and only used when no tel: link exists.
TEXT_PHONE_RE = re.compile(r"(?<![\w+])(\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,4})(?![\w])"
                           r"|(?<![\w])(0[235]\d[\s.-]?\d{3}[\s.-]?\d{4})(?![\w])")
SCRIPT_STYLE_RE = re.compile(r"<(script|style|noscript)[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
TAG_RE = re.compile(r"<[^>]+>")
CONTACT_LINK_RE = re.compile(r"contact|about|reach|touch|location|find-us|support|impressum", re.IGNORECASE)
SKIP_LINK_ENDINGS = (".pdf", ".jpg", ".jpeg", ".png", ".gif", ".svg", ".zip", ".css", ".js")
IGNORED_EMAIL_ENDINGS = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp")
IGNORED_EMAIL_DOMAINS = {"example.com", "domain.com", "yourdomain.com", "sentry.io", "wixpress.com",
                         "sentry.wixpress.com", "wordpress.org", "schema.org"}
SOCIAL_PATTERNS = {
    "linkedIns": re.compile(r"linkedin\.com/(company|school|showcase)/", re.IGNORECASE),
    "facebooks": re.compile(r"facebook\.com/(?!sharer|share|dialog|plugins|tr\b)", re.IGNORECASE),
    "instagrams": re.compile(r"instagram\.com/(?!p/|reel/|explore/)", re.IGNORECASE),
    "twitters": re.compile(r"(twitter\.com|x\.com)/(?!intent|share|home)", re.IGNORECASE),
    "youtubes": re.compile(r"youtube\.com/(channel|c|user|@)", re.IGNORECASE),
}

_last_hit: dict[str, float] = {}
_robots: dict[str, robotparser.RobotFileParser] = {}


# ---- Results -----------------------------------------------------------------
def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def result(status: str, data=None, errors=None) -> dict:
    return {
        "provider": "python",
        "engine_version": ENGINE_VERSION,
        "status": status,
        "retrieved_at": now(),
        "data": data or {},
        "errors": errors or [],
    }


def failure_status(errors: list[dict]) -> str:
    reasons = {str(e.get("reason", "")) for e in errors}
    if reasons & BLOCK_REASONS:
        return "blocked"
    if reasons & PERMANENT_REASONS:
        return "permanent_failure"
    return "retryable_failure"


def normalise_site(url: str) -> str:
    url = url.strip().strip("<>()[]\"'").rstrip(",;:!?")
    return url if url.lower().startswith(("http://", "https://")) else "https://" + url.lstrip("/")


def safe_name(text: str) -> str:
    return "".join(c if c.isalnum() else "_" for c in text).strip("_").lower()


# ---- SSRF guard ----------------------------------------------------------------
def _loopback_allowed() -> bool:
    # For the committed checks only, which serve a fixture on 127.0.0.1. The OS
    # never forwards this variable (see pythonEngine.ts) and it opens loopback only,
    # never private ranges or the metadata address.
    return os.environ.get("DAKYX_ENGINE_ALLOW_LOOPBACK") == "1"


def ip_is_public(ip: ipaddress._BaseAddress) -> bool:
    if ip.version == 6 and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip.is_loopback and _loopback_allowed():
        return True
    return ip.is_global and not ip.is_multicast


def resolve_public(url: str) -> tuple[bool, str, str | None]:
    """
    SSRF guard. Returns (ok, reason, ip). The ip is the one the caller must
    connect to: resolving again at connect time is what DNS rebinding exploits.
    """
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False, "invalid_url_scheme", None
    host = parsed.hostname.lower().rstrip(".")
    if host in BLOCKED_HOSTNAMES or host.endswith((".internal", ".local", ".localhost")):
        if not (_loopback_allowed() and host == "localhost"):
            return False, "private_address_blocked", None
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return False, "invalid_url_scheme", None
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError):
        return False, "dns_failed", None
    chosen = None
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            return False, "dns_failed", None
        # Every answer must be public, not just the first: a resolver that mixes
        # one public and one private record is the rebinding shape.
        if not ip_is_public(ip):
            return False, "private_address_blocked", None
        if chosen is None:
            chosen = str(ip)
    if chosen is None:
        return False, "dns_failed", None
    return True, "", chosen


def check_url(url: str) -> tuple[bool, str]:
    ok, reason, _ = resolve_public(url)
    return ok, reason


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self):
        self.sock = socket.create_connection((self._ip, self.port), self.timeout)


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, port, ip, timeout, context):
        super().__init__(host, port, timeout=timeout, context=context)
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        # SNI and certificate verification still use the hostname.
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


_tls_context: ssl.SSLContext | None = None


def tls_context() -> ssl.SSLContext:
    """
    Certificates are always verified. The trust store is the system's, plus a
    bundle named by DAKYX_ENGINE_CA_FILE when one is given: the OS writes Node's
    own Mozilla root list there, because a Nix-built Python and a Windows Python
    (whose roots arrive lazily) can both start with an incomplete store.
    """
    global _tls_context
    if _tls_context is None:
        ctx = ssl.create_default_context()
        extra = os.environ.get("DAKYX_ENGINE_CA_FILE")
        if extra and os.path.isfile(extra):
            ctx.load_verify_locations(cafile=extra)
        _tls_context = ctx
    return _tls_context


def _read_capped(resp: http.client.HTTPResponse) -> bytes:
    chunks, size = [], 0
    while size < MAX_BYTES:
        chunk = resp.read(min(65536, MAX_BYTES - size))
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    raw = b"".join(chunks)
    encoding = (resp.getheader("Content-Encoding") or "").lower()
    if encoding in ("gzip", "deflate"):
        # We ask for identity; a server that compresses anyway is decompressed
        # with a hard ceiling, so a small bomb cannot become a large allocation.
        try:
            wbits = 16 + zlib.MAX_WBITS if encoding == "gzip" else zlib.MAX_WBITS
            raw = zlib.decompressobj(wbits).decompress(raw, MAX_BYTES)
        except zlib.error:
            return b""
    return raw


def _one_request(method: str, url: str, ip: str) -> tuple[int, dict, bytes]:
    parsed = urlparse(url)
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if parsed.scheme == "https":
        conn = _PinnedHTTPS(parsed.hostname, port, ip, TIMEOUT, tls_context())
    else:
        conn = _PinnedHTTP(parsed.hostname, port, ip, TIMEOUT)
    path = urlunparse(("", "", parsed.path or "/", parsed.params, parsed.query, ""))
    try:
        conn.request(method, path, headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
            "Accept-Encoding": "identity",
            "Connection": "close",
        })
        resp = conn.getresponse()
        headers = {k.lower(): v for k, v in resp.getheaders()}
        body = b"" if method == "HEAD" or resp.status in (301, 302, 303, 307, 308) else _read_capped(resp)
        return resp.status, headers, body
    finally:
        conn.close()


def polite_wait(url: str) -> None:
    host = urlparse(url).hostname or ""
    wait = DOMAIN_DELAY - (time.time() - _last_hit.get(host, 0.0))
    if wait > 0:
        time.sleep(wait)
    _last_hit[host] = time.time()


def _request(method: str, url: str, *, robots: bool = True) -> tuple[int | None, dict, bytes, str, str]:
    """
    Guarded request with redirects followed by hand. Returns
    (status, headers, body, final_url, error_reason); error_reason is "" on success.
    """
    for _ in range(MAX_REDIRECTS + 1):
        ok, reason, ip = resolve_public(url)
        if not ok:
            return None, {}, b"", url, reason
        if robots and not allowed_by_robots(url):
            return None, {}, b"", url, "robots_disallowed"
        status = headers = body = None
        last_error = ""
        for attempt in range(TRANSIENT_ATTEMPTS):
            polite_wait(url)
            try:
                status, headers, body = _one_request(method, url, ip)
            except ssl.SSLError as e:
                return None, {}, b"", url, f"tls_failed: {type(e).__name__}"
            except (OSError, http.client.HTTPException) as e:
                last_error = f"request_failed: {type(e).__name__}"
                status = None
            if status is not None and status < 500:
                break
            if attempt + 1 < TRANSIENT_ATTEMPTS:
                time.sleep(min(4.0, 0.5 * (2 ** attempt)) + random.uniform(0, 0.4))
        if status is None:
            return None, {}, b"", url, last_error or "request_failed"
        if status in (301, 302, 303, 307, 308):
            location = headers.get("location")
            if not location:
                return status, headers, b"", url, "redirect_without_location"
            url = urljoin(url, location)  # the loop re-checks the new hop
            if status == 303:
                method = "GET"
            continue
        if status >= 400:
            return status, headers, body, url, f"http_{status}"
        return status, headers, body, url, ""
    return None, {}, b"", url, "too_many_redirects"


def allowed_by_robots(url: str) -> bool:
    parsed = urlparse(url)
    base = f"{parsed.scheme}://{parsed.netloc}"
    if base not in _robots:
        rp = robotparser.RobotFileParser()
        status, _, body, _, err = _request("GET", base + "/robots.txt", robots=False)
        if status in (401, 403):
            rp.disallow_all = True
        elif status == 200 and not err:
            rp.parse(body.decode("utf-8", errors="replace").splitlines())
        else:
            rp.parse([])
        _robots[base] = rp
    return _robots[base].can_fetch(USER_AGENT, url)


def fetch(url: str) -> tuple[int | None, str, str, str]:
    """Fetch an HTML page safely. Returns (status_code, text, final_url, error_reason)."""
    status, headers, body, final, err = _request("GET", url)
    if err:
        return status, "", final, err
    ctype = headers.get("content-type", "")
    if ctype and "html" not in ctype.lower() and "xml" not in ctype.lower():
        return status, "", final, "not_html"
    charset = "utf-8"
    m = re.search(r"charset=([\w-]+)", ctype, re.IGNORECASE)
    if m:
        charset = m.group(1)
    try:
        text = body.decode(charset, errors="replace")
    except LookupError:
        text = body.decode("utf-8", errors="replace")
    title = TITLE_RE.search(text[:20000])
    if title and CHALLENGE_RE.search(title.group(1)):
        return status, "", final, "challenge_detected"
    return status, text, final, ""


def check_link(target: str) -> str:
    """Return "" if the link is fine, otherwise a reason. HEAD, then GET if the server rejects HEAD."""
    status, _, _, _, err = _request("HEAD", target)
    if status in (403, 405, 501):
        _, _, _, _, err = _request("GET", target)
    return err


# ---- Parsing -------------------------------------------------------------------
def clean_email(raw: str) -> str | None:
    email = raw.strip().lower().rstrip(".")
    if not EMAIL_RE.fullmatch(email) or email.endswith(IGNORED_EMAIL_ENDINGS):
        return None
    if email.split("@", 1)[1] in IGNORED_EMAIL_DOMAINS:
        return None
    return email


def clean_phone(raw: str) -> str | None:
    phone = re.sub(r"[^\d+()\-.\s]", "", raw).strip()
    digits = re.sub(r"\D", "", phone)
    return phone if 7 <= len(digits) <= 15 else None


class _LinkParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hrefs: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            for key, value in attrs:
                if key == "href" and value:
                    self.hrefs.append(value.strip())


def _site_root(url: str) -> str:
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc}"


# ---- Commands ----------------------------------------------------------------
def cmd_health() -> dict:
    return result("success", {
        "python": sys.version.split()[0],
        "engine_version": ENGINE_VERSION,
        "playwright": sync_playwright is not None,
        "places_api_key": bool(os.environ.get("GOOGLE_MAPS_API_KEY")),
        "discovery_sources": ["osm"] + (["places"] if os.environ.get("GOOGLE_MAPS_API_KEY") else []),
        "commands": ["discover", "contacts", "links", "screenshot", "seo", "social", "health"],
    })


def _post_places(api_key: str, fields: str, body: dict) -> tuple[int | None, dict | str]:
    conn = http.client.HTTPSConnection(PLACES_HOST, 443, timeout=30, context=tls_context())
    try:
        conn.request("POST", PLACES_PATH, body=json.dumps(body), headers={
            "Content-Type": "application/json", "X-Goog-Api-Key": api_key, "X-Goog-FieldMask": fields,
            "User-Agent": USER_AGENT,
        })
        resp = conn.getresponse()
        raw = resp.read(MAX_BYTES).decode("utf-8", errors="replace")
        try:
            return resp.status, json.loads(raw)
        except ValueError:
            return resp.status, raw
    finally:
        conn.close()


def cmd_discover(query: str, location: str, out: str | None, max_results: int, write_csv: bool) -> dict:
    api_key = os.environ.get("GOOGLE_MAPS_API_KEY")
    if not api_key:
        return result("permanent_failure", errors=[{"reason": "missing_api_key",
                      "detail": "Set GOOGLE_MAPS_API_KEY in your environment."}])
    max_results = max(1, min(max_results, PLACES_MAX_RESULTS))
    fields = ",".join([
        "places.id", "places.displayName", "places.formattedAddress", "places.addressComponents",
        "places.nationalPhoneNumber", "places.internationalPhoneNumber", "places.websiteUri", "places.rating",
        "places.userRatingCount", "places.businessStatus", "places.primaryTypeDisplayName",
        "places.googleMapsUri", "nextPageToken",
    ])
    body = {"textQuery": f"{query} in {location}" if location else query,
            "pageSize": min(PLACES_PAGE_SIZE, max_results), "languageCode": "en"}

    places: list[dict] = []
    for attempt in range(6):  # 3 pages at most, plus a retry for a transient error
        if len(places) >= max_results:
            break
        try:
            status, data = _post_places(api_key, fields, body)
        except (OSError, http.client.HTTPException) as e:
            if attempt < 1:
                time.sleep(1 + random.uniform(0, 0.5))
                continue
            return result("retryable_failure", errors=[{"reason": f"request_failed: {type(e).__name__}"}])
        if status != 200 or not isinstance(data, dict):
            detail = json.dumps(data)[:300] if isinstance(data, dict) else str(data)[:300]
            if status == 429:
                return result("retryable_failure", errors=[{"reason": "http_429", "detail": detail}])
            kind = "permanent_failure" if status in (400, 401, 403, 404) else "retryable_failure"
            # A 403 here is our key being refused by Google, not a site denying
            # access, so it is a configuration fault rather than "blocked".
            return result(kind, errors=[{"reason": f"places_http_{status}", "detail": detail}])
        places.extend(data.get("places", []))
        token = data.get("nextPageToken")
        if not token:
            break
        body["pageToken"] = token
        time.sleep(2)  # next-page tokens need a moment to become valid

    rows = []
    for p in places[:max_results]:
        comps = {t: c.get("shortText") or c.get("longText") for c in p.get("addressComponents", []) or []
                 for t in c.get("types", [])}
        status_text = p.get("businessStatus", "")
        rows.append({
            "name": p.get("displayName", {}).get("text", ""),
            "address": p.get("formattedAddress", ""),
            "city": comps.get("locality") or comps.get("postal_town") or "",
            "region": comps.get("administrative_area_level_1") or "",
            "country_code": comps.get("country") or "",
            "website": p.get("websiteUri", ""),
            "phone": p.get("internationalPhoneNumber") or p.get("nationalPhoneNumber", ""),
            "category": p.get("primaryTypeDisplayName", {}).get("text", ""),
            "rating": p.get("rating", ""),
            "review_count": p.get("userRatingCount", ""),
            "status": status_text,
            "permanently_closed": status_text == "CLOSED_PERMANENTLY",
            "temporarily_closed": status_text == "CLOSED_TEMPORARILY",
            "google_maps_url": p.get("googleMapsUri", ""),
            "place_id": p.get("id", ""),
        })

    data_out = {"query": query, "location": location, "count": len(rows), "places": rows,
                "source": "google_places_api"}
    if write_csv:
        out_path = out or f"discover_{safe_name(query)}_{safe_name(location)}_{datetime.now():%Y%m%d_%H%M%S}.csv"
        with open(out_path, "w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0].keys()) if rows else ["name"])
            writer.writeheader()
            writer.writerows(rows)
        data_out["csv"] = os.path.abspath(out_path)
    return result("success", data_out)


# ---- OpenStreetMap discovery (free, no key) -------------------------------------
NOMINATIM_HOST = "nominatim.openstreetmap.org"
# The main instance and two public mirrors. The main one is often at capacity
# (429/502) and recovers within seconds; the mirrors sometimes answer 200 with
# an error page instead of data. So the main one is asked again between them.
OVERPASS_HOSTS = ["overpass-api.de", "overpass.private.coffee", "overpass-api.de",
                  "overpass.kumi.systems", "overpass-api.de"]
# Plain-language trades mapped to OpenStreetMap tags. Anything not listed is
# searched by name across business-like objects instead.
OSM_TRADES: dict[str, list[str]] = {
    "dentist": ['amenity=dentist', 'healthcare=dentist'],
    "dental": ['amenity=dentist', 'healthcare=dentist'],
    "clinic": ['amenity=clinic', 'healthcare=clinic', 'amenity=doctors'],
    "doctor": ['amenity=doctors', 'healthcare=doctor'],
    "hospital": ['amenity=hospital'],
    "pharmacy": ['amenity=pharmacy', 'healthcare=pharmacy'],
    "optician": ['shop=optician'],
    "physiotherap": ['healthcare=physiotherapist'],
    "veterinar": ['amenity=veterinary'],
    "lab": ['healthcare=laboratory'],
    "restaurant": ['amenity=restaurant'],
    "cafe": ['amenity=cafe'],
    "bar": ['amenity=bar', 'amenity=pub'],
    "fast food": ['amenity=fast_food'],
    "bakery": ['shop=bakery'],
    "hotel": ['tourism=hotel'],
    "guest house": ['tourism=guest_house'],
    "lodge": ['tourism=guest_house', 'tourism=hotel'],
    "school": ['amenity=school'],
    "college": ['amenity=college'],
    "university": ['amenity=university'],
    "kindergarten": ['amenity=kindergarten'],
    "driving school": ['amenity=driving_school'],
    "gym": ['leisure=fitness_centre'],
    "fitness": ['leisure=fitness_centre'],
    "spa": ['leisure=spa', 'shop=beauty'],
    "salon": ['shop=hairdresser', 'shop=beauty'],
    "barber": ['shop=hairdresser'],
    "beauty": ['shop=beauty', 'shop=cosmetics'],
    "lawyer": ['office=lawyer'],
    "law firm": ['office=lawyer'],
    "accountant": ['office=accountant'],
    "accounting": ['office=accountant'],
    "insurance": ['office=insurance'],
    "estate agent": ['office=estate_agent'],
    "real estate": ['office=estate_agent'],
    "architect": ['office=architect'],
    "consult": ['office=consulting'],
    "travel agen": ['shop=travel_agency', 'office=travel_agent'],
    "logistic": ['office=logistics'],
    "courier": ['office=courier', 'amenity=courier'],
    "ngo": ['office=ngo'],
    "it ": ['office=it'],
    "software": ['office=it', 'office=company'],
    "plumb": ['craft=plumber'],
    "electrician": ['craft=electrician'],
    "carpenter": ['craft=carpenter'],
    "tailor": ['craft=tailor', 'shop=tailor'],
    "printing": ['craft=printer', 'shop=copyshop'],
    "car repair": ['shop=car_repair'],
    "mechanic": ['shop=car_repair'],
    "car dealer": ['shop=car'],
    "car wash": ['amenity=car_wash'],
    "fuel": ['amenity=fuel'],
    "supermarket": ['shop=supermarket'],
    "hardware": ['shop=hardware', 'shop=doityourself'],
    "furniture": ['shop=furniture'],
    "electronics": ['shop=electronics', 'shop=mobile_phone'],
    "phone shop": ['shop=mobile_phone'],
    "clothes": ['shop=clothes'],
    "fashion": ['shop=clothes', 'shop=boutique'],
    "boutique": ['shop=boutique'],
    "shoe": ['shop=shoes'],
    "jewel": ['shop=jewelry'],
    "florist": ['shop=florist'],
    "event": ['amenity=events_venue', 'amenity=conference_centre'],
    "church": ['amenity=place_of_worship'],
    "bank": ['amenity=bank'],
    "microfinance": ['amenity=bank', 'office=financial'],
    "photograph": ['shop=photo', 'craft=photographer'],
    "car rental": ['amenity=car_rental'],
    "laundry": ['shop=laundry', 'shop=dry_cleaning'],
    "construction": ['office=construction_company', 'craft=builder'],
    "web design": ['office=it', 'office=advertising_agency'],
    "web develop": ['office=it'],
    "digital agenc": ['office=advertising_agency', 'office=it'],
    "marketing": ['office=advertising_agency', 'office=marketing'],
    "advertis": ['office=advertising_agency'],
    "branding": ['office=advertising_agency', 'craft=signmaker'],
    "recruit": ['office=employment_agency'],
    "telecom": ['office=telecommunication'],
    "shipping": ['office=logistics', 'office=courier'],
    # The ten target markets (src/services/targetMarkets.ts). Each search term
    # those markets rotate through should land on a tag here, because a name
    # search only finds businesses that put the trade in their name.
    "engineer": ['office=engineer'],
    "contractor": ['craft=builder', 'office=construction_company'],
    "tax advis": ['office=tax_advisor'],
    "bookkeep": ['office=accountant'],
    "manufactur": ['man_made=works', 'industrial=factory'],
    "fabricat": ['craft=metal_construction', 'man_made=works'],
    "freight": ['office=logistics'],
    "haulage": ['office=logistics'],
    "trucking": ['office=logistics'],
    "wholesale": ['shop=wholesale'],
    "distribut": ['shop=wholesale', 'office=logistics'],
    "merchant": ['shop=trade', 'shop=wholesale'],
    "letting": ['office=estate_agent'],
    "property manag": ['office=property_management', 'office=estate_agent'],
    "staffing": ['office=employment_agency'],
    "employment agen": ['office=employment_agency'],
    "training": ['amenity=training', 'office=educational_institution', 'amenity=college'],
    "language school": ['amenity=language_school'],
}
# Words that say nothing about the trade, dropped before a name search.
GENERIC_WORDS = {"agency", "agencies", "company", "companies", "services", "service", "business",
                 "businesses", "ltd", "limited", "shop", "shops", "store", "stores", "firm", "firms",
                 "the", "and", "of", "in", "near", "best", "top", "local"}
BUSINESS_KEYS = ["shop", "amenity", "office", "craft", "healthcare", "tourism", "leisure"]


def _https_json(host: str, method: str, path: str, body: bytes | None = None,
                headers: dict | None = None, timeout: int = 60) -> tuple[int, object]:
    conn = http.client.HTTPSConnection(host, 443, timeout=timeout, context=tls_context())
    try:
        conn.request(method, path, body=body, headers={"User-Agent": USER_AGENT, "Accept": "application/json",
                                                      **(headers or {})})
        resp = conn.getresponse()
        raw = resp.read(8 * MAX_BYTES).decode("utf-8", errors="replace")
        try:
            return resp.status, json.loads(raw)
        except ValueError:
            return resp.status, raw[:300]
    finally:
        conn.close()


def osm_filters(query: str) -> tuple[list[str], str]:
    """Tag filters for a trade, and how they were chosen ("tags" or "name")."""
    q = f" {query.lower().strip()} "
    found: list[str] = []
    for word, tags in OSM_TRADES.items():
        if word in q or (word.endswith("s") is False and f"{word}s" in q):
            for tag in tags:
                if tag not in found:
                    found.append(tag)
    if found:
        return found, "tags"
    words = [w for w in re.sub(r"[^\w\s-]", " ", query.lower()).split() if w not in GENERIC_WORDS]
    term = " ".join(words)[:60] or re.sub(r"[^\w\s-]", "", query.strip())[:60] or query[:60]
    return [f'{k}~"{term}",i' for k in ("name",)], "name"


def _osm_area(location: str) -> tuple[str | None, dict | None, str]:
    """Overpass area clause for a place name, via Nominatim. Returns (clause, place, error)."""
    from urllib.parse import urlencode
    path = "/search?" + urlencode({"q": location, "format": "jsonv2", "limit": 1, "addressdetails": 0})
    try:
        status, data = _https_json(NOMINATIM_HOST, "GET", path, timeout=30)
    except (OSError, http.client.HTTPException) as e:
        return None, None, f"request_failed: {type(e).__name__}"
    if status != 200 or not isinstance(data, list):
        return None, None, f"nominatim_http_{status}"
    if not data:
        return None, None, "location_not_found"
    place = data[0]
    osm_type, osm_id = place.get("osm_type"), int(place.get("osm_id", 0))
    if osm_type == "relation":
        return f"area(id:{3600000000 + osm_id})->.a;", place, ""
    if osm_type == "way":
        return f"area(id:{2400000000 + osm_id})->.a;", place, ""
    # A town mapped as a single point: search a radius round it instead.
    return f"__around__:{place.get('lat')},{place.get('lon')}", place, ""


def cmd_discover_osm(query: str, location: str, max_results: int) -> dict:
    max_results = max(1, min(max_results, PLACES_MAX_RESULTS))
    area, place, err = _osm_area(location) if location else (None, None, "location_missing")
    if err:
        kind = "permanent_failure" if err in ("location_not_found", "location_missing") else "retryable_failure"
        return result(kind, errors=[{"reason": err, "detail": f"Could not place {location!r} on the map."}])
    filters, how = osm_filters(query)
    if area.startswith("__around__:"):
        latlon = area.split(":", 1)[1]
        scope, prelude = f"(around:12000,{latlon})", ""
    else:
        scope, prelude = "(area.a)", area
    parts = []
    for f in filters:
        if how == "name":
            for key in BUSINESS_KEYS:
                parts.append(f'nwr[{key}][{f}]{scope};')
        else:
            k, v = f.split("=", 1)
            parts.append(f'nwr["{k}"="{v}"]["name"]{scope};')
    ql = f"[out:json][timeout:55];{prelude}({''.join(parts)});out center tags {max_results * 4};"
    body = ("data=" + __import__("urllib.parse").parse.quote(ql)).encode()
    status, data = None, None
    for attempt, host in enumerate(OVERPASS_HOSTS):
        try:
            status, data = _https_json(host, "POST", "/api/interpreter", body=body,
                                       headers={"Content-Type": "application/x-www-form-urlencoded"}, timeout=70)
        except (OSError, http.client.HTTPException) as e:
            status, data = None, f"request_failed: {type(e).__name__}"
        if status == 200 and isinstance(data, dict) and "runtime error" not in str(data.get("remark", "")):
            break
        if isinstance(data, dict):
            status, data = 503, str(data.get("remark", ""))[:200]
        if attempt == len(OVERPASS_HOSTS) - 1:
            break
        time.sleep(min(10.0, 2.0 * (2 ** attempt)) + random.uniform(0, 0.5))
    if status is None:
        return result("retryable_failure", errors=[{"reason": str(data)}])
    if status == 429 or status >= 500 or not isinstance(data, dict):
        return result("retryable_failure", errors=[{"reason": f"overpass_http_{status}", "detail": str(data)[:200]}])
    if status != 200:
        return result("permanent_failure", errors=[{"reason": f"overpass_http_{status}", "detail": str(data)[:200]}])

    rows, seen = [], set()
    for el in data.get("elements", []):
        tags = el.get("tags", {})
        name = tags.get("name", "").strip()
        if not name:
            continue
        key = (name.lower(), tags.get("addr:street", "").lower())
        if key in seen:
            continue
        seen.add(key)
        street = " ".join(x for x in [tags.get("addr:housenumber", ""), tags.get("addr:street", "")] if x).strip()
        city = tags.get("addr:city", "")
        category = next((tags[k].replace("_", " ") for k in BUSINESS_KEYS if tags.get(k)), "")
        website = tags.get("website") or tags.get("contact:website") or tags.get("url") or ""
        phone = (tags.get("phone") or tags.get("contact:phone") or tags.get("contact:mobile") or "").split(";")[0].strip()
        email = (tags.get("email") or tags.get("contact:email") or "").split(";")[0].strip().lower()
        rows.append({
            "name": name,
            "address": ", ".join(x for x in [street, city] if x),
            "city": city,
            "region": tags.get("addr:state", ""),
            "country_code": (tags.get("addr:country") or "").upper(),
            "website": website if website.startswith(("http://", "https://")) or not website else "https://" + website,
            "phone": phone,
            "email": email if clean_email(email) else "",
            "category": category,
            "rating": "",
            "review_count": "",
            "status": "OPERATIONAL" if not tags.get("disused") else "CLOSED_PERMANENTLY",
            "permanently_closed": bool(tags.get("disused")),
            "temporarily_closed": False,
            "google_maps_url": f"https://www.openstreetmap.org/{el.get('type')}/{el.get('id')}",
            "place_id": f"osm:{el.get('type')}/{el.get('id')}",
        })
    # The ones a person can actually be reached through come first.
    rows.sort(key=lambda r: (not r["website"], not r["phone"], not r["email"]))
    rows = rows[:max_results]
    return result("success", {
        "query": query, "location": location, "count": len(rows), "places": rows,
        "source": "openstreetmap", "matched_by": how, "filters": filters,
        "resolved_location": (place or {}).get("display_name", location),
        "attribution": "© OpenStreetMap contributors (ODbL)",
    })


def cmd_discover_any(query: str, location: str, out: str | None, max_results: int, write_csv: bool,
                     source: str) -> dict:
    """auto: Google Places when a key is set, otherwise OpenStreetMap."""
    use = source
    if source == "auto":
        use = "places" if os.environ.get("GOOGLE_MAPS_API_KEY") else "osm"
    if use == "osm":
        res = cmd_discover_osm(query, location, max_results)
        if write_csv and res["status"] == "success":
            rows = res["data"]["places"]
            out_path = out or f"discover_{safe_name(query)}_{safe_name(location)}_{datetime.now():%Y%m%d_%H%M%S}.csv"
            with open(out_path, "w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=list(rows[0].keys()) if rows else ["name"])
                writer.writeheader()
                writer.writerows(rows)
            res["data"]["csv"] = os.path.abspath(out_path)
        return res
    return cmd_discover(query, location, out, max_results, write_csv)


def _contacts_one(url: str, max_pages: int) -> dict:
    base = normalise_site(url)
    emails: list[str] = []
    phones: list[str] = []
    phones_uncertain: list[str] = []
    socials: dict[str, list[str]] = {k: [] for k in SOCIAL_PATTERNS}
    checked: list[str] = []
    errors: list[dict] = []
    title = ""

    root = _site_root(base)
    host_of = lambda u: (urlparse(u).hostname or "").lower().removeprefix("www.")
    site_host = host_of(base)
    # The home page first, then whatever contact or about page it links to,
    # then the conventional paths. The linked page is where a site that does
    # not use /contact keeps its address, so it outranks the guesses.
    queue: list[str] = [base]
    guesses = [urljoin(root + "/", p.lstrip("/")) for p in CONTACT_PATHS if p]
    attempted: set[str] = set()
    attempts = 0
    while queue and attempts < max(1, max_pages):
        page = queue.pop(0)
        if page in attempted or page in checked:
            continue
        attempted.add(page)
        attempts += 1
        is_home = page == base
        _, html, final, err = fetch(page)
        if is_home and not err:
            queue.extend(guesses)
        if err:
            if err not in ("http_404", "http_410", "not_html"):  # a missing /contact page is normal
                errors.append({"url": page, "reason": err})
            # A home page that is blocked means the whole site is: do not walk
            # the other paths into the same wall.
            if is_home and err in BLOCK_REASONS:
                break
            if is_home:
                queue.extend(guesses)
            continue
        checked.append(final)
        if not title:
            m = TITLE_RE.search(html[:20000])
            title = re.sub(r"\s+", " ", m.group(1)).strip()[:200] if m else ""
        for raw in MAILTO_RE.findall(html) + EMAIL_RE.findall(html):
            email = clean_email(raw)
            if email and email not in emails:
                emails.append(email)
        for raw in TEL_RE.findall(html):
            phone = clean_phone(raw)
            if phone and phone not in phones:
                phones.append(phone)
        text = TAG_RE.sub(" ", SCRIPT_STYLE_RE.sub(" ", html))
        for match in TEXT_PHONE_RE.finditer(text):
            phone = clean_phone(match.group(1) or match.group(2) or "")
            if phone and phone not in phones and phone not in phones_uncertain and len(phones_uncertain) < 10:
                phones_uncertain.append(phone)
        parser = _LinkParser()
        try:
            parser.feed(html)
        except Exception:  # malformed markup must not lose what was already found
            pass
        linked: list[str] = []
        for href in parser.hrefs:
            for key, pattern in SOCIAL_PATTERNS.items():
                if pattern.search(href) and href.startswith(("http://", "https://")) and href not in socials[key]:
                    socials[key].append(href[:300])
            if is_home and len(linked) < 3:
                target = urljoin(final, href).split("#")[0]
                if (host_of(target) == site_host and CONTACT_LINK_RE.search(urlparse(target).path)
                        and not urlparse(target).path.lower().endswith(SKIP_LINK_ENDINGS)
                        and target not in linked and target not in attempted):
                    linked.append(target)
        if linked:
            queue[:0] = linked
        if emails and phones and len(checked) >= 2:
            break

    if checked:
        status = "success" if not errors else "partial"
    else:
        status = failure_status(errors) if errors else "retryable_failure"
    host = (urlparse(base).hostname or "").lower()
    return {
        "url": base,
        "status": status,
        "domain": host[4:] if host.startswith("www.") else host,
        "title": title,
        "emails": emails,
        "phones": phones,
        "phones_uncertain": [p for p in phones_uncertain if p not in phones],
        **socials,
        "pages_checked": checked,
        "email_verified": False,  # syntax match only; never claimed as deliverable
        "errors": errors,
    }


def cmd_contacts(urls: list[str], max_pages: int) -> dict:
    urls = urls[:MAX_CONTACT_URLS]
    sites = [_contacts_one(u, max_pages) for u in urls]
    statuses = {s["status"] for s in sites}
    if statuses <= {"success"}:
        status = "success"
    elif statuses & {"success", "partial"}:
        status = "partial"
    else:
        status = failure_status([e for s in sites for e in s["errors"]]) if any(s["errors"] for s in sites) \
            else "retryable_failure"
    errors = [dict(e, site=s["url"]) for s in sites for e in s["errors"]]
    if len(urls) == 1:
        # The single-site shape the original script printed, kept for CLI users.
        only = dict(sites[0])
        return result(status, {**only, "sites": sites}, errors)
    return result(status, {"sites": sites}, errors)


def cmd_links(url: str, max_pages: int) -> dict:
    base = normalise_site(url)
    host = urlparse(base).hostname
    queue, visited, found, errors = [base], set(), set(), []
    pages_ok = 0

    while queue and len(visited) < max_pages:
        page = queue.pop(0)
        if page in visited:
            continue
        visited.add(page)
        _, html, final, err = fetch(page)
        if err:
            errors.append({"url": page, "reason": err})
            continue
        pages_ok += 1
        parser = _LinkParser()
        try:
            parser.feed(html)
        except Exception:
            pass
        for href in parser.hrefs:
            target = urljoin(final, href).split("#")[0]
            parsed = urlparse(target)
            if parsed.scheme not in ("http", "https") or not parsed.hostname:
                continue
            found.add(target)
            if parsed.hostname == host and target not in visited and target not in queue:
                queue.append(target)

    broken = []
    for target in sorted(found)[:MAX_LINKS_TO_CHECK]:
        reason = check_link(target)
        if reason:
            broken.append({"url": target, "reason": reason})

    if pages_ok == 0:
        status = failure_status(errors)
    else:
        status = "success" if not errors else "partial"

    return result(status, {
        "pages_scanned": pages_ok,
        "links_found": len(found),
        "links_checked": min(len(found), MAX_LINKS_TO_CHECK),
        "broken_links": broken,
    }, errors)


def _playwright_missing() -> dict | None:
    if sync_playwright is None:
        return result("unsupported", errors=[{"reason": "playwright_not_installed",
                      "detail": "pip install playwright && playwright install chromium"}])
    return None


def _playwright_guard(url: str) -> dict | None:
    ok, reason = check_url(url)
    if not ok:
        status = "blocked" if reason == "private_address_blocked" else "permanent_failure"
        return result(status, errors=[{"url": url, "reason": reason}])
    if not allowed_by_robots(url):
        return result("blocked", errors=[{"url": url, "reason": "robots_disallowed"}])
    return None


def _guard_navigations(page) -> None:
    """Re-check every navigation the browser makes, including redirects and frames."""
    def handler(route, request):
        if request.is_navigation_request() and not check_url(request.url)[0]:
            return route.abort("blockedbyclient")
        return route.continue_()
    page.route("**/*", handler)


def cmd_screenshot(url: str, out_dir: str) -> dict:
    missing = _playwright_missing()
    if missing:
        return missing
    target = normalise_site(url)
    blocked = _playwright_guard(target)
    if blocked:
        return blocked
    presets = {"desktop": {"width": 1366, "height": 768}, "mobile": {"width": 390, "height": 844}}
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    host = safe_name(urlparse(target).hostname or "site")
    files = {}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                for name, viewport in presets.items():
                    context = browser.new_context(viewport=viewport, user_agent=USER_AGENT)
                    try:
                        page = context.new_page()
                        _guard_navigations(page)
                        page.goto(target, timeout=30000, wait_until="load")
                        path = Path(out_dir) / f"{host}_{name}.png"
                        page.screenshot(path=str(path), full_page=True)
                        files[name] = str(path.resolve())
                    finally:
                        context.close()
            finally:
                browser.close()
    except Exception as e:  # browser failures are retryable
        return result("retryable_failure", {"files": files},
                      [{"reason": f"browser_error: {type(e).__name__}", "detail": str(e)[:300]}])
    return result("success", {"files": files})


def cmd_seo(url: str) -> dict:
    missing = _playwright_missing()
    if missing:
        return missing
    target = normalise_site(url)
    blocked = _playwright_guard(target)
    if blocked:
        return blocked
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                page = browser.new_page(user_agent=USER_AGENT)
                _guard_navigations(page)
                page.goto(target, timeout=30000, wait_until="load")
                timings = page.evaluate("""() => {
                    const nav = performance.getEntriesByType('navigation')[0];
                    const fcp = performance.getEntriesByName('first-contentful-paint')[0];
                    return {
                        ttfb_ms: Math.round(nav.responseStart),
                        dom_content_loaded_ms: Math.round(nav.domContentLoadedEventEnd),
                        load_ms: Math.round(nav.loadEventEnd),
                        first_contentful_paint_ms: fcp ? Math.round(fcp.startTime) : null,
                    };
                }""")
            finally:
                browser.close()
    except Exception as e:
        return result("retryable_failure", errors=[{"reason": f"browser_error: {type(e).__name__}",
                                                     "detail": str(e)[:300]}])
    # Load timings only. Speed Index, TBT and CLS need Lighthouse.
    return result("success", {"url": target, "timings": timings})


def cmd_social(platform: str, url: str) -> dict:
    platform = platform.lower()
    if platform not in SOCIAL_PLATFORMS:
        return result("permanent_failure", errors=[{"reason": "unknown_platform", "detail": platform}])
    return result("unsupported", {"url": url, "platform": platform}, [{
        "reason": "unsupported_or_not_authorised",
        "detail": (f"No scraping is performed for {platform}. Connect an authorised API, "
                   "user-provided export, or licensed provider to enable this."),
    }])


# ---- CLI ---------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="DakyXTech scraping engine (Python provider).")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("health", help="What this engine can do here")

    d = sub.add_parser("discover", help="Find businesses through the Places API")
    d.add_argument("query")
    d.add_argument("location")
    d.add_argument("--out", help="CSV output path")
    d.add_argument("--max-results", type=int, default=PLACES_MAX_RESULTS)
    d.add_argument("--no-csv", action="store_true", help="Print JSON only; write no file")
    d.add_argument("--source", choices=["auto", "places", "osm"], default="auto",
                   help="places = Google Places API (needs a key); osm = OpenStreetMap (free); auto = places if a key is set")

    c = sub.add_parser("contacts", help="Find email and phone on business websites")
    c.add_argument("url", nargs="+")
    c.add_argument("--max-pages", type=int, default=len(CONTACT_PATHS))

    lk = sub.add_parser("links", help="Check a site for broken links")
    lk.add_argument("url")
    lk.add_argument("--max-pages", type=int, default=20)

    s = sub.add_parser("screenshot", help="Desktop and mobile screenshots")
    s.add_argument("url")
    s.add_argument("--out", default="screenshots")

    e = sub.add_parser("seo", help="Basic page-load timings")
    e.add_argument("url")

    so = sub.add_parser("social", help="Social profiles (authorised sources only)")
    so.add_argument("platform")
    so.add_argument("url")
    return parser


def run(argv: list[str]) -> dict:
    args = build_parser().parse_args(argv)
    if args.command == "health":
        return cmd_health()
    if args.command == "discover":
        return cmd_discover_any(args.query, args.location, args.out, args.max_results, not args.no_csv, args.source)
    if args.command == "contacts":
        return cmd_contacts(args.url, max(1, min(args.max_pages, len(CONTACT_PATHS))))
    if args.command == "links":
        return cmd_links(args.url, max(1, min(args.max_pages, 100)))
    if args.command == "screenshot":
        return cmd_screenshot(args.url, args.out)
    if args.command == "seo":
        return cmd_seo(args.url)
    return cmd_social(args.platform, args.url)


def main() -> None:
    try:
        res = run(sys.argv[1:])
    except Exception as e:  # never leave the caller with a traceback instead of JSON
        res = result("retryable_failure", errors=[{"reason": f"engine_error: {type(e).__name__}",
                                                    "detail": str(e)[:300]}])
    # Bytes, not text: a Windows pipe defaults to cp1252, and a business name in
    # another script would otherwise end the process with an encode error.
    sys.stdout.buffer.write((json.dumps(res, ensure_ascii=False) + "\n").encode("utf-8"))
    sys.stdout.flush()
    sys.exit(0 if res["status"] in ("success", "partial") else 1)


if __name__ == "__main__":
    main()
