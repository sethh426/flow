# Isolated patch-artifact proof

Status: verified — Recovery integrity run #214 passed (November 30, 2026).

## Purpose

Extend the verified credential-free read-only worker substrate with one bounded
coding task that produces a reviewable patch artifact. This is a deterministic
fixture transformation, not OpenHands, an LLM-generated change, or a persistent
worker queue.

## Task boundary

The ephemeral GitHub-hosted runner launches the existing digest-resolved Node
container with no network, a read-only root filesystem, all Linux capabilities
dropped, no-new-privileges, bounded CPU/memory/processes, and a non-root UID.
The worker receives exactly two read-only file mounts:

- scripts/agents/isolated-patch-task.mjs — the fixed task implementation;
- scripts/agents/fixtures/isolated-worker-sample.mjs — one harmless public fixture.

The only writable mount is /tmp, backed by a private runner-temporary output
directory. The host canary is set only in the host step and is not passed into
the container. No GitHub token, production secret, model key, home directory,
Docker socket or customer data is mounted or passed to the worker.

The worker makes one exact, allowlisted source-line change in its in-memory
fixture copy and writes only candidate.patch and patch-receipt.json to the
output mount. The receipt binds the target path, before/after hashes, patch
hash, image digest and sandbox observations.

## Host-side review gate

A separate host process rejects any target other than the fixture, checks the
source and patch hashes, requires the exact one-file patch, verifies the
sandbox receipt, applies the patch to a temporary copy, runs node --check,
and imports the result to verify the expected behavior. The repository checkout
is not modified by the proof task.


## Verified execution — November 30, 2026

Recovery integrity run [#214](https://github.com/sethh426/flow/actions/runs/46489483276) completed successfully. The worker task and host-side verifier both passed. Artifact ID 15410414312 contains the unified patch and receipt. The patch SHA-256 is 4f733a0318ee0b059e47ddc5807da2dff2df91bff560acab869a1f0fda25cdec; the artifact archive SHA-256 is f50618d97bd84f60920f7df8c2674143d93dddf8a407bf0fbbaa82556f0a2491. The artifact was downloaded and independently rechecked: exact allowlisted target, host apply check, syntax check and behavior check all passed.

## What success proves

A passing Recovery integrity run proves one deterministic coding task emitted
a patch artifact inside the declared credential-free container and that a
separate host-side verifier safely applied and tested that artifact in scratch.

## What it does not prove

It does not run OpenHands, invoke a model, generate an arbitrary code change,
apply a patch to the repository, create a persistent queue, use a worker
identity, access Firebase/OVH, or prove production execution. Model calls remain
prohibited without a verified cost budget. The uncommitted OpenHands controller
remains untouched while its engineering workstation is offline.

## Next gate

After this deterministic patch proof passes, review a disposable coding-task
contract and only then consider a model-backed task under a separate budget and
identity. Any resulting patch must still be host-reviewed and tested before it
can enter a repository branch. No production deploy permission is granted.
