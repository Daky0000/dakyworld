/**
 * The editor's hand tool: interacting with the page instead of selecting it.
 *
 * The editing frame runs none of the page's own scripts, on purpose (see
 * `editingPolicy` in `site.ts`): the frame carries the editor's session, and a
 * script of the customer's in it could read the editor around it. So a
 * carousel arrow, a dropdown or a tab that its own script would move does
 * nothing here. The hand does what those scripts would have done, for the
 * widgets it can recognise: ARIA disclosures, tabs and menus, `<details>`
 * (native), Bootstrap, Elementor, WordPress sub-menus, and the common
 * carousels (Swiper, Slick, Splide, Owl, Glide, Flickity, Bootstrap), with a
 * scrolling fallback for a strip that scrolls sideways. Anything else that
 * looks pressable is reported (`hand_unhandled`) so the editor can say so,
 * rather than a click that silently does nothing.
 *
 * Three rules make it safe to switch back to the mouse with a menu still open:
 *
 * - **Only attributes change.** Classes, `aria-*`, `hidden`, and our own
 *   `data-dw-*` marks; never an inline style. Where a panel must be forced
 *   visible or a track moved, the rule goes in one stylesheet of ours, keyed
 *   by `data-dw-hand-id`.
 * - **Every change is recorded with its value before**, so Escape puts the
 *   page back exactly (`reset`), and so text typed into an element that
 *   contains something the hand changed is sent without those changes
 *   (`restoreIn`) — the open state must never be saved into the page.
 * - **Nothing navigates.** Links stay inert as they are for the mouse; an
 *   in-page `#anchor` scrolls the frame.
 *
 * This is the source of a script, kept in `String.raw` so its regular
 * expressions keep their backslashes. It is placed inside the picker's own
 * nonce'd `<script>`, ahead of the picker, which calls `dwHandTool`. No
 * backticks and no dollar-brace in here: the picker is a template literal.
 */
