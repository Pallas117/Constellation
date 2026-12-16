/**
 * What an organisation has bought. Plans are separate from roles: a role says
 * what a person may do in Gauss (backend/rbac.ts); a plan says what their
 * organisation's API keys may do.
 *
 * Commercial context (Linear P-GAU-7 / P-GAU-12): the data API is sold
 * sales-led as part of the Fleet Integration pilot, not self-serve. These
 * limits exist for pilot evidence, fair use and invoicing, not price tiers.
 */
export type Plan = "free" | "pilot" | "enterprise";

export interface PlanLimits {
  /** Whether the organisation's keys may call /api/v1/data at all. */
  api: boolean;
  requestsPerMinute: number;
  requestsPerDay: number;
  /** Longest history window a single request may ask for. */
  maxLookbackMs: number;
  /**
   * Data points the organisation may receive per UTC day (a history point, a latest point or a
   * trust record each count one). The request quota alone let one pilot key pull 50,000 full-day
   * histories (61 MB each) a day: about 90 TB a month. 2 million points is ~9x a heavy operator
   * (latest every 5 s plus a 720-point history every 5 min, ~225k points a day).
   */
  pointsPerDay: number;
  /**
   * Logs per UTC day the organisation may have scored against a stored space-weather window
   * (GAU-299). Each can cost a replay: about 20 s of one CPU core and 330–470 MB.
   */
  replaysPerDay: number;
}

const HOUR = 60 * 60 * 1000;

export const PLANS: Readonly<Record<Plan, PlanLimits>> = {
  free: { api: false, requestsPerMinute: 0, requestsPerDay: 0, maxLookbackMs: 0, pointsPerDay: 0, replaysPerDay: 0 },
  pilot: { api: true, requestsPerMinute: 60, requestsPerDay: 50_000, maxLookbackMs: 24 * HOUR, pointsPerDay: 2_000_000, replaysPerDay: 50 },
  enterprise: { api: true, requestsPerMinute: 600, requestsPerDay: 500_000, maxLookbackMs: 24 * HOUR, pointsPerDay: 20_000_000, replaysPerDay: 200 },
};

export function isPlan(value: unknown): value is Plan {
  return value === "free" || value === "pilot" || value === "enterprise";
}
