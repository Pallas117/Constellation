const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
const lowCapacity = Boolean(connection?.saveData || (Number.isFinite(navigator.deviceMemory) && navigator.deviceMemory <= 2));
if (lowCapacity) document.documentElement.classList.add("low-capacity");

// Keep the last decoded frame during a scroll. CSS still moves the camera with the page.
let scrolling = false;
const resumeMotion = [];
function settled() {
  scrolling = false;
  for (const sync of resumeMotion) sync();
}
let settleTimer;
document.addEventListener("scroll", () => {
  if (!scrolling) {
    scrolling = true;
    for (const sync of resumeMotion) sync();
  }
  // Trackpad bursts can dispatch a separate scrollend for every small movement.
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settled, 140);
}, { passive: true });
window.addEventListener("pageshow", settled);
const film = document.querySelector(".hero .film");
if (film && typeof IntersectionObserver === "function") {
  const stage = film.closest(".hero-stage");
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  let visible = false;
  const sync = () => {
    if (!motion.matches) stage.removeAttribute("data-playing");
    if (visible && !scrolling && !document.hidden && motion.matches && film.offsetWidth && film.querySelector("source")) {
      film.play().catch(() => stage.removeAttribute("data-playing"));
    } else film.pause();
  };
  film.addEventListener("playing", () => stage.setAttribute("data-playing", ""));
  film.addEventListener("error", () => stage.removeAttribute("data-playing"));
  // Swapping in the poster on pause would jump back to the opening frame.
  resumeMotion.push(sync);
  new IntersectionObserver(entries => { visible = entries.at(-1).isIntersecting; sync(); }).observe(stage);
  motion.addEventListener?.("change", sync);
  document.addEventListener("visibilitychange", sync);
}
const intro = document.querySelector(".descent-art");
if (intro?.pauseAnimations && typeof IntersectionObserver === "function") {
  let visible = false;
  const sync = () => {
    if (visible && !scrolling && !document.hidden) intro.unpauseAnimations();
    else intro.pauseAnimations();
  };
  resumeMotion.push(sync);
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(entries => { visible = entries.at(-1).isIntersecting; sync(); }).observe(intro);
}

// Consent is scoped to this document. No tracking cookie, persistent ID or URL parameters.
const choice = document.querySelector("[data-usage]");
if (choice && crypto.randomUUID && !navigator.globalPrivacyControl && navigator.doNotTrack !== "1") {
  const toggle = choice.querySelector("button");
  let visit;
  const sent = new Set();
  const record = action => {
    if (!visit || sent.has(action) || navigator.globalPrivacyControl || navigator.doNotTrack === "1") return;
    sent.add(action);
    fetch("/api/live-usage", {
      method: "POST", keepalive: true, credentials: "omit", referrerPolicy: "no-referrer",
      mode: "same-origin", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, visit, consent: true }),
    }).catch(() => {});
  };
  function consent(allow) {
    visit = allow ? crypto.randomUUID() : null;
    sent.clear();
    toggle.setAttribute("aria-pressed", String(allow));
    toggle.textContent = allow ? "Stop analytics" : "Allow analytics";
    if (allow) record("live_view_opted_in");
  }
  toggle.addEventListener("click", () => consent(!visit));
  window.addEventListener("pagehide", () => consent(false));
  document.querySelector(".field-pilot")?.addEventListener("click", () => record("pilot_brief_clicked"));
  document.addEventListener("field-rotated", () => record("live_field_rotated"));
  choice.hidden = false;
}

let root = document.querySelector("[data-live-view]");

