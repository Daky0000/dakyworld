/* Site interactions: menu, scroll effects, lightbox
   No dependencies. Scroll-linked work runs in one rAF loop. */
(function () {
  "use strict";

  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };

  /* ---------- E-mail addresses (assembled to keep them away from scrapers) ---------- */
  $$("[data-mail]").forEach(function (a) {
    var addr = a.getAttribute("data-mail") + "@" + "kullmann.no";
    a.href = "mailto:" + addr;
    if (a.hasAttribute("data-mail-text")) a.textContent = a.getAttribute("data-mail-text").replace("{mail}", addr);
  });

  /* ---------- Split words ---------- */
  function splitWords(el, cls) {
    if (el.dataset.splitDone) return;
    var nodes = Array.prototype.slice.call(el.childNodes);
    el.innerHTML = "";
    var i = 0;
    nodes.forEach(function (n) {
      if (n.nodeType === 3) {
        n.textContent.split(/(\s+)/).forEach(function (part) {
          if (!part) return;
          if (/^\s+$/.test(part)) { el.appendChild(document.createTextNode(" ")); return; }
          var w = document.createElement("span");
          w.className = "w";
          if (cls === "split") {
            var inner = document.createElement("span");
            inner.textContent = part;
            inner.style.setProperty("--i", i++);
            w.appendChild(inner);
          } else {
            w.textContent = part;
          }
          el.appendChild(w);
        });
      } else if (n.nodeName === "BR") {
        el.appendChild(n);
      } else {
        // element (e.g. <span class="dim">) — split inside, keep wrapper
        var clone = n.cloneNode(false);
        n.textContent.split(/(\s+)/).forEach(function (part) {
          if (!part) return;
          if (/^\s+$/.test(part)) { clone.appendChild(document.createTextNode(" ")); return; }
          var w = document.createElement("span");
          w.className = "w";
          if (cls === "split") {
            var inner = document.createElement("span");
            inner.textContent = part;
            inner.style.setProperty("--i", i++);
            w.appendChild(inner);
          } else { w.textContent = part; }
          clone.appendChild(w);
        });
        el.appendChild(clone);
      }
    });
    el.dataset.splitDone = "1";
  }
  $$(".split").forEach(function (el) { splitWords(el, "split"); });
  $$(".scrub").forEach(function (el) { splitWords(el, "scrub"); });

  /* ---------- Reveal on view ---------- */
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
    });
  }, { rootMargin: "0px 0px -12% 0px", threshold: 0.12 });
  $$(".split:not(.manual), .fade, .reveal, .wordmark-wrap").forEach(function (el) { io.observe(el); });

  /* ---------- Count up ---------- */
  function countUp(el) {
    if (el.dataset.counted) return;
    el.dataset.counted = "1";
    var target = parseFloat(el.getAttribute("data-count"));
    var dec = (el.getAttribute("data-count").split(".")[1] || "").length;
    var sep = el.hasAttribute("data-sep");
    if (reduce) { el.textContent = format(target); return; }
    var t0 = null, dur = 1600;
    function format(v) {
      var s = v.toFixed(dec);
      return sep ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : s;
    }
    function step(t) {
      if (!t0) t0 = t;
      var p = clamp((t - t0) / dur, 0, 1);
      var e = 1 - Math.pow(1 - p, 4);
      el.textContent = format(target * e);
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }
  var cio = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) { if (e.isIntersecting) { countUp(e.target); cio.unobserve(e.target); } });
  }, { threshold: 0.5 });
  $$("[data-count]:not([data-scene-count])").forEach(function (el) { cio.observe(el); });

  /* ---------- Header + pill ---------- */
  var header = $(".site-header");
  var pill = $(".pill");
  var lastY = window.scrollY;

  /* ---------- Mobile menu ---------- */
  var menu = $(".mobile-menu");
  var menuBtn = $(".menu-btn");
  if (menu && menuBtn) {
    var closeBtn = $(".close", menu);
    var setMenu = function (open) {
      menu.classList.toggle("open", open);
      menuBtn.setAttribute("aria-expanded", open);
      document.body.style.overflow = open ? "hidden" : "";
      if (open) closeBtn.focus(); else menuBtn.focus();
    };
    menuBtn.addEventListener("click", function () { setMenu(true); });
    closeBtn.addEventListener("click", function () { setMenu(false); });
    $$("a", menu).forEach(function (a) { a.addEventListener("click", function () { setMenu(false); }); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && menu.classList.contains("open")) setMenu(false); });
  }

  /* ---------- Mega menu (all pages, grouped like the original two-row header) ---------- */
  var mega = $(".mega-wrap");
  if (mega) {
    var setMega = function (open) {
      mega.classList.toggle("open", open);
      $$(".mega-trigger", mega).forEach(function (x) { x.setAttribute("aria-expanded", open); });
    };
    $$(".mega-trigger", mega).forEach(function (t) {
      t.addEventListener("click", function () {
        var same = mega.getAttribute("data-group") === t.getAttribute("data-group");
        mega.setAttribute("data-group", t.getAttribute("data-group"));
        setMega(!(mega.classList.contains("open") && same));
      });
      t.addEventListener("mouseenter", function () { mega.setAttribute("data-group", t.getAttribute("data-group")); setMega(true); });
    });
    mega.addEventListener("mouseleave", function () { setMega(false); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") setMega(false); });
    document.addEventListener("click", function (e) { if (!mega.contains(e.target)) setMega(false); });
  }

  /* ---------- Pinned scenes ---------- */
  var scenes = $(".scenes");
  var sceneImgs = scenes ? $$(".scene-img", scenes) : [];
  var sceneTexts = scenes ? $$(".scene-text", scenes) : [];
  var sceneBars = scenes ? $$(".scene-progress b", scenes) : [];
  sceneTexts.forEach(function (t) { $$(".split", t).forEach(function (s) { s.classList.add("manual"); }); });

  function updateScenes() {
    if (!scenes) return;
    var r = scenes.getBoundingClientRect();
    var total = scenes.offsetHeight - window.innerHeight;
    var p = clamp(-r.top / total, 0, 1);
    var n = sceneImgs.length;
    var seg = p * n; // 0..n
    var idx = Math.min(n - 1, Math.floor(seg));
    sceneImgs.forEach(function (img, i) {
      var local = seg - i; // <0 before, 0..1 during, >1 after
      var o;
      if (i === 0) o = local < 0.85 ? 1 : 1 - clamp((local - 0.85) / 0.15, 0, 1);
      else if (i === n - 1) o = clamp((local + 0.15) / 0.15, 0, 1);
      else o = clamp((local + 0.15) / 0.15, 0, 1) * (local < 0.85 ? 1 : 1 - clamp((local - 0.85) / 0.15, 0, 1));
      img.style.opacity = o.toFixed(3);
      var s = 1.14 - clamp(local, 0, 1) * 0.12;
      img.style.transform = reduce ? "none" : "scale(" + s.toFixed(4) + ")";
    });
    sceneTexts.forEach(function (t, i) {
      var on = i === idx && p > 0.01 || (i === 0 && p <= 0.01 && r.top <= 0);
      if (i === idx && r.top < window.innerHeight * 0.4) on = true;
      t.classList.toggle("active", on);
      if (on) {
        $$(".split", t).forEach(function (s) { s.classList.add("in"); });
        $$("[data-scene-count]", t).forEach(countUp);
      }
    });
    sceneBars.forEach(function (b, i) {
      b.style.transform = "scaleY(" + clamp(seg - i, 0, 1).toFixed(3) + ")";
    });
  }

  /* ---------- Statement scrub ---------- */
  var scrubs = $$(".scrub").map(function (el) { return { el: el, words: $$(".w", el) }; });
  function updateScrub() {
    var vh = window.innerHeight;
    scrubs.forEach(function (s) {
      var r = s.el.getBoundingClientRect();
      var p = clamp((vh * 0.85 - r.top) / (r.height + vh * 0.35), 0, 1);
      var lit = Math.round(p * s.words.length);
      s.words.forEach(function (w, i) { w.classList.toggle("on", i < lit); });
    });
  }

  /* ---------- Horizontal track ---------- */
  var tracks = $$(".htrack").map(function (sec) {
    return { sec: sec, row: $(".htrack-row", sec), bar: $(".htrack-bar b", sec) };
  });
  var hMode = function () { return window.matchMedia("(min-width: 901px) and (hover: hover)").matches; };
  function sizeTracks() {
    tracks.forEach(function (t) {
      if (!hMode()) { t.sec.style.height = ""; return; }
      var dist = t.row.scrollWidth - window.innerWidth;
      t.dist = Math.max(0, dist);
      t.sec.style.height = (window.innerHeight + t.dist) + "px";
    });
  }
  function updateTracks() {
    if (!hMode()) return;
    tracks.forEach(function (t) {
      var r = t.sec.getBoundingClientRect();
      var p = clamp(-r.top / (t.dist || 1), 0, 1);
      t.row.style.transform = "translate3d(" + (-p * t.dist).toFixed(1) + "px,0,0)";
      if (t.bar) t.bar.style.transform = "scaleX(" + p.toFixed(4) + ")";
    });
  }

  /* ---------- Wordmark fit ---------- */
  function fitWordmark() {
    $$(".wordmark").forEach(function (w) {
      w.style.fontSize = "100px";
      var target = w.parentElement.clientWidth;
      var width = w.offsetWidth;
      if (width) w.style.fontSize = (100 * target / width * 0.995) + "px";
    });
  }

  /* ---------- Frame loop ---------- */
  var ticking = false;
  function frame() {
    ticking = false;
    var y = window.scrollY;
    if (header) {
      header.classList.toggle("scrolled", y > 40);
      var menuOpen = menu && menu.classList.contains("open");
      header.classList.toggle("hidden", !menuOpen && y > lastY + 4 && y > window.innerHeight * 0.9 && !document.body.classList.contains("no-hide"));
      if (y < lastY - 4) header.classList.remove("hidden");
    }
    if (pill) {
      var footer = $(".site-footer");
      var nearEnd = footer && footer.getBoundingClientRect().top < window.innerHeight;
      pill.classList.toggle("show", y > window.innerHeight * 0.7 && !nearEnd);
    }
    lastY = y;
    updateScenes();
    updateScrub();
    updateTracks();
  }
  function onScroll() { if (!ticking) { ticking = true; requestAnimationFrame(frame); } }
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", function () { sizeTracks(); fitWordmark(); onScroll(); });
  sizeTracks();
  frame();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { fitWordmark(); sizeTracks(); frame(); });
  window.addEventListener("load", function () { fitWordmark(); sizeTracks(); frame(); });

  /* ---------- Switcher (rescue line) ---------- */
  $$(".switcher").forEach(function (sw) {
    var tabs = $$("[role=tab]", sw);
    var figs = $$("figure", sw);
    var infos = $$("[data-info]", sw);
    var count = $(".switch-count", sw);
    var cur = 0;
    function show(i) {
      cur = (i + tabs.length) % tabs.length;
      tabs.forEach(function (t, k) { t.setAttribute("aria-selected", k === cur); t.tabIndex = k === cur ? 0 : -1; });
      figs.forEach(function (f, k) { f.classList.toggle("on", k === cur); });
      infos.forEach(function (f, k) { f.hidden = k !== cur; });
      if (count) count.textContent = String(cur + 1).padStart(2, "0") + " / " + String(tabs.length).padStart(2, "0");
    }
    tabs.forEach(function (t, k) {
      t.addEventListener("click", function () { show(k); });
      t.addEventListener("keydown", function (e) {
        if (e.key === "ArrowRight") { show(cur + 1); tabs[cur].focus(); }
        if (e.key === "ArrowLeft") { show(cur - 1); tabs[cur].focus(); }
      });
    });
    var stage = $(".switch-stage", sw), sx = null;
    if (stage) {
      stage.addEventListener("pointerdown", function (e) { sx = e.clientX; });
      window.addEventListener("pointerup", function (e) {
        if (sx === null) return;
        var dx = e.clientX - sx; sx = null;
        if (Math.abs(dx) > 40) show(cur + (dx < 0 ? 1 : -1));
      });
    }
    show(0);
  });

  /* ---------- Lightbox ---------- */
  var lb = $(".lb");
  if (lb) {
    var lbImg = $(".lb-stage img", lb), lbStage = $(".lb-stage", lb), lbTitle = $(".lb-top h4", lb), lbSub = $(".lb-top span", lb);
    var lbCount = $(".lb-count", lb), lbThumbs = $(".lb-thumbs", lb);
    var set = [], at = 0, lastFocus = null, player = null, baseSub = "";
    // An entry is an image URL string, or {t: "video" | "embed", src, poster, title}
    function clearPlayer() { if (player) { player.parentNode.removeChild(player); player = null; } }
    function render() {
      var e = set[at];
      clearPlayer();
      lbImg.classList.remove("ready");
      lbSub.textContent = baseSub;
      if (typeof e === "string") {
        lbImg.hidden = false;
        var tmp = new Image();
        tmp.onload = function () { if (set[at] === e) { lbImg.src = e; lbImg.classList.add("ready"); } };
        tmp.src = e;
      } else {
        lbImg.hidden = true;
        if (e.t === "video") {
          player = document.createElement("video");
          player.controls = true; player.autoplay = true; player.playsInline = true; player.preload = "metadata";
          if (e.poster) player.poster = e.poster;
          player.src = e.src;
        } else {
          player = document.createElement("iframe");
          player.src = e.src;
          player.allow = "autoplay; fullscreen; picture-in-picture";
          player.allowFullscreen = true;
          player.title = e.title || "Video";
        }
        // wrap: an absolutely positioned <video>/<iframe> sizes itself from its intrinsic width
        var box = document.createElement("div");
        box.className = "lb-player";
        box.appendChild(player);
        player = box;
        lbStage.appendChild(player);
        if (e.title) lbSub.textContent = e.title;
      }
      lbCount.textContent = (at + 1) + " / " + set.length;
      $$("button", lbThumbs).forEach(function (b, k) { b.classList.toggle("on", k === at); if (k === at) b.scrollIntoView({ block: "nearest", inline: "center" }); });
    }
    function open(item) {
      set = JSON.parse(item.getAttribute("data-images"));
      at = 0; lastFocus = item;
      lbTitle.textContent = item.getAttribute("data-title") || "";
      baseSub = item.getAttribute("data-sub") || "";
      lbImg.alt = item.getAttribute("data-title") || "";
      lbThumbs.innerHTML = "";
      if (set.length > 1) set.forEach(function (s, k) {
        var b = document.createElement("button");
        var isVid = typeof s !== "string";
        var th = isVid ? (s.poster || "") : s;
        b.setAttribute("aria-label", (isVid ? "Video " : "Image ") + (k + 1));
        b.innerHTML = (th ? '<img src="' + th + '" alt="" loading="lazy">' : "") + (isVid ? '<i class="play-dot" aria-hidden="true"></i>' : "");
        if (isVid) b.classList.add("is-video");
        b.addEventListener("click", function () { at = k; render(); });
        lbThumbs.appendChild(b);
      });
      $$(".lb-nav", lb).forEach(function (b) { b.hidden = set.length < 2; });
      lb.classList.add("open"); lb.setAttribute("aria-hidden", "false");
      document.body.style.overflow = "hidden";
      render();
      $(".lb-close", lb).focus();
    }
    function close() {
      clearPlayer();
      lb.classList.remove("open"); lb.setAttribute("aria-hidden", "true");
      document.body.style.overflow = "";
      if (lastFocus) lastFocus.focus();
    }
    $$("[data-images]").forEach(function (it) { it.addEventListener("click", function (e) { e.preventDefault(); open(it); }); });
    $(".lb-close", lb).addEventListener("click", close);
    $(".lb-prev", lb).addEventListener("click", function () { at = (at - 1 + set.length) % set.length; render(); });
    $(".lb-next", lb).addEventListener("click", function () { at = (at + 1) % set.length; render(); });
    $(".lb-stage", lb).addEventListener("click", function (e) { if (e.target === e.currentTarget) close(); });
    document.addEventListener("keydown", function (e) {
      if (!lb.classList.contains("open")) return;
      if (e.key === "Escape") close();
      if (e.key === "ArrowRight" && set.length > 1) { at = (at + 1) % set.length; render(); }
      if (e.key === "ArrowLeft" && set.length > 1) { at = (at - 1 + set.length) % set.length; render(); }
    });
    var tx = null;
    lb.addEventListener("touchstart", function (e) { tx = e.touches[0].clientX; }, { passive: true });
    lb.addEventListener("touchend", function (e) {
      if (tx === null || set.length < 2) return;
      var dx = e.changedTouches[0].clientX - tx; tx = null;
      if (Math.abs(dx) > 50) { at = (at + (dx < 0 ? 1 : -1) + set.length) % set.length; render(); }
    });
  }

  /* ---------- Sub-nav active state ---------- */
  var subLinks = $$(".subnav a");
  if (subLinks.length) {
    var sio = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) subLinks.forEach(function (a) { a.classList.toggle("on", a.getAttribute("href") === "#" + e.target.id); });
      });
    }, { rootMargin: "-40% 0px -55% 0px" });
    subLinks.forEach(function (a) { var t = document.getElementById(a.getAttribute("href").slice(1)); if (t) sio.observe(t); });
  }
})();
