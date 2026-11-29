# Proposal

## Why

The 2026-11-29 whole-repo audit found three defects in the Lua store. (1) A session whose row is rewritten while clearing a recorded project wait, and whose operation then returns early (`waiting`, `read-only`, `lost`, `full`), leaves the row with no per-field expiry: the session ID stays locked until another session adopts or the hash is flushed — a mid-heartbeat crash turns into a phantom row that never expires. (2) A row written by an older build (or by hand) can lack the `kept`, `pending` or `paths` collections; the first operation that reads it dies with `bad argument #1 to 'pairs' (table expected, got nil)`, so one stale row makes `who`, `parallel` and `claim` fail for the whole project. (3) The probe gate's `not paths['build:checkout']` disjunct is unreachable: the only `probe` caller passes either nothing or keys of the form `file:<relative>@<tree>`, never the literal build resource, so the disjunct only obscures the gate's real decision.

## What Changes

- **Every row write leaves an expiry.** Each `HSET` in the transaction is followed either by `HPEXPIREAT` with the row's known deadline (status reports) or by `HPEXPIRE` with the current lease TTL. The project-wait clear now re-applies the TTL before any early return can happen.
- **Row decoding tolerates legacy shapes.** Every `cjson.decode` of a participant row — peers and the calling session's own row alike — normalizes `kept`, `pending` and `paths` to tables, so operations degrade to empty shapes instead of aborting, and `who` reports such a peer with empty paths.
- **The probe gate loses its dead disjunct.** The probe-op gate check drops `not paths['build:checkout']`; the claim-op check keeps it (its callers do pass the build resource). No tool-facing reply changes: a peer cannot reach the probe while a foreign gate is live — `enter` returns `read-only` first.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `session-coordination`: "Expiring ownership" gains the write-site expiry invariant; new requirement "Tolerant row decoding" for legacy-row normalization.

## Impact

- `src/store.ts`: one added `HPEXPIRE`, one `normalize` helper applied at both decode sites, one removed disjunct.
- `test/store.test.mjs`: two tests, both red before the fix.
- No README sentence becomes untrue: expiry and row-shape behavior are not described at that level of detail.
