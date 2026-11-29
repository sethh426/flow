# Isolated worker proof result — 2026-11-29

<status>VERIFIED</status>

## Execution

Recovery integrity run [#208](https://github.com/sethh426/flow/actions/runs/46296550372) completed successfully on November 29, 2026. The one-task container step ran successfully on a GitHub-hosted ephemeral runner, and the full workflow completed its backend, client, server-video, and browser-export checks.

## Receipt

Artifact: `isolated-worker-proof` (artifact ID `15323973496`, expires December 6, 2026).

- Task: `flow-isolated-public-read-v1`
- Source: `flow-intelligence/PROTOCOL_HIGHLAND.md`
- Source SHA-256: `3916b6e8c183041070ed930d327b80017ade0382ea88ba0ded12dbe959d15cd9`
- Worker image: `node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a`
- Network interfaces: loopback only (`lo`)
- Credential-like environment names: none
- Host-only canary visible in worker: false
- Read-only mounts: task script and Protocol file
- Writable mount: `/tmp` only
- Root filesystem: read-only
- Capabilities: all dropped
- No-new-privileges: enabled

The artifact ZIP digest is `sha256:fd8a8e5a46d60c93bb83bc2e9a47905c63547fa3740d0b0bf71203c17b18dc64`.

## Full Recovery integrity run

- Isolated worker receipt-policy tests: 6/6 passed
- Studio backend tests: 22/22 passed
- OVH Studio tests: 5/5 passed
- Floating Studio Playwright tests: 32/32 passed
- Selected backend build, client checks/build, server production output verification and real video export: passed

## Boundary

This proves one deterministic read-only task in this specific credential-free container boundary. It does not run OpenHands, call Haimaker or another model, edit source, create a persistent queue, access Firebase/OVH, or prove production execution. The engineering workstation's uncommitted OpenHands controller remains untouched and uninspected because the device is offline.
