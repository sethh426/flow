import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildPatchArtifact } from "./isolated-patch-task.mjs";
import { validatePatchArtifact } from "./verify-isolated-patch.mjs";

const sourceBytes = Buffer.from('export function workerPatchProof() {\n  return "baseline";\n}\n');
const valid = buildPatchArtifact({
  sourceBytes,
  environment: { PATH: "/usr/bin", NODE_VERSION: "22" },
  interfaceNames: ["lo"],
  imageRef: "node@sha256:" + "a".repeat(64),
  runtime: "v22.0.0",
  uid: 1001,
  sourceReadOnly: true,
  taskReadOnly: true,
  completedAt: "2026-11-30T00:00:00.000Z",
});

test("host verifier accepts the exact one-file patch and receipt", () => {
  const result = validatePatchArtifact({
    sourceBytes,
    patchBytes: Buffer.from(valid.patch),
    receipt: valid.receipt,
  });
  assert.equal(result.expectedText, 'export function workerPatchProof() {\n  return "isolated patch proof";\n}\n');
  assert.equal(result.patchSha256, createHash("sha256").update(valid.patch).digest("hex"));
});

test("host verifier rejects a changed patch even if the receipt is unchanged", () => {
  assert.throws(() => validatePatchArtifact({
    sourceBytes,
    patchBytes: Buffer.from(valid.patch + "# extra file\n"),
    receipt: valid.receipt,
  }), /patch digest mismatch/);
});

test("host verifier rejects a patch targeting any other file", () => {
  const receipt = structuredClone(valid.receipt);
  receipt.target.path = "services/neural-orchestrator/src/production-worker.ts";
  assert.throws(() => validatePatchArtifact({ sourceBytes, patchBytes: Buffer.from(valid.patch), receipt }), /target path is not allowlisted/);
});

test("host verifier rejects a receipt that claims a visible canary or writable source", () => {
  const canary = structuredClone(valid.receipt);
  canary.sandbox.hostCanaryVisible = true;
  assert.throws(() => validatePatchArtifact({ sourceBytes, patchBytes: Buffer.from(valid.patch), receipt: canary }), /host canary must remain invisible/);
  const rootWorker = structuredClone(valid.receipt);
  rootWorker.worker.uid = 0;
  assert.throws(() => validatePatchArtifact({ sourceBytes, patchBytes: Buffer.from(valid.patch), receipt: rootWorker }), /non-root user/);
  const writable = structuredClone(valid.receipt);
  writable.sandbox.readOnlyMounts = [];
  assert.throws(() => validatePatchArtifact({ sourceBytes, patchBytes: Buffer.from(valid.patch), receipt: writable }), /task and source mounts must be read-only/);
});
