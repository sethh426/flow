# Isolated worker proof

Status: **verified for one read-only task** (Recovery integrity run [#209](https://github.com/sethh426/flow/actions/runs/46296952605), November 29, 2026). This does not yet prove a coding-task patch or OpenHands execution.

## Purpose

The OpenHands controller currently lives in an uncommitted engineering-machine
checkout. A Git worktree separates files, but it does not prevent an agent from
reading host credentials. This proof creates a small execution boundary without
touching that controller or requiring a model provider.

## One-task contract

A GitHub-hosted ephemeral runner launches a Node container by its resolved immutable image digest with:

- no network (`--network none`);
- a read-only root filesystem;
- all Linux capabilities dropped and no-new-privileges enabled;
- bounded CPU, memory, process count and temporary storage;
- exactly two read-only file mounts: the public task script and
  `flow-intelligence/PROTOCOL_HIGHLAND.md`;
- one writable output mount for the receipt;
- no GitHub token, production secret, API key, home directory or Docker socket
  passed into the container.

The host sets a non-secret canary environment variable. The container must not
see it. The task checks its visible environment names, network interfaces and
read-only mounts, reads only the allowlisted Protocol file, and writes a
SHA-256 receipt. The image is pulled by tag on the host, then run by its
resolved immutable digest; that digest is recorded in the receipt.

## What success proves

A passing workflow proves that this specific read-only task ran inside the
declared container boundary on a GitHub-hosted runner, did not see the host
canary or credential-like environment variables, had no non-loopback network
interface, and could write only to the mounted output directory.

## What it does not prove

It does not run OpenHands, call Haimaker or another model, edit source, create a
persistent queue, access Firebase/OVH, or prove production execution. It is a
credential-free worker substrate proof, not an autonomous coding-agent trial.
No production credentials or customer data are used.

## Next gate

After this read-only proof passes, provision a separate worker identity with no
production deploy permissions and run one disposable coding task that writes a
patch artifact only to an isolated output mount. Review the patch and run tests
on the host before introducing any model key or granting repository write access. Do not connect the uncommitted OpenHands
controller or make a model call without a verified cost budget.
