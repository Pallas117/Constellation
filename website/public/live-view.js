const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
const lowCapacity = Boolean(connection?.saveData || (Number.isFinite(navigator.deviceMemory) && navigator.deviceMemory <= 2));
if (lowCapacity) document.documentElement.classList.add("low-capacity");

let root = document.querySelector("[data-live-view]");

if (root) {
  let failures = 0;
  let timer;
  let busy = false;
  let paused = false;
  const visibility = typeof IntersectionObserver === "function" && new IntersectionObserver(entries => {
    root.toggleAttribute("data-away", !entries.at(-1).isIntersecting);
  });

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
    if (visibility) {
      visibility.disconnect();
      visibility.observe(root);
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
    refresh.addEventListener("click", () => {
      clearTimeout(timer);
      poll();
    });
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
      root.replaceWith(next);
      root = next;
    }
  }

  const poll = async () => {
    if (busy) return;
    busy = true;
    const refresh = root?.querySelector("[data-live-refresh]");
    if (refresh) {
      refresh.disabled = true;
      refresh.textContent = "Refreshing…";
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_500); // allow the Worker's 4 s timeout and KV fallback
    try {
      // The timestamp prevents an intermediary from replaying a prior HTML envelope. liveWeather still deduplicates
      // NOAA requests behind the Worker cache, so this is not an upstream request per browser poll.
      const response = await fetch(`/api/space-weather/view?live=${Date.now()}`, { cache: "no-store", headers: { accept: "application/json", "cache-control": "no-cache" }, signal: controller.signal });
      if (!response.ok) throw new Error(`view ${response.status}`);
      const payload = await response.json();
      show(payload);
      failures = 0;
    } catch {
      const chip = root.querySelector(".chip");
      if (chip && root.dataset.flow) {
        root.dataset.flow = "still";
        chip.className = "chip stale";
        chip.textContent = "Offline · retrying";
        root.querySelector(".live-telemetry").hidden = true;
        root.querySelector(".live-frame-status .src").textContent = "Last frame · readings unverified";
      }
      failures = Math.min(failures + 1, 3);
    } finally {
      clearTimeout(timeout);
      busy = false;
      const currentRefresh = root?.querySelector("[data-live-refresh]");
      if (currentRefresh) {
        currentRefresh.disabled = false;
        currentRefresh.textContent = failures || !root.dataset.flow ? "Try again" : "Refresh";
      }
      bind();
      timer = setTimeout(poll, Math.min(60_000, 30_000 * 2 ** failures));
    }
  };

  bind();
  poll();
}
