import assert from "node:assert/strict";
import test from "node:test";
import { readConfig } from "../src/server/config.js";

test("uses safe defaults", () => {
  const config = readConfig({ cwd: "/workspace/project" });
  assert.equal(config.command, "vibe");
  assert.equal(config.approvalPolicy, "accept-edits");
  assert.equal(config.maxTurns, 30);
  assert.equal(config.timeoutSec, 1800);
  assert.equal(config.trustWorkspace, true);
});

test("rejects invalid policies, limits, and managed environment overrides", () => {
  assert.throws(() => readConfig({ cwd: "/workspace/project", approvalPolicy: "sometimes" }), /approvalPolicy/);
  assert.throws(() => readConfig({ cwd: "/workspace/project", maxTurns: 0 }), /maxTurns/);
  assert.throws(() => readConfig({ cwd: "/workspace/project", env: { VIBE_HOME: "/tmp/other" } }), /vibeHome/);
  assert.throws(() => readConfig({}), /cwd/);
});
