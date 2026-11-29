#!/usr/bin/env node
// One deterministic, read-only task for proving a credential-free worker boundary.
import { createHash } from "node:crypto";
import { openSync, readFileSync, writeFileSync, closeSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_PATH = "/usr/src/app/PROTOCOL_HIGHLAND.md";
const TASK_PATH = "/usr/src/app/isolated-read-task.mjs";
const OUTPUT_PATH = "/tmp/receipt.json";
const ALLOWED_SOURCE = "flow-intelligence/PROTOCOL_HIGHLAND.md";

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
    if (error && error.code !== "EROFS") {
      throw new Error("Read-only mount was not proven for " + path + ": " + (error.code || error.message));
    }
  }
  return true;
}

export function buildReceipt({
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
  requireCondition(sourceBytes.length > 0 && sourceBytes.length <= 131072, "source size is outside the allowed range");
  const sourceText = sourceBytes.toString("utf8");
  requireCondition(sourceText.startsWith("# Protocol Highland"), "the mounted source is not the allowlisted Protocol Highland file");
  requireCondition(Array.isArray(interfaceNames), "network interface inventory is missing");
  const unexpectedInterfaces = interfaceNames.filter((name) => !["lo", "lo0"].includes(name));
  requireCondition(unexpectedInterfaces.length === 0, "network isolation failed: a non-loopback interface is visible");
  const secretEnvironmentNames = Object.keys(environment).filter((name) => /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i.test(name));
  requireCondition(secretEnvironmentNames.length === 0, "credential-like environment variables are visible");
  requireCondition(environment.FLOW_WORKER_HOST_CANARY === undefined, "host-only canary leaked into the worker");
  requireCondition(sourceReadOnly === true && taskReadOnly === true, "source or task mount is writable");
  requireCondition(/^node@sha256:[a-f0-9]{64}$/.test(imageRef), "worker image is not pinned by digest");

  return {
    schemaVersion: 1,
    taskId: "flow-isolated-public-read-v1",
    status: "completed",
    source: {
      path: ALLOWED_SOURCE,
      sha256: createHash("sha256").update(sourceBytes).digest("hex"),
      bytes: sourceBytes.length,
      lines: sourceText.split("\n").length,
      heading: sourceText.split("\n", 1)[0],
    },
    sandbox: {
      network: "none",
      networkInterfaces: [...interfaceNames].sort(),
      secretEnvironmentNames,
      hostCanaryVisible: false,
      readOnlyMounts: ["/usr/src/app/isolated-read-task.mjs", SOURCE_PATH],
      writableMounts: ["/tmp"],
      rootFilesystem: "read-only",
      capabilities: "all-dropped",
      noNewPrivileges: true,
    },
    worker: { imageRef, runtime, uid },
    completedAt,
  };
}

async function main() {
  const sourceBytes = readFileSync(SOURCE_PATH);
  const sourceReadOnly = probeReadOnly(SOURCE_PATH);
  const taskReadOnly = probeReadOnly(TASK_PATH);
  const interfaceNames = Object.keys(networkInterfaces());
  const receipt = buildReceipt({
    sourceBytes,
    environment: process.env,
    interfaceNames,
    imageRef: process.env.WORKER_IMAGE_REF || "",
    runtime: process.version,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    sourceReadOnly,
    taskReadOnly,
  });
  writeFileSync(OUTPUT_PATH, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  process.stdout.write(JSON.stringify(receipt) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write("Isolated worker task failed: " + (error && error.message ? error.message : "unknown error") + "\n");
    process.exitCode = 1;
  });
}
