import test from "node:test";
import assert from "node:assert/strict";
import { fieldAges } from "./data-flow.js";
import type { CanonicalSpaceWeatherPoint } from "../types.js";

// GAU-293: when the completed 3-hour Kp wins the max() rule, kpObservedAt is the interval
// start, so a current Kp read as hours old. kpAsOf says when the reading was last confirmed.
test("GAU-293: Kp age follows kpAsOf when the running estimate is updating", () => {
  const now = Date.parse("2027-01-01T03:00:00Z");
  const point = {
    indices: { kpObservedAt: "2027-01-01T00:00:00Z", kpAsOf: "2027-01-01T02:59:00Z", dstObservedAt: null },
  } as unknown as CanonicalSpaceWeatherPoint;
  assert.equal(fieldAges(point, now).kp, 60_000);
});

test("GAU-293: Kp age falls back to kpObservedAt without kpAsOf", () => {
  const now = Date.parse("2027-01-01T03:00:00Z");
  const point = {
    indices: { kpObservedAt: "2027-01-01T00:00:00Z", kpAsOf: null, dstObservedAt: null },
  } as unknown as CanonicalSpaceWeatherPoint;
  assert.equal(fieldAges(point, now).kp, 10_800_000);
});
