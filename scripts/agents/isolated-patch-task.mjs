#!/usr/bin/env node
// A bounded deterministic coding task: produce one patch for one public fixture.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_PATH = "/usr/src/app/isolated-worker-sample.mjs";
const TASK_PATH = "/usr/src/app/isolated-patch-task.mjs";
const OUTPUT_PATCH = "/tmp/candidate.patch";
const OUTPUT_RECEIPT = "/tmp/patch-receipt.json";
const ALLOWED_SOURCE = "scripts/agents/fixtures/isolated-worker-sample.mjs";
const BEFORE_LINE = '  return "baseline";';
const AFTER_LINE = '  return "isolated patch proof";';

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function probeReadOnly(path) {
  let descriptor;
  try {
    descriptor = openSync(path, "r+");
    closeSync(descriptor);
    throw new Error("Expected a read-only mount: " + path);
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
    }
    if (error?.code !== "EROFS") {
      throw new Error("Read-only mount was not proven for " + path + ": " + (error?.code || error?.message));
    }
  }
  return true;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function buildPatchArtifact({
  sourceBytes,
  environment,
  interfaceNames,
  imageRef,
  runtime,
  uid,
  sourceReadOnly,
  taskReadOnly,
  completedAt = new Date().toISOString(),
}) {
  requireCondition(Buffer.isBuffer(sourceBytes), "source must be bytes");
  requireCondition(sourceBytes.length > 0 && sourceBytes.length <= 32768, "source size is outside the allowed range");
  const sourceText = sourceBytes.toString("utf8");
  requireCondition(sourceText === 'export function workerPatchProof() {\n  return "baseline";\n}\n', "source does not match the one allowlisted baseline fixture");
  requireCondition(Array.isArray(interfaceNames) && interfaceNames.some((name) => ["lo", "lo0"].includes(name)), "loopback network interface inventory is missing");
  requireCondition(interfaceNames.every((name) => ["lo", "lo0"].includes(name)), "network isolation failed: a non-loopback interface is visible");
  const secretEnvironmentNames = Object.keys(environment).filter((name) => /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i.test(name));
  requireCondition(secretEnvironmentNames.length === 0, "credential-like environment variables are visible");
  requireCondition(environment.FLOW_WORKER_HOST_CANARY === undefined, "host-only canary leaked into the worker");
  requireCondition(sourceReadOnly === true && taskReadOnly === true, "source or task mount is writable");
  requireCondition(/^node@sha256:[a-f0-9]{64}$/.test(imageRef), "worker image is not pinned by digest");
  requireCondition(Number.isInteger(uid) && uid > 0, "worker must run as a non-root user");

  const afterText = sourceText.replace(BEFORE_LINE, AFTER_LINE);
  requireCondition(afterText !== sourceText, "the bounded transformation did not change the fixture");
  const patch = [
    "diff --git a/" + ALLOWED_SOURCE + " b/" + ALLOWED_SOURCE,
    "--- a/" + ALLOWED_SOURCE,
    "+++ b/" + ALLOWED_SOURCE,
    "@@ -1,3 +1,3 @@",
    " export function workerPatchProof() {",
    "-" + BEFORE_LINE,
    "+" + AFTER_LINE,
    " }",
    "",
  ].join("\n");
  const patchBytes = Buffer.from(patch, "utf8");
  const afterBytes = Buffer.from(afterText, "utf8");
  const receipt = {
    schemaVersion: 1,
    taskId: "flow-isolated-coding-patch-v1",
    status: "completed",
    target: {
      path: ALLOWED_SOURCE,
      beforeSha256: sha256(sourceBytes),
      afterSha256: sha256(afterBytes),
      beforeBytes: sourceBytes.length,
      afterBytes: afterBytes.length,
    },
    patch: {
      path: "candidate.patch",
      sha256: sha256(patchBytes),
      bytes: patchBytes.length,
      changedFiles: [ALLOWED_SOURCE],
    },
    sandbox: {
      network: "none",
      networkInterfaces: [...interfaceNames].sort(),
      secretEnvironmentNames,
      hostCanaryVisible: false,
      readOnlyMounts: [TASK_PATH, SOURCE_PATH],
      writableMounts: ["/tmp"],
      rootFilesystem: "read-only",
      capabilities: "all-dropped",
      noNewPrivileges: true,
    },
    worker: { imageRef, runtime, uid },
    completedAt,
  };
  return { patch, receipt };
}

async function main() {
  const sourceBytes = readFileSync(SOURCE_PATH);
  const artifact = buildPatchArtifact({
    sourceBytes,
    environment: process.env,
    interfaceNames: Object.keys(networkInterfaces()),
    imageRef: process.env.WORKER_IMAGE_REF || "",
    runtime: process.version,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    sourceReadOnly: probeReadOnly(SOURCE_PATH),
    taskReadOnly: probeReadOnly(TASK_PATH),
  });
  writeFileSync(OUTPUT_PATCH, artifact.patch, { flag: "wx", mode: 0o600 });
  writeFileSync(OUTPUT_RECEIPT, JSON.stringify(artifact.receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  process.stdout.write(JSON.stringify(artifact.receipt) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write("Isolated patch task failed: " + (error?.message || "unknown error") + "\n");
    process.exitCode = 1;
  });
}
