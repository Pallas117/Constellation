const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
const lowCapacity = Boolean(connection?.saveData || (Number.isFinite(navigator.deviceMemory) && navigator.deviceMemory <= 2));
if (lowCapacity) document.documentElement.classList.add("low-capacity");

let root = document.querySelector("[data-live-view]");

if (root) {
  let failures = 0;
  let timer;
  let busy = false;

  const bind = () => {
    const refresh = root?.querySelector("[data-live-refresh]");
    if (!refresh || refresh.dataset.bound) return;
    refresh.dataset.bound = "true";
    refresh.addEventListener("click", () => {
      clearTimeout(timer);
      poll();
    });
  };

  const poll = async () => {
    if (busy) return;
    busy = true;
    const refresh = root?.querySelector("[data-live-refresh]");
    if (refresh) {
      refresh.disabled = true;
      refresh.textContent = "Refreshing…";
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_500);
    try {
      // The timestamp prevents an intermediary from replaying a prior HTML envelope. liveWeather still deduplicates
      // NOAA requests behind the Worker cache, so this is not an upstream request per browser poll.
      const response = await fetch(`/api/space-weather/view?live=${Date.now()}`, { cache: "no-store", headers: { accept: "application/json", "cache-control": "no-cache" }, signal: controller.signal });
      if (!response.ok) throw new Error(`view ${response.status}`);
      const payload = await response.json();
      if (typeof payload.html === "string" && payload.html) {
        root.outerHTML = payload.html;
        root = document.querySelector("[data-live-view]");
      }
      failures = 0;
    } catch {
      failures = Math.min(failures + 1, 3);
    } finally {
      clearTimeout(timeout);
      busy = false;
      const currentRefresh = root?.querySelector("[data-live-refresh]");
      if (currentRefresh) {
        currentRefresh.disabled = false;
        currentRefresh.textContent = "Refresh";
      }
      bind();
      timer = setTimeout(poll, Math.min(60_000, 30_000 * 2 ** failures));
    }
  };

  bind();
  poll();
}
