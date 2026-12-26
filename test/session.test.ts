import assert from "node:assert/strict";
import test from "node:test";
import { canResumeSession, createSessionParams, parseAcpSessionParams, parseSessionParams, sessionCodec } from "../src/server/session.js";

const ID = "123e4567-e89b-42d3-a456-426614174000";

test("round-trips valid session params", () => {
  const session = createSessionParams(ID, "/workspace/project", "/workspace/vibe-home");
  assert.deepEqual(sessionCodec.deserialize(sessionCodec.serialize(session)), session);
  assert.equal(sessionCodec.getDisplayId(session), ID);
  assert.equal(canResumeSession(session, "/workspace/project", "/workspace/vibe-home"), true);
});

test("rejects malformed or cross-workspace sessions", () => {
  assert.equal(parseSessionParams({ version: 1, sessionId: "short", cwd: "/workspace/project", vibeHome: "/home/vibe" }), null);
  assert.equal(parseSessionParams({ version: 1, sessionId: ID, cwd: "relative", vibeHome: "/home/vibe" }), null);
  const session = createSessionParams(ID, "/workspace/project", "/home/vibe");
  assert.equal(canResumeSession(session, "/workspace/other", "/home/vibe"), false);
  assert.equal(canResumeSession(session, "/workspace/project", "/home/other"), false);
});

test("the codec keeps CLI and ACP session params apart", () => {
  const acp = { runtimeSessionName: "acpx:v2:x", acpSessionId: ID, agent: "custom", cwd: "/workspace/project", stateDir: "/state" };
  assert.deepEqual(sessionCodec.deserialize(acp), acp);
  assert.deepEqual(sessionCodec.serialize(acp), acp);
  assert.equal(sessionCodec.getDisplayId(acp), "acpx:v2:x");
  assert.equal(parseSessionParams(acp), null, "ACP params are never CLI params");
  const cli = createSessionParams(ID, "/workspace/project", "/home/vibe");
  assert.equal(parseAcpSessionParams(cli), null, "CLI params are never ACP params");
  assert.equal(sessionCodec.deserialize({ unrelated: true }), null);
  assert.equal(sessionCodec.deserialize(null), null);
});
