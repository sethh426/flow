import test from "node:test";
import assert from "node:assert/strict";
import { buildReceipt } from "./isolated-read-task.mjs";

const sourceBytes = Buffer.from("# Protocol Highland\n\nA public read-only source fixture.\n");
const valid = {
  sourceBytes,
  environment: { PATH: "/usr/bin", NODE_VERSION: "22" },
  interfaceNames: ["lo"],
  imageRef: "node@sha256:" + "a".repeat(64),
  runtime: "v22.0.0",
  uid: 1001,
  sourceReadOnly: true,
  taskReadOnly: true,
  completedAt: "2026-11-29T00:00:00.000Z",
};

test("builds a receipt for the one allowlisted read-only task", () => {
  const receipt = buildReceipt(valid);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.taskId, "flow-isolated-public-read-v1");
  assert.equal(receipt.source.path, "flow-intelligence/PROTOCOL_HIGHLAND.md");
  assert.equal(receipt.source.lines, 4);
  assert.equal(receipt.sandbox.network, "none");
  assert.equal(receipt.sandbox.hostCanaryVisible, false);
  assert.deepEqual(receipt.sandbox.secretEnvironmentNames, []);
  assert.deepEqual(receipt.sandbox.writableMounts, ["/out"]);
  assert.equal(receipt.worker.imageRef, valid.imageRef);
});

test("rejects a host-only environment canary", () => {
  assert.throws(
    () => buildReceipt({ ...valid, environment: { ...valid.environment, FLOW_WORKER_HOST_CANARY: "sentinel" } }),
    /host-only canary leaked/,
  );
});

test("rejects credential-like environment names without printing values", () => {
  assert.throws(
    () => buildReceipt({ ...valid, environment: { ...valid.environment, OPENAI_API_KEY: "never-print-this" } }),
    /credential-like environment variables/,
  );
});

test("rejects any non-loopback network interface", () => {
  assert.throws(
    () => buildReceipt({ ...valid, interfaceNames: ["lo", "eth0"] }),
    /network isolation failed/,
  );
});

test("rejects writable source or task mounts", () => {
  assert.throws(() => buildReceipt({ ...valid, sourceReadOnly: false }), /mount is writable/);
  assert.throws(() => buildReceipt({ ...valid, taskReadOnly: false }), /mount is writable/);
});

test("rejects an unpinned image and a non-allowlisted source", () => {
  assert.throws(() => buildReceipt({ ...valid, imageRef: "node:22-alpine" }), /not pinned by digest/);
  assert.throws(() => buildReceipt({ ...valid, sourceBytes: Buffer.from("# Other file\n") }), /not the allowlisted/);
});