if (root) {
  let failed = false;
  let timer, expiry;
  let due = 0;
  let expires = Infinity;
  let busy = false;
  let paused = false;
  let scene, pending, loading = false;
  let near = typeof IntersectionObserver !== "function";
  async function project() {
    if (!pending || !near || loading || lowCapacity || !window.Worker) return;
    loading = true;
    try {
      const { mountField } = await import("./field-scene.js");
      if (!pending || !near) return;
      scene ??= mountField(root);
      scene.update(pending.field, performance.now() - pending.start);
    } catch {
      scene?.dispose();
      scene = null;
    } finally { loading = false; }
  }
  function fallback() {
    pending = null;
    scene?.dispose();
    scene = null;
  }
  const visibility = typeof IntersectionObserver === "function" && new IntersectionObserver(entries => {
    if (entries.at(-1).target === root) root.toggleAttribute("data-away", !entries.at(-1).isIntersecting);
  });
  // Trace just ahead of entry, but keep the wind paused until the model is visible.
  const approach = visibility && new IntersectionObserver(entries => {
    if (entries.at(-1).target !== root) return;
    near = entries.at(-1).isIntersecting;
    if (near) project();
  }, { rootMargin: "640px 0px" });

  // Adjust playback without resetting the phase. The SVG remains usable without this API.
  function tune() {
    const speed = Number(root.dataset.speed);
    const rate = Math.max(0.5, Math.min(2, speed / 450));
    const stream = root.querySelector(".wind-stream");
    for (const animation of stream?.getAnimations?.() ?? []) animation.updatePlaybackRate?.(rate);
  }
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener?.("change", tune);

  const bind = () => {
    const refresh = root?.querySelector("[data-live-refresh]");
    if (!refresh || refresh.dataset.bound) return;
    refresh.dataset.bound = "true";
    root.addEventListener("field-unavailable", fallback);
    if (visibility) {
      visibility.disconnect();
      visibility.observe(root);
      approach.disconnect();
      approach.observe(root);
    }
    const motion = root.querySelector("[data-live-motion]");
    if (motion) {
      const sync = () => {
        root.toggleAttribute("data-paused", paused);
        motion.textContent = paused ? "Play motion" : "Pause motion";
      };
      motion.hidden = false;
      motion.addEventListener("click", () => { paused = !paused; sync(); });
      sync();
      tune();
    }
    refresh.addEventListener("click", () => poll());
  };

  // Keep the wind animation timeline and keyboard focus through successive measurements.
  function show(payload) {
    const template = document.createElement("template");
    template.innerHTML = payload.html;
    const next = template.content.querySelector("[data-live-view]");
    if (!next?.querySelector("[data-live-refresh]")) throw new Error("Invalid view");
    if (root.dataset.flow && next.dataset.flow) {
      for (const [selector, attr] of [[".field-tail", "transform"], [".polar-band", "stroke-width"]]) {
        root.querySelector(selector).setAttribute(attr, next.querySelector(selector).getAttribute(attr));
      }
      root.dataset.flow = next.dataset.flow;
      root.dataset.speed = next.dataset.speed;
      tune();
      for (const selector of [".live-telemetry", ".chip", ".live-frame-status .src"]) {
        const node = root.querySelector(selector);
        const update = next.querySelector(selector);
        if (!node.isEqualNode(update)) node.replaceWith(update);
      }
    } else {
      fallback();
      root.replaceWith(next);
      root = next;
    }
  }

  function unverified(label) {
    clearTimeout(expiry);
    expires = Infinity;
    due = 0;
    fallback();
    const chip = root.querySelector(".chip");
    if (!chip || !root.dataset.flow) return;
    root.dataset.flow = "still";
    chip.className = "chip stale";
    chip.textContent = label;
    root.querySelector(".live-telemetry").hidden = true;
    root.querySelector(".live-frame-status .src").textContent = "Last frame · readings unverified";
  }

  const poll = async () => {
    if (busy || document.hidden) return;
    clearTimeout(timer);
    busy = true;
    const refresh = root?.querySelector("[data-live-refresh]");
    if (refresh) {
      refresh.disabled = true;
      refresh.textContent = "Refreshing…";
    }
    const start = performance.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_500); // allow the Worker's 4 s timeout and KV fallback
    try {
      // The timestamp prevents an intermediary from replaying a prior HTML envelope. liveWeather still deduplicates
      // NOAA requests behind the Worker cache, so this is not an upstream request per browser poll.
      const requested = Date.now();
      const response = await fetch(`/api/space-weather/view?live=${requested}`, {
        cache: "no-store", credentials: "omit", mode: "same-origin", redirect: "error",
        headers: { accept: "application/json", "cache-control": "no-cache" }, signal: controller.signal,
      });
      if (!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type"))) throw new Error("Invalid view response");
      const payload = await response.json();
      // Include transit time and time asleep, even where performance.now() stops during sleep.
      const lifetime = payload.validForMs ?? Infinity;
      const remaining = lifetime - Math.max(Date.now() - requested, performance.now() - start);
      if (!(remaining > 0)) {
        unverified("Expired · retrying");
        failed = true;
        return;
      }
      show(payload);
      clearTimeout(expiry);
      expires = Date.now() + remaining;
      if (Number.isFinite(remaining)) expiry = setTimeout(() => {
        unverified("Expired · refreshing");
        poll();
      }, remaining);
      if (payload.field && root.dataset.flow && root.dataset.flow !== "still") {
        pending = { field: payload.field, start };
        project();
      } else fallback();
      failed = false;
    } catch {
      unverified("Offline · retrying");
      failed = true;
    } finally {
      clearTimeout(timeout);
      busy = false;
      const currentRefresh = root?.querySelector("[data-live-refresh]");
      if (currentRefresh) {
        currentRefresh.disabled = false;
        currentRefresh.textContent = failed || !root.dataset.flow ? "Try again" : "Refresh";
      }
      bind();
      const delay = failed ? 60_000 : 30_000;
      due = Date.now() + delay;
      if (!document.hidden) timer = setTimeout(poll, delay);
    }
  };

  function resume() {
    clearTimeout(timer);
    if (document.hidden || busy) return;
    const now = Date.now();
    if (now >= expires || (now >= due && !failed)) {
      unverified("Checking readings…");
      poll();
    } else if (failed) poll();
    else timer = setTimeout(poll, due - now);
  }
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("pageshow", event => { if (event.persisted) resume(); });
  window.addEventListener("online", resume);
  bind();
  poll();
}
