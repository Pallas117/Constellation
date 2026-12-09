import type http from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketServer } from "ws";

// Several WebSocket paths on one HTTP server need one `upgrade` listener that picks the server by
// path. Given `{ server, path }`, every WebSocketServer handles every upgrade and the ones whose
// path doesn't match answer it with HTTP 400, which kills a socket the matching one has just
// accepted (the client reads the 400 as a bad frame and closes with 1006). GAU-201.
/**
 * Result of the pre-handshake check: allow and pass a value to the connection, refuse with an
 * HTTP status, or drop: destroy the socket with no response at all (a client CyberTiger has
 * blocked or rate-limited gets nothing to read, as VC-011 asks).
 */
export type UpgradeDecision<T> =
  | { allow: true; context: T }
  | { allow: false; status: 400 | 401 | 403 }
  | { allow: false; drop: true };
/** `knownPath` is false for an upgrade to a path no server handles: the guard still screens it
 * (CyberTiger counts and blocks probes on any path) and should answer 400. */
export type UpgradeGuard<T> = (req: http.IncomingMessage, knownPath: boolean) => Promise<UpgradeDecision<T>>;

export function routeUpgrades<T = undefined>(
  server: http.Server,
  routes: ReadonlyMap<string, WebSocketServer>,
  guard?: UpgradeGuard<T>,
): void {
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = req.url ?? "/";
    const query = url.indexOf("?");
    const wss = routes.get(query === -1 ? url : url.slice(0, query));
    if (!guard) {
      if (!wss) {
        reject(socket, 400, "Bad Request");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      return;
    }
    // Origin, session and role are checked BEFORE the handshake: a refused client never gets a
    // WebSocket (nothing to hold open, no frames parsed). The guard's context (the auth) is
    // passed as the third "connection" argument.
    socket.on("error", () => socket.destroy());
    guard(req, wss !== undefined).then(
      (decision) => {
        if (!decision.allow && "drop" in decision) {
          socket.destroy();
          return;
        }
        if (!decision.allow || !wss) {
          // An unknown path is never upgraded, whatever the guard said.
          const status = decision.allow ? 400 : decision.status;
          reject(socket, status, STATUS_TEXT[status]);
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, decision.context));
      },
      () => reject(socket, 401, "Unauthorized"),
    );
  });
}

const STATUS_TEXT: Record<400 | 401 | 403, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden" };

/** Answer on the raw socket with a bodyless status (400 is what ws itself sends), then close. */
function reject(socket: Duplex, status: number, reason: string): void {
  socket.on("error", () => socket.destroy());
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
