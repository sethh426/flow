import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildPatchArtifact } from "./isolated-patch-task.mjs";

const sourceBytes = Buffer.from('export function workerPatchProof() {\n  return "baseline";\n}\n');
const valid = {
  sourceBytes,
  environment: { PATH: "/usr/bin", NODE_VERSION: "22" },
  interfaceNames: ["lo"],
  imageRef: "node@sha256:" + "a".repeat(64),
  runtime: "v22.0.0",
  uid: 1001,
  sourceReadOnly: true,
  taskReadOnly: true,
  completedAt: "2026-11-30T00:00:00.000Z",
};

test("creates one bounded patch and a content-addressed receipt", () => {
  const { patch, receipt } = buildPatchArtifact(valid);
  assert.match(patch, /^diff --git a\/scripts\/agents\/fixtures\/isolated-worker-sample\.mjs/m);
  assert.match(patch, /-  return "baseline";/);
  assert.match(patch, /\+  return "isolated patch proof";/);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.taskId, "flow-isolated-coding-patch-v1");
  assert.deepEqual(receipt.patch.changedFiles, ["scripts/agents/fixtures/isolated-worker-sample.mjs"]);
  assert.equal(receipt.patch.sha256, createHash("sha256").update(patch).digest("hex"));
  assert.deepEqual(receipt.sandbox.writableMounts, ["/tmp"]);
  assert.equal(receipt.sandbox.hostCanaryVisible, false);
});

test("rejects a changed or unapproved source fixture", () => {
  assert.throws(() => buildPatchArtifact({ ...valid, sourceBytes: Buffer.from("export const other = true;\n") }), /one allowlisted baseline fixture/);
});

test("rejects host canary and credential-like environment variables", () => {
  assert.throws(() => buildPatchArtifact({ ...valid, environment: { FLOW_WORKER_HOST_CANARY: "sentinel" } }), /host-only canary leaked/);
  assert.throws(() => buildPatchArtifact({ ...valid, environment: { OPENAI_API_KEY: "never-print-this" } }), /credential-like environment variables/);
});

test("rejects non-loopback networking and writable input mounts", () => {
  assert.throws(() => buildPatchArtifact({ ...valid, interfaceNames: ["lo", "eth0"] }), /network isolation failed/);
  assert.throws(() => buildPatchArtifact({ ...valid, interfaceNames: [] }), /loopback network interface inventory/);
  assert.throws(() => buildPatchArtifact({ ...valid, sourceReadOnly: false }), /mount is writable/);
  assert.throws(() => buildPatchArtifact({ ...valid, taskReadOnly: false }), /mount is writable/);
  assert.throws(() => buildPatchArtifact({ ...valid, uid: 0 }), /non-root user/);
});

test("rejects unpinned worker images", () => {
  assert.throws(() => buildPatchArtifact({ ...valid, imageRef: "node:22-alpine" }), /not pinned by digest/);
});
