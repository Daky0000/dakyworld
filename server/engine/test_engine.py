"""
Tests for dakyx_engine.py. Standard library only, no network beyond 127.0.0.1.

    python -m unittest server/engine/test_engine.py      (from the repo root)
    python -m unittest test_engine                        (from server/engine)

The fixture server runs on loopback, so the tests open loopback (and only
loopback) with DAKYX_ENGINE_ALLOW_LOOPBACK=1. Everything private that is not
loopback must still be refused with that variable set, and several tests are
there to prove exactly that.
"""

import gzip
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ["DAKYX_ENGINE_ALLOW_LOOPBACK"] = "1"
os.environ["DAKYX_ENGINE_DOMAIN_DELAY"] = "0"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dakyx_engine as engine  # noqa: E402

HOME = b"""<!doctype html><html><head><title>Fixture Plumbing Ltd</title></head><body>
<p>Write to <a href="mailto:info@fixtureplumbing.test">info@fixtureplumbing.test</a></p>
<p>noreply@example.com is ignored, and so is logo@2x.png</p>
<a href="tel:+233 24 123 4567">Call</a>
<a href="https://www.linkedin.com/company/fixture-plumbing">LinkedIn</a>
<a href="https://www.facebook.com/sharer/sharer.php?u=x">share, not a page</a>
<a href="https://www.facebook.com/fixtureplumbing">Facebook</a>
<a href="/contact">Contact</a></body></html>"""

