/**
 * The link guardian's decision, kept pure so it can be tested without pinging anything.
 *
 * One lost ping used to switch the backend to AIRGAP, and in AIRGAP the ingest loop skips every
 * external fetch until the next check 30 s later. On the hotspot that happened 405 times in the
 * live log (4 Nov 2026: 17% of checks read AIRGAP, most of them a single lost ping). Now AIRGAP
 * needs AIRGAP_AFTER failed checks in a row; until then the last mode holds.
 */
export type ConnectivityMode = "CLOUD" | "SAT" | "AIRGAP";

export const AIRGAP_AFTER = 2; // consecutive failed checks (30 s apart) before fetches stop
export const SAT_LATENCY_MS = 150;

export interface LinkState {
  mode: ConnectivityMode;
  latencyMs: number;
  failures: number;
}

/** latencyMs is the ping's round trip, or null when the ping failed. */
export function nextLinkState(prev: LinkState, latencyMs: number | null): LinkState {
  if (latencyMs === null) {
    const failures = prev.failures + 1;
    return failures >= AIRGAP_AFTER
      ? { mode: "AIRGAP", latencyMs: -1, failures }
      : { mode: prev.mode, latencyMs: prev.latencyMs, failures };
  }
  return { mode: latencyMs < SAT_LATENCY_MS ? "CLOUD" : "SAT", latencyMs, failures: 0 };
}

/** How long one link check waits for its ping reply. */
export const PING_TIMEOUT_MS = 2000;

/**
 * The ping for one link check. `-W` is in milliseconds on macOS and the BSDs but in seconds on
 * Linux (iputils), so the same "-W 2000" waited up to 2000 s (33 min) on Linux. Every gate run on
 * Talos stalled there on 18 Nov 2026: a test imports the backend, the link guardian pings on start,
 * and the gate sandbox gets no ICMP reply. connectivity.ts also kills the child after a second more.
 */
export function pingCommand(host: string, platform: NodeJS.Platform = process.platform): string {
  const bsd = platform === "darwin" || platform === "freebsd" || platform === "openbsd" || platform === "netbsd";
  const wait = bsd ? PING_TIMEOUT_MS : Math.ceil(PING_TIMEOUT_MS / 1000);
  return `ping -c 1 -W ${wait} ${host}`;
}

/** One probe: the round trip in ms, or null when it got no answer. It may also throw. */
export type LinkProbe = () => Promise<number | null>;

/**
 * One link check's latency: the ping, or when the ping gets no answer, a TCP connect to an HTTPS host.
 * 12 Dec 2026: the DigitalOcean hub's sandboxed unit got no ICMP reply while HTTPS worked, so the
 * guardian read AIRGAP and the ingest loop skipped every fetch for 11 h. The fetchers use TCP 443,
 * so that is the test that matters; ping stays first because it costs nothing extra on the hotspot.
 * A probe that throws counts as no answer.
 */
export async function probeLink(ping: LinkProbe, tcp: LinkProbe): Promise<number | null> {
  const safe = async (p: LinkProbe) => {
    try {
      return await p();
    } catch {
      return null;
    }
  };
  return (await safe(ping)) ?? (await safe(tcp));
}
