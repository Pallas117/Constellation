/**
 * One replay process at a time across the server (GAU-299). A replay takes 330–470 MB, so the
 * operator console's and the API's must not run side by side.
 */
export const MAX_WAITING = 3;

/** Too many replays are already waiting; safe to try again shortly. */
export class ReplayBusy extends Error {}

let last: Promise<unknown> = Promise.resolve();
let pending = 0;

export function queueReplay<T>(run: () => Promise<T>): Promise<T> {
  if (pending > MAX_WAITING) return Promise.reject(new ReplayBusy("too many replays are waiting"));
  pending += 1;
  const mine = last.then(run).finally(() => {
    pending -= 1;
  });
  last = mine.catch(() => undefined);
  return mine;
}
