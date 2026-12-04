# OVH render queue recovery and durability — 2026-12-02

## Scope

This review candidate hardens the existing authenticated OVH server-render queue without changing the floating Studio API or client contract.

## Changes

- Persist workflow/production state by writing a unique mode-0600 temporary file, syncing its contents, atomically renaming it, and syncing the containing directory before acknowledging the write.
- Record render attempt count and last-attempt time in the existing owner-scoped workflow record.
- Recover an interrupted `running` render after a fresh process starts by re-reading the durable record and verifying an existing MP4 before deciding whether to resume.
- Cap crash-recovery render attempts at three. Once the cap is reached, mark the job failed with `worker_recovery_limit` rather than repeatedly consuming CPU indefinitely.
- Preserve the existing approval/idempotency behavior: a replayed approval receives HTTP 409 and does not create a second queue entry.

## Verification added

The OVH integration test:
1. Creates an approved scheduled record and verifies the first request returns 202.
2. Replays the same approval and verifies 409 with unchanged persisted production state.
3. Starts a fresh Node process against a persisted `running` record and verifies it renders, validates, and records completion.
4. Starts a fresh process against a record at the recovery limit and verifies a terminal failure without another render.

The existing `test:ovh` workflow installs FFmpeg/ffprobe before running these integration tests.

## Truth boundary

This branch is not deployed. The test simulates service restart by invoking the scheduler in a separate Node process against the same persistent-volume path; it does not prove an OVH VPS restart or multi-replica locking. The Compose runbook still requires one sidecar replica. No live user data, provider credentials, Firebase jobs, or external paid AI calls are used.
