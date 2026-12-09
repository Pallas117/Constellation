// Test helper: requests sent exactly as written. fetch() (and URL) clean a path before it leaves the client
// (`..` and `%2e%2e` segments resolved, `//` kept or folded depending on the runtime), so a test of a path guard
// written with fetch never sends the path it means to. node:http sends the request line verbatim, the way
// `curl --path-as-is` or an attacker's own client would. Loopback only: tests aim it at an ephemeral port.
import http from "node:http";

export interface RawReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface RawRequest {
  port: number;
  /** The path sent on the request line, byte for byte (no cleaning, no re-encoding). */
  path: string;
  host?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Sends one request with the path untouched and collects the whole answer. */
export function rawRequest({ port, path, host = "127.0.0.1", method = "GET", headers = {}, body }: RawRequest): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** How a rewritten path is spelled. Each one resolves to the same route once a server or router cleans it. */
export type RawPathKind = "dot-dot" | "pct-dot-lower" | "pct-dot-upper" | "dot-dot-backslash" | "double-slash";

export interface RawPathVariant {
  kind: RawPathKind;
  path: string;
}

/**
 * The rewritten spellings of `route` under `base` (e.g. base "/api/auth", route "/get-session"):
 * `..`, `%2e%2e`, `%2E%2E` and `..%5c` after a decoy segment, and an empty segment (`//`). The decoy defaults to
 * "sign-in", a prefix some guards exempt, so a guard that matches the raw path is tempted to wave the request through.
 */
export function rawPathVariants(base: string, route: string, decoy = "sign-in"): RawPathVariant[] {
  const rest = route.replace(/^\/+/, "");
  return [
    { kind: "dot-dot", path: `${base}/${decoy}/../${rest}` },
    { kind: "pct-dot-lower", path: `${base}/${decoy}/%2e%2e/${rest}` },
    { kind: "pct-dot-upper", path: `${base}/${decoy}/%2E%2E/${rest}` },
    { kind: "dot-dot-backslash", path: `${base}/${decoy}/..%5c${rest}` },
    { kind: "double-slash", path: `${base}//${rest}` },
  ];
}
