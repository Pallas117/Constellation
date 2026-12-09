import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// better-auth, @better-auth/core and @better-auth/passkey must resolve to ONE copy of one version (review of #388,
// I-5). With two copies of core, the passkey plugin's `instanceof APIError` misses our hooks' refusals and turns the
// 428 PASSKEY_STEP_UP_REQUIRED and the user-verification messages into generic 400/500 errors.
const lock = JSON.parse(readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8")) as {
  packages: Record<string, { version?: string }>;
};
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  dependencies?: Record<string, string>;
};
const NAMES = ["better-auth", "@better-auth/core", "@better-auth/passkey"];

test("package-lock.json holds a single copy of each better-auth package, all on one version", () => {
  const versions = new Set<string>();
  for (const name of NAMES) {
    const copies = Object.keys(lock.packages).filter((key) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`));
    assert.deepEqual(copies, [`node_modules/${name}`], `${name}: exactly one top-level copy`);
    const version = lock.packages[`node_modules/${name}`]?.version;
    assert.ok(version, `${name} has a version`);
    versions.add(version);
  }
  assert.equal(versions.size, 1, `one version for ${NAMES.join(", ")}: ${[...versions].join(", ")}`);
});

test("package.json pins the three better-auth packages to the same exact version", () => {
  const specs = NAMES.map((name) => pkg.dependencies?.[name]);
  for (const [i, spec] of specs.entries()) assert.match(spec ?? "", /^\d+\.\d+\.\d+$/, `${NAMES[i]} is an exact version`);
  assert.equal(new Set(specs).size, 1, `same version: ${specs.join(", ")}`);
});
