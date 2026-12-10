// The home page's black-hole film, decided on the server because the site runs no scripts (Josh, 10 Dec 2026: "too
// heavy to run on some laptops"; measured: the film is the one cost at rest). Browsers that ask to save data
// (Save-Data: on) or report 4 GB of memory or less (Device-Memory, a Chromium client hint sent once Accept-CH asks for
// it, so from the second page view) get the still frame: no film download, no decoding. Nothing here is stored or logged.
// Reduced motion is handled in the page itself (<source media="(prefers-reduced-motion: no-preference)">).
export const FILM = "/assets/media/blackhole-720p.mp4";
export const FILM_HINTS = { "accept-ch": "Device-Memory, Sec-CH-Device-Memory", vary: "Save-Data, Device-Memory, Sec-CH-Device-Memory" };

/** True unless the request asks to save data or reports 4 GB of memory or less. */
export function filmWanted(headers) {
  if ((headers.get("save-data") ?? "").trim().toLowerCase() === "on") return false;
  const memory = Number.parseFloat(headers.get("sec-ch-device-memory") ?? headers.get("device-memory") ?? "");
  return !(Number.isFinite(memory) && memory <= 4);
}

/** The page with every film source removed: the <picture> keeps its still, the <video> shows its poster. */
export const stillOnly = (html) => html.replace(/<source\b[^>]*blackhole-720p\.mp4[^>]*>\s*/g, "");