export const HAND_TOOL_SCRIPT = String.raw`
function dwHandTool(api) {
  var tool = "select";
  var changes = [];
  var nextId = 0;
  var sheet = null;
  var rules = {};

  function remember(el, name) {
    for (var i = 0; i < changes.length; i++) if (changes[i].el === el && changes[i].name === name) return;
    changes.push({ el: el, name: name, before: el.getAttribute(name) });
  }
  function setAttr(el, name, value) {
    if (!el || el.getAttribute(name) === value) return;
    remember(el, name);
    if (value === null) el.removeAttribute(name); else el.setAttribute(name, value);
  }
  function setClass(el, cls, on) {
    if (!el || !cls || el.classList.contains(cls) === on) return;
    remember(el, "class");
    if (on) el.classList.add(cls); else el.classList.remove(cls);
  }
  function rule(el, css) {
    if (!sheet) {
      sheet = document.createElement("style");
      sheet.setAttribute("data-dw-hand-sheet", "");
      (document.head || document.documentElement).appendChild(sheet);
    }
    var id = el.getAttribute("data-dw-hand-id");
    if (!id) { nextId += 1; id = String(nextId); setAttr(el, "data-dw-hand-id", id); }
    rules[id] = css;
    var text = "";
    for (var key in rules) if (rules[key]) text += '[data-dw-hand-id="' + key + '"]{' + rules[key] + "}";
    sheet.textContent = text;
  }
  function reset() {
    for (var i = changes.length - 1; i >= 0; i--) {
      var change = changes[i];
      if (change.before === null) change.el.removeAttribute(change.name);
      else change.el.setAttribute(change.name, change.before);
    }
    changes = [];
    rules = {};
    if (sheet) sheet.textContent = "";
  }
  function revertElement(el) {
    var kept = [];
    for (var i = changes.length - 1; i >= 0; i--) {
      var change = changes[i];
      if (change.el !== el) { kept.unshift(change); continue; }
      if (change.before === null) el.removeAttribute(change.name);
      else el.setAttribute(change.name, change.before);
    }
    changes = kept;
    var id = el.getAttribute("data-dw-hand-id");
    if (id && rules[id]) { rules[id] = ""; rule(el, ""); }
  }

  // The copy of an element about to be sent as typed text, with whatever the
  // hand changed inside it put back as it was.
  function pathTo(root, node) {
    var path = [];
    while (node && node !== root) {
      var parent = node.parentElement;
      if (!parent) return null;
      path.unshift(Array.prototype.indexOf.call(parent.children, node));
      node = parent;
    }
    return node === root ? path : null;
  }
  function restoreIn(root, copy) {
    for (var i = 0; i < changes.length; i++) {
      var change = changes[i];
      if (change.el === root || !root.contains(change.el)) continue;
      var path = pathTo(root, change.el);
      if (!path) continue;
      var node = copy;
      for (var p = 0; p < path.length && node; p++) node = node.children[path[p]];
      if (!node) continue;
      if (change.before === null) node.removeAttribute(change.name);
      else node.setAttribute(change.name, change.before);
    }
  }

  function visible(el) {
    if (!el) return false;
    var style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) < 0.05) return false;
    var box = el.getBoundingClientRect();
    return box.height > 1 && box.width > 1;
  }
  function displayFor(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === "li") return "list-item";
    if (tag === "span" || tag === "a") return "inline-block";
    return "block";
  }
  function show(el, classes) {
    if (!el) return;
    setAttr(el, "hidden", null);
    if (el.getAttribute("aria-hidden") === "true") setAttr(el, "aria-hidden", "false");
    for (var c = 0; c < (classes || []).length; c++) setClass(el, classes[c], true);
    setAttr(el, "data-dw-open", "");
    var style = window.getComputedStyle(el);
    var css = "";
    if (style.display === "none") css += "display:" + displayFor(el) + "!important;";
    if (style.visibility === "hidden") css += "visibility:visible!important;";
    if (parseFloat(style.opacity) < 0.05) css += "opacity:1!important;";
    if (style.pointerEvents === "none") css += "pointer-events:auto!important;";
    if (style.transform && style.transform !== "none" && /scale(Y)?\(0|matrix\(1, 0, 0, 0/.test(style.transform)) css += "transform:none!important;";
    if (css) rule(el, css);
    var box = el.getBoundingClientRect();
    if (box.height <= 1) rule(el, css + "height:auto!important;max-height:none!important;overflow:visible!important;");
  }
  function hide(el, classes) {
    if (!el) return;
    revertElement(el);
    for (var c = 0; c < (classes || []).length; c++) setClass(el, classes[c], false);
    if (visible(el)) { setAttr(el, "data-dw-open", null); rule(el, "display:none!important;"); }
  }
  function toggle(el, classes) {
    if (visible(el)) { hide(el, classes); return false; }
    show(el, classes);
    return true;
  }

  function all(selector, root) {
    try { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); } catch (error) { return []; }
  }
  function byId(id) { return id ? document.getElementById(id) : null; }
  function panelsOf(control) {
    var found = [];
    var ids = (control.getAttribute("aria-controls") || "").split(" ");
    for (var i = 0; i < ids.length; i++) { var el = byId(ids[i]); if (el) found.push(el); }
    var selector = control.getAttribute("data-bs-target") || control.getAttribute("data-target");
    if (!found.length && selector && selector.charAt(0) !== "<") found = all(selector);
    var href = control.getAttribute("href");
    if (!found.length && href && href.length > 1 && href.charAt(0) === "#") { var target = byId(href.slice(1)); if (target) found.push(target); }
    return found;
  }

  /* ---------------------------------------------------------- carousels */
  var CAROUSELS = [
    { root: ".swiper, .swiper-container", track: ".swiper-wrapper", slide: ".swiper-slide", next: ".swiper-button-next, .elementor-swiper-button-next", prev: ".swiper-button-prev, .elementor-swiper-button-prev", dot: ".swiper-pagination-bullet", active: "swiper-slide-active", dotActive: "swiper-pagination-bullet-active", fade: "swiper-fade swiper-container-fade" },
    { root: ".slick-slider", track: ".slick-track", slide: ".slick-slide:not(.slick-cloned)", next: ".slick-next", prev: ".slick-prev", dot: ".slick-dots li", active: "slick-current", dotActive: "slick-active" },
    { root: ".splide", track: ".splide__list", slide: ".splide__slide:not(.splide__slide--clone)", next: ".splide__arrow--next", prev: ".splide__arrow--prev", dot: ".splide__pagination__page", active: "is-active", dotActive: "is-active" },
    { root: ".owl-carousel", track: ".owl-stage", slide: ".owl-item:not(.cloned)", next: ".owl-next", prev: ".owl-prev", dot: ".owl-dot", active: "active", dotActive: "active" },
    { root: ".glide", track: ".glide__slides", slide: ".glide__slide:not(.glide__slide--clone)", next: '[data-glide-dir=">"]', prev: '[data-glide-dir="<"]', dot: ".glide__bullet", active: "glide__slide--active", dotActive: "glide__bullet--active" },
    { root: ".flickity-enabled", track: ".flickity-slider", slide: ".flickity-slider > *", next: ".flickity-button.next", prev: ".flickity-button.previous", dot: ".flickity-page-dot", active: "is-selected", dotActive: "is-selected" },
    { root: ".carousel", track: "", slide: ".carousel-item", next: ".carousel-control-next, [data-bs-slide='next'], [data-slide='next']", prev: ".carousel-control-prev, [data-bs-slide='prev'], [data-slide='prev']", dot: "[data-bs-slide-to], [data-slide-to]", active: "active", dotActive: "active", classOnly: true }
  ];
  function rootNear(control, selector) {
    var root = control.closest(selector);
    var node = control.parentElement;
    for (var up = 0; !root && node && up < 5; up++) { root = node.querySelector(selector); node = node.parentElement; }
    return root;
  }
  function carousel(target) {
    for (var i = 0; i < CAROUSELS.length; i++) {
      var cfg = CAROUSELS[i];
      var control = target.closest(cfg.next + ", " + cfg.prev + ", " + cfg.dot);
      if (!control) continue;
      var root = rootNear(control, cfg.root);
      if (!root) continue;
      var slides = all(cfg.slide, root);
      if (!slides.length) continue;
      var current = parseInt(root.getAttribute("data-dw-slide") || "", 10);
      if (isNaN(current)) {
        current = 0;
        for (var s = 0; s < slides.length; s++) if (slides[s].classList.contains(cfg.active)) { current = s; break; }
      }
      var dots = all(cfg.dot, root.parentElement || root);
      var to;
      if (control.matches(cfg.dot)) {
        var asked = control.getAttribute("data-bs-slide-to") || control.getAttribute("data-slide-to");
        to = asked !== null ? parseInt(asked, 10) : dots.indexOf(control);
      } else {
        to = current + (control.matches(cfg.next) ? 1 : -1);
      }
      to = ((to % slides.length) + slides.length) % slides.length;
      setAttr(root, "data-dw-slide", String(to));
      for (var k = 0; k < slides.length; k++) setClass(slides[k], cfg.active, k === to);
      for (var d = 0; d < dots.length; d++) setClass(dots[d], cfg.dotActive, d === to);
      var fade = false;
      var fades = (cfg.fade || "").split(" ");
      for (var f = 0; f < fades.length; f++) if (fades[f] && root.classList.contains(fades[f])) fade = true;
      if (cfg.classOnly) {
        // Bootstrap shows the .active item by class; nothing else to move.
      } else if (fade) {
        for (var j = 0; j < slides.length; j++) rule(slides[j], j === to ? "opacity:1!important;z-index:2!important;visibility:visible!important;" : "opacity:0!important;z-index:1!important;");
      } else {
        var track = cfg.track ? root.querySelector(cfg.track) : null;
        if (track) {
          var offset = slides[to].getBoundingClientRect().left - track.getBoundingClientRect().left;
          rule(track, "transform:translate3d(" + (-offset) + "px,0,0)!important;transition:transform .35s ease!important;");
        }
      }
      return true;
    }
    return false;
  }
  // A strip that scrolls sideways, moved by an arrow next to it.
  function scroller(target) {
    var control = target.closest("button, [role='button'], a");
    if (!control) return false;
    var words = ((control.getAttribute("aria-label") || "") + " " + (typeof control.className === "string" ? control.className : "") + " " + (control.textContent || "")).toLowerCase();
    var forward = /next|forward|right|›|→|»/.test(words);
    var back = /prev|previous|back|left|‹|←|«/.test(words);
    if (!forward && !back) return false;
    var node = control.parentElement;
    for (var up = 0; node && up < 5; up++, node = node.parentElement) {
      var candidates = [node].concat(all("*", node).slice(0, 400));
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (el.scrollWidth <= el.clientWidth + 4) continue;
        var overflow = window.getComputedStyle(el).overflowX;
        if (overflow !== "auto" && overflow !== "scroll") continue;
        el.scrollBy({ left: (forward ? 1 : -1) * Math.max(120, el.clientWidth * 0.9), behavior: "smooth" });
        return true;
      }
    }
    return false;
  }

  /* --------------------------------------------- tabs, accordions, menus */
  function elementor(target) {
    var title = target.closest(".elementor-tab-title");
    if (title) {
      var tabs = title.closest(".elementor-tabs");
      if (tabs) {
        var tab = title.getAttribute("data-tab");
        var titles = all(".elementor-tab-title", tabs);
        for (var i = 0; i < titles.length; i++) {
          var on = titles[i].getAttribute("data-tab") === tab;
          setClass(titles[i], "elementor-active", on);
          setAttr(titles[i], "aria-selected", on ? "true" : "false");
        }
        var contents = all(".elementor-tab-content", tabs);
        for (var c = 0; c < contents.length; c++) {
          if (contents[c].getAttribute("data-tab") === tab) show(contents[c], ["elementor-active"]);
          else hide(contents[c], ["elementor-active"]);
        }
        return true;
      }
      var content = title.nextElementSibling;
      if (content && content.classList.contains("elementor-tab-content")) {
        var opened = toggle(content, ["elementor-active"]);
        setClass(title, "elementor-active", opened);
        setAttr(title, "aria-expanded", opened ? "true" : "false");
        var accordion = title.closest(".elementor-accordion");
        if (opened && accordion) {
          var others = all(".elementor-tab-content", accordion);
          for (var o = 0; o < others.length; o++) if (others[o] !== content && visible(others[o])) {
            hide(others[o], ["elementor-active"]);
            setClass(others[o].previousElementSibling, "elementor-active", false);
          }
        }
        return true;
      }
    }
    var menuToggle = target.closest(".elementor-menu-toggle");
    if (menuToggle) {
      var openNow = !menuToggle.classList.contains("elementor-active");
      setClass(menuToggle, "elementor-active", openNow);
      setAttr(menuToggle, "aria-expanded", openNow ? "true" : "false");
      var dropdown = menuToggle.nextElementSibling;
      if (dropdown) { if (openNow) show(dropdown, []); else hide(dropdown, []); }
      return true;
    }
    return false;
  }
  function tabs(target) {
    var control = target.closest('[role="tab"], [data-bs-toggle="tab"], [data-toggle="tab"], [data-bs-toggle="pill"], [data-toggle="pill"]');
    if (!control) return false;
    var list = control.closest('[role="tablist"], .nav, ul, ol') || control.parentElement;
    var siblings = all('[role="tab"], [data-bs-toggle="tab"], [data-toggle="tab"], [data-bs-toggle="pill"], [data-toggle="pill"]', list);
    if (siblings.indexOf(control) === -1) siblings = [control];
    var usesActive = false;
    for (var i = 0; i < siblings.length; i++) if (siblings[i].classList.contains("active")) usesActive = true;
    for (var j = 0; j < siblings.length; j++) {
      var on = siblings[j] === control;
      setAttr(siblings[j], "aria-selected", on ? "true" : "false");
      if (usesActive) setClass(siblings[j], "active", on);
      var panels = panelsOf(siblings[j]);
      for (var p = 0; p < panels.length; p++) {
        if (on) show(panels[p], panels[p].classList.contains("tab-pane") ? ["active", "show"] : []);
        else hide(panels[p], ["active", "show"]);
      }
    }
    return true;
  }
  function bootstrap(target) {
    var control = target.closest('[data-bs-toggle], [data-toggle], [data-bs-dismiss], [data-dismiss]');
    if (!control) return false;
    var kind = control.getAttribute("data-bs-toggle") || control.getAttribute("data-toggle");
    var dismiss = control.getAttribute("data-bs-dismiss") || control.getAttribute("data-dismiss");
    if (dismiss) {
      var closing = control.closest("." + dismiss);
      if (closing) { hide(closing, ["show"]); return true; }
      return false;
    }
    if (kind === "dropdown") {
      var menu = control.nextElementSibling && control.nextElementSibling.classList.contains("dropdown-menu")
        ? control.nextElementSibling : (control.parentElement ? control.parentElement.querySelector(".dropdown-menu") : null);
      if (!menu) return false;
      var open = toggle(menu, ["show"]);
      setClass(control.parentElement, "show", open);
      setAttr(control, "aria-expanded", open ? "true" : "false");
      return true;
    }
    if (kind === "collapse" || kind === "modal" || kind === "offcanvas") {
      var panels = panelsOf(control);
      if (!panels.length) return false;
      var opened = false;
      for (var i = 0; i < panels.length; i++) opened = toggle(panels[i], ["show"]) || opened;
      setAttr(control, "aria-expanded", opened ? "true" : "false");
      setClass(control, "collapsed", kind === "collapse" && !opened);
      return true;
    }
    return false;
  }
  function disclosure(target) {
    var control = target.closest("[aria-controls], [aria-expanded]");
    if (!control) return false;
    var panels = panelsOf(control);
    if (!panels.length && control.hasAttribute("aria-expanded")) {
      var next = control.nextElementSibling;
      var item = control.closest("li");
      var nested = item ? item.querySelector(":scope > ul, :scope > ol, :scope > div") : null;
      if (nested && nested !== control && !nested.contains(control)) panels = [nested];
      else if (next) panels = [next];
    }
    if (!panels.length) return false;
    var opened = false;
    for (var i = 0; i < panels.length; i++) opened = toggle(panels[i], ["open", "is-open", "show"]) || opened;
    setAttr(control, "aria-expanded", opened ? "true" : "false");
    return true;
  }
  // A WordPress-style menu: an item whose link has a list of links under it.
  function submenu(target) {
    var link = target.closest("a, button");
    var item = link ? link.closest("li") : null;
    if (!item) return false;
    var nested = item.querySelector(":scope > ul, :scope > ol, :scope > .sub-menu, :scope > .dropdown-menu");
    if (!nested || nested.contains(link)) return false;
    var opened = toggle(nested, ["show", "open"]);
    setClass(item, "open", opened);
    return true;
  }
  function menuButton(target) {
    var control = target.closest("button, [role='button']");
    if (!control) return false;
    var words = ((typeof control.className === "string" ? control.className : "") + " " + (control.getAttribute("aria-label") || "") + " " + (control.id || "")).toLowerCase();
    if (!/menu[-_ ]?toggle|nav[-_ ]?toggle|navbar-toggler|hamburger|burger|open menu|mobile[-_ ]?menu/.test(words)) return false;
    var panel = control.nextElementSibling;
    if (!panel || panel.tagName === "SCRIPT") {
      var header = control.closest("header, nav") || control.parentElement;
      var candidates = header ? all("nav, ul, [class*='menu']", header) : [];
      for (var i = 0; i < candidates.length; i++) if (!candidates[i].contains(control) && !visible(candidates[i])) { panel = candidates[i]; break; }
    }
    if (!panel) return false;
    var opened = toggle(panel, ["open", "is-open", "active"]);
    setClass(control, "is-active", opened);
    setAttr(control, "aria-expanded", opened ? "true" : "false");
    return true;
  }

  function click(event) {
    var target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    // The browser's own fold-out: let it open.
    if (target.closest("summary")) return;
    // The page's own boxes: typing into them goes nowhere and harms nothing.
    if (target.closest("input, textarea, select, label")) return;
    event.preventDefault();
    if (carousel(target) || elementor(target) || tabs(target) || bootstrap(target) || disclosure(target) || submenu(target) || menuButton(target) || scroller(target)) {
      event.stopPropagation();
      api.post({ type: "hand", handled: true });
      return;
    }
    var link = target.closest("a[href]");
    var href = link ? link.getAttribute("href") || "" : "";
    if (href.length > 1 && href.charAt(0) === "#") {
      var destination = byId(href.slice(1));
      if (destination) {
        window.scrollTo({ top: window.scrollY + destination.getBoundingClientRect().top - 24, behavior: "smooth" });
        api.post({ type: "hand", handled: true });
        return;
      }
    }
    if (link && href && href.charAt(0) !== "#" && href.indexOf("javascript:") !== 0) {
      api.post({ type: "hand", handled: false, reason: "link" });
      return;
    }
    var pressable = target.closest("button, [role='button'], [role='tab'], [aria-expanded], a, [data-dw-script-driven], [class*='toggle'], [class*='arrow'], [class*='slider'], [class*='carousel']");
    if (pressable) api.post({ type: "hand", handled: false, reason: "script" });
  }

  function setTool(next) {
    tool = next === "hand" ? "hand" : "select";
    if (document.documentElement) document.documentElement.classList.toggle("dw-hand", tool === "hand");
    if (tool === "hand") api.stopEdit();
  }

  return {
    active: function () { return tool === "hand"; },
    setTool: setTool,
    click: click,
    reset: reset,
    restoreIn: restoreIn,
    changed: function () { return changes.length > 0; }
  };
}
`;
