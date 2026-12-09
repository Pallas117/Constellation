/**
 * A numeric setting from the environment, or the fallback when it is unset, empty, not a finite
 * number, or outside [min, max]. Number("") is 0 and Number("4500O") is NaN: used raw, an empty
 * SWAP_BALANCE_INTERVAL_MS made setInterval fire every millisecond and an empty PROXY_PORT bound a
 * random port (bug sweep 2026-12-09 #2).
 */
export function envNumber(
  raw: string | undefined,
  fallback: number,
  { min = -Infinity, max = Infinity, integer = false }: { min?: number; max?: number; integer?: boolean } = {},
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  if (integer && !Number.isInteger(value)) return fallback;
  return value;
}

/** A TCP port from the environment (1-65535), else the fallback. */
export const envPort = (raw: string | undefined, fallback: number): number =>
  envNumber(raw, fallback, { min: 1, max: 65_535, integer: true });
