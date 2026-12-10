import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MIN_AUTH_SECRET_LENGTH, assertAuthSecret, authSecretProblem } from "./auth-secret.js";

const GOOD = "a".repeat(MIN_AUTH_SECRET_LENGTH);

test("VC-004: production needs a BETTER_AUTH_SECRET of at least 32 characters", () => {
  assert.match(authSecretProblem({ NODE_ENV: "production" }) ?? "", /not set/);
  assert.match(authSecretProblem({ NODE_ENV: "production", BETTER_AUTH_SECRET: "   " }) ?? "", /not set/);
  assert.match(authSecretProblem({ NODE_ENV: "production", BETTER_AUTH_SECRET: GOOD.slice(1) }) ?? "", /shorter than 32/);
  assert.equal(authSecretProblem({ NODE_ENV: "production", BETTER_AUTH_SECRET: GOOD }), null);
});

test("VC-004: outside production the check does not apply", () => {
  assert.equal(authSecretProblem({}), null);
  assert.equal(authSecretProblem({ NODE_ENV: "development" }), null);
  assert.equal(authSecretProblem({ NODE_ENV: "test", BETTER_AUTH_SECRET: "short" }), null);
});

test("VC-004: the error never contains the secret", () => {
  const secret = "s3cr3t-value-x";
  assert.throws(() => assertAuthSecret({ NODE_ENV: "production", BETTER_AUTH_SECRET: secret }), (error: Error) => {
    assert.match(error.message, /refusing to start/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
});

test("VC-004: loading the auth module in production without a secret exits non-zero", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" };
  delete env.BETTER_AUTH_SECRET;
  const run = spawnSync(process.execPath, ["--import", "tsx", "-e", "await import('./backend/better-auth.ts')"], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /refusing to start: BETTER_AUTH_SECRET is not set/);
});
