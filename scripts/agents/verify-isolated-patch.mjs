#!/usr/bin/env node
// Host-side review of the patch artifact emitted by the credential-free worker.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const TARGET = "scripts/agents/fixtures/isolated-worker-sample.mjs";
const TASK_PATH = "/usr/src/app/isolated-patch-task.mjs";
const SOURCE_PATH = "/usr/src/app/isolated-worker-sample.mjs";
const BASELINE = 'export function workerPatchProof() {\n  return "baseline";\n}\n';
const EXPECTED = 'export function workerPatchProof() {\n  return "isolated patch proof";\n}\n';

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function expectedPatch() {
  return [
    "diff --git a/" + TARGET + " b/" + TARGET,
    "--- a/" + TARGET,
    "+++ b/" + TARGET,
    "@@ -1,3 +1,3 @@",
    " export function workerPatchProof() {",
    '-  return "baseline";',
    '+  return "isolated patch proof";',
    " }",
    "",
  ].join("\n");
}

export function validatePatchArtifact({ sourceBytes, patchBytes, receipt }) {
  assert.ok(Buffer.isBuffer(sourceBytes), "source must be bytes");
  assert.ok(Buffer.isBuffer(patchBytes), "patch must be bytes");
  assert.equal(sourceBytes.toString("utf8"), BASELINE, "host source differs from the reviewed fixture");
  assert.equal(receipt?.schemaVersion, 1);
  assert.equal(receipt?.taskId, "flow-isolated-coding-patch-v1");
  assert.equal(receipt?.status, "completed");
  assert.equal(receipt?.target?.path, TARGET, "target path is not allowlisted");
  assert.equal(receipt?.target?.beforeSha256, sha256(sourceBytes));
  assert.equal(receipt?.target?.afterSha256, sha256(Buffer.from(EXPECTED)));
  assert.equal(receipt?.target?.beforeBytes, sourceBytes.length);
  assert.equal(receipt?.target?.afterBytes, Buffer.byteLength(EXPECTED));
  assert.equal(receipt?.patch?.path, "candidate.patch");
  assert.equal(receipt?.patch?.sha256, sha256(patchBytes), "patch digest mismatch");
  assert.equal(receipt?.patch?.bytes, patchBytes.length);
  assert.deepEqual(receipt?.patch?.changedFiles, [TARGET]);
  assert.equal(patchBytes.toString("utf8"), expectedPatch(), "patch is not the exact allowlisted one-line change");
  assert.equal(receipt?.sandbox?.network, "none");
  assert.ok(Array.isArray(receipt?.sandbox?.networkInterfaces));
  assert.ok(receipt.sandbox.networkInterfaces.some((name) => ["lo", "lo0"].includes(name)));
  assert.ok(receipt.sandbox.networkInterfaces.every((name) => ["lo", "lo0"].includes(name)));
  assert.deepEqual(receipt?.sandbox?.secretEnvironmentNames, []);
  assert.equal(receipt?.sandbox?.hostCanaryVisible, false, "host canary must remain invisible");
  assert.deepEqual(receipt?.sandbox?.readOnlyMounts, [TASK_PATH, SOURCE_PATH], "task and source mounts must be read-only");
  assert.deepEqual(receipt?.sandbox?.writableMounts, ["/tmp"]);
  assert.equal(receipt?.sandbox?.rootFilesystem, "read-only");
  assert.equal(receipt?.sandbox?.capabilities, "all-dropped");
  assert.equal(receipt?.sandbox?.noNewPrivileges, true);
  assert.match(receipt?.worker?.imageRef || "", /^node@sha256:[a-f0-9]{64}$/);
  assert.ok(Number.isInteger(receipt?.worker?.uid) && receipt.worker.uid > 0, "worker must run as a non-root user");
  return { expectedText: EXPECTED, patchSha256: sha256(patchBytes) };
}

export async function verifyPatchDirectory(outputDirectory, repositoryRoot = process.cwd()) {
  const outputRoot = resolve(outputDirectory);
  const repoRoot = resolve(repositoryRoot);
  const sourceBytes = readFileSync(join(repoRoot, TARGET));
  const patchBytes = readFileSync(join(outputRoot, "candidate.patch"));
  const receipt = JSON.parse(readFileSync(join(outputRoot, "patch-receipt.json"), "utf8"));
  const validated = validatePatchArtifact({ sourceBytes, patchBytes, receipt });
  const reviewRoot = mkdtempSync(join(tmpdir(), "flow-isolated-patch-review-"));
  try {
    const target = join(reviewRoot, TARGET);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, sourceBytes, { mode: 0o600 });
    const patchPath = join(outputRoot, "candidate.patch");
    for (const args of [["apply", "--check", patchPath], ["apply", patchPath]]) {
      const result = spawnSync("git", args, { cwd: reviewRoot, encoding: "utf8" });
      assert.equal(result.status, 0, "git apply " + args.join(" ") + " failed: " + (result.stderr || result.stdout));
    }
    const syntax = spawnSync(process.execPath, ["--check", target], { encoding: "utf8" });
    assert.equal(syntax.status, 0, "patched fixture failed syntax check: " + (syntax.stderr || syntax.stdout));
    const loaded = await import(pathToFileURL(target).href + "?proof=" + Date.now());
    assert.equal(loaded.workerPatchProof(), "isolated patch proof");
    return {
      status: "verified",
      taskId: receipt.taskId,
      target: TARGET,
      patchSha256: validated.patchSha256,
      hostApplyCheck: "passed",
      syntaxCheck: "passed",
      behaviorCheck: "passed",
    };
  } finally {
    rmSync(reviewRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outputDirectory = process.argv[2] || process.env.FLOW_WORKER_OUTPUT_DIR;
  const repositoryRoot = process.argv[3] || process.cwd();
  if (!outputDirectory) throw new Error("Usage: verify-isolated-patch.mjs <output-directory> [repository-root]");
  verifyPatchDirectory(outputDirectory, repositoryRoot)
    .then((result) => process.stdout.write(JSON.stringify(result, null, 2) + "\n"))
    .catch((error) => {
      process.stderr.write("Isolated patch verification failed: " + (error?.message || "unknown error") + "\n");
      process.exitCode = 1;
    });
}