CONTACT = b"""<html><head><title>Contact</title></head><body>
Office: <a href="mailto:office@fixtureplumbing.test">office@fixtureplumbing.test</a>
<p>Front desk 030 274 1234. Since 1998, invoices from GHS 1,200.00, ref 2026-12-07.</p>
<script>var build = "+1 234 567 8901";</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body=b"", ctype="text/html", headers=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        p = self.path
        if p == "/robots.txt":
            return self._send(200, b"User-agent: *\nDisallow: /private\n", "text/plain")
        if p == "/":
            return self._send(200, HOME)
        if p == "/contact":
            return self._send(200, CONTACT)
        if p == "/forbidden":
            return self._send(403, b"no")
        if p == "/challenge":
            return self._send(200, b"<html><head><title>Just a moment...</title></head></html>")
        if p == "/to-private":
            return self._send(302, headers={"Location": "http://10.0.0.1/admin"})
        if p == "/to-metadata":
            return self._send(302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
        if p == "/loop":
            return self._send(302, headers={"Location": "/loop"})
        if p == "/bomb":
            body = gzip.compress(b"<html>" + b"A" * (engine.MAX_BYTES * 5))
            return self._send(200, body, headers={"Content-Encoding": "gzip"})
        if p == "/flaky":
            return self._send(503, b"busy")
        return self._send(404, b"missing")


class EngineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    # --- SSRF --------------------------------------------------------------------
    def test_refuses_private_and_reserved_destinations(self):
        for url in ["http://10.0.0.1/", "http://192.168.1.1/", "http://172.16.0.5/", "http://169.254.169.254/",
                    "http://100.64.0.1/", "http://[::ffff:10.0.0.1]/", "http://[fd00::1]/", "http://0.0.0.0/",
                    "http://metadata.google.internal/", "http://printer.local/"]:
            ok, reason = engine.check_url(url)
            self.assertFalse(ok, url)
            self.assertEqual(reason, "private_address_blocked", url)

    def test_refuses_other_schemes(self):
        for url in ["ftp://example.com/", "file:///etc/passwd", "gopher://x/", "javascript:alert(1)"]:
            self.assertEqual(engine.check_url(url), (False, "invalid_url_scheme"), url)

    def test_loopback_is_closed_without_the_test_switch(self):
        os.environ.pop("DAKYX_ENGINE_ALLOW_LOOPBACK")
        try:
            self.assertEqual(engine.check_url(self.base)[1], "private_address_blocked")
            self.assertEqual(engine.check_url("http://localhost/")[1], "private_address_blocked")
        finally:
            os.environ["DAKYX_ENGINE_ALLOW_LOOPBACK"] = "1"

    def test_every_redirect_hop_is_rechecked(self):
        for path in ("/to-private", "/to-metadata"):
            status, _, _, err = engine.fetch(self.base + path)
            self.assertEqual(err, "private_address_blocked", path)

    def test_redirect_loop_is_bounded(self):
        self.assertEqual(engine.fetch(self.base + "/loop")[3], "too_many_redirects")

    # --- Access decisions ------------------------------------------------------------
    def test_robots_disallow_is_blocked(self):
        self.assertEqual(engine.fetch(self.base + "/private/page")[3], "robots_disallowed")

    def test_403_and_challenge_are_blocked_not_retried(self):
        self.assertEqual(engine.fetch(self.base + "/forbidden")[3], "http_403")
        self.assertEqual(engine.fetch(self.base + "/challenge")[3], "challenge_detected")
        self.assertEqual(engine.failure_status([{"reason": "http_403"}]), "blocked")
        self.assertEqual(engine.failure_status([{"reason": "challenge_detected"}]), "blocked")
        self.assertEqual(engine.failure_status([{"reason": "http_503"}]), "retryable_failure")
        self.assertEqual(engine.failure_status([{"reason": "dns_failed"}]), "permanent_failure")

    def test_server_error_is_retryable(self):
        self.assertEqual(engine.fetch(self.base + "/flaky")[3], "http_503")

    def test_decompression_is_capped(self):
        _, text, _, err = engine.fetch(self.base + "/bomb")
        self.assertEqual(err, "")
        self.assertLessEqual(len(text), engine.MAX_BYTES)

    # --- Extraction ------------------------------------------------------------------
    def test_contacts_from_home_and_contact_page(self):
        res = engine.cmd_contacts([self.base], 5)
        self.assertEqual(res["status"], "success")
        site = res["data"]["sites"][0]
        self.assertIn("info@fixtureplumbing.test", site["emails"])
        self.assertIn("office@fixtureplumbing.test", site["emails"])
        self.assertNotIn("noreply@example.com", site["emails"])
        self.assertFalse(any(e.endswith(".png") for e in site["emails"]))
        self.assertEqual(site["phones"], ["+233 24 123 4567"])
        # Written, not linked: kept apart as uncertain, and nothing read out of
        # prices, dates or a script.
        self.assertEqual(site["phones_uncertain"], ["030 274 1234"])
        self.assertEqual(site["linkedIns"], ["https://www.linkedin.com/company/fixture-plumbing"])
        self.assertEqual(site["facebooks"], ["https://www.facebook.com/fixtureplumbing"])
        self.assertEqual(site["title"], "Fixture Plumbing Ltd")
        self.assertFalse(site["email_verified"])
        self.assertEqual(res["provider"], "python")

    def test_contacts_blocked_site_is_blocked_overall(self):
        res = engine.cmd_contacts(["http://10.1.2.3/"], 5)
        self.assertEqual(res["status"], "blocked")

    def test_mixed_sites_are_partial(self):
        res = engine.cmd_contacts([self.base, "http://10.1.2.3/"], 5)
        self.assertEqual(res["status"], "partial")
        self.assertEqual([s["status"] for s in res["data"]["sites"]], ["success", "blocked"])

    def test_social_never_scrapes(self):
        res = engine.cmd_social("linkedin", "https://www.linkedin.com/company/x")
        self.assertEqual(res["status"], "unsupported")
        self.assertEqual(engine.cmd_social("myspace", "x")["status"], "permanent_failure")

    def test_discover_needs_a_key(self):
        key = os.environ.pop("GOOGLE_MAPS_API_KEY", None)
        try:
            res = engine.cmd_discover("plumbers", "Accra", None, 20, False)
            self.assertEqual(res["status"], "permanent_failure")
            self.assertEqual(res["errors"][0]["reason"], "missing_api_key")
        finally:
            if key:
                os.environ["GOOGLE_MAPS_API_KEY"] = key

    def test_osm_filters_map_trades_and_fall_back_to_name(self):
        tags, how = engine.osm_filters("Dentists")
        self.assertEqual(how, "tags")
        self.assertIn("amenity=dentist", tags)
        tags, how = engine.osm_filters("tile makers ltd")
        self.assertEqual((tags, how), (['name~"tile makers",i'], "name"))
        # Quotes cannot break out of the Overpass string.
        tags, _ = engine.osm_filters('x"];out;')
        self.assertNotIn('"]', tags[0][6:-3])

    def test_target_market_searches_land_on_tags(self):
        # The searches the ten target markets rotate through (targetMarkets.ts).
        # A name search would only find firms with the trade in their name.
        for query in ["construction companies", "civil engineering firms", "building contractors",
                      "accountants", "accounting firms", "tax advisors", "bookkeeping services",
                      "manufacturers", "fabrication workshops", "logistics companies",
                      "freight forwarders", "haulage companies", "trucking companies", "wholesalers",
                      "distributors", "builders merchants", "real estate agents",
                      "property management companies", "letting agents", "medical clinics",
                      "dental clinics", "physiotherapy clinics", "recruitment agencies",
                      "staffing agencies", "employment agencies", "training providers",
                      "private schools", "colleges", "language schools"]:
            _, how = engine.osm_filters(query)
            self.assertEqual(how, "tags", query)
        # Facility management has no tag, so it is a deliberate name search.
        self.assertEqual(engine.osm_filters("facilities management")[1], "name")

    def test_osm_rows_from_overpass_elements(self):
        payload = {"elements": [
            {"type": "node", "id": 1, "tags": {"name": "No Contact", "amenity": "dentist"}},
            {"type": "way", "id": 2, "tags": {"name": "Bright Smile", "amenity": "dentist",
                                             "website": "brightsmile.example", "phone": "+233 30 000 0000;x",
                                             "email": "Hello@BrightSmile.example"}},
            {"type": "node", "id": 3, "tags": {"name": "Bright Smile", "amenity": "dentist"}},
        ]}
        orig_area, orig_json = engine._osm_area, engine._https_json
        engine._osm_area = lambda loc: ("area(id:3600000001)->.a;", {"display_name": "Accra"}, "")
        engine._https_json = lambda *a, **k: (200, payload)
        try:
            res = engine.cmd_discover_osm("dentist", "Accra", 10)
        finally:
            engine._osm_area, engine._https_json = orig_area, orig_json
        self.assertEqual(res["status"], "success")
        places = res["data"]["places"]
        self.assertEqual([p["name"] for p in places], ["Bright Smile", "No Contact"])
        self.assertEqual(places[0]["website"], "https://brightsmile.example")
        self.assertEqual(places[0]["phone"], "+233 30 000 0000")
        self.assertEqual(places[0]["email"], "hello@brightsmile.example")
        self.assertEqual(places[0]["place_id"], "osm:way/2")


if __name__ == "__main__":
    unittest.main()
