# Proposal

## Why

The 2026-11-30 audit of the coordination layer found four behaviour defects and one protocol-bound gap. (1) `blockOn`, the shared loop behind `coord_claim` with `wait: true` and `coord_wait`, has no deadline: two sessions each holding one path and each blocking on the other's path wait forever, burning a model turn each. (2) The per-row 256-path eviction loop pops only kept claims; pending paths alone can push a row past the cap, evicting every kept claim of a session whose staging call is still in flight — held claims then silently overlap with peers. (3) The permission hook folds every `resource()` rejection into the outside-checkout notice, so an invalid path (for example one containing a control character) proceeds uncoordinated under a misleading label. (4) The `who` reply ships each peer's full path array, unbounded — a row at the 256-path cap sends kilobytes of paths in every poll. Packaging and duplication findings (peerDependencies for a type-only import, four copies of the tool-gating loop, path limits repeated as literals) round out the list.

## What Changes

- **Blocking waits are bounded.** `coord_claim` with `wait: true` and `coord_wait` give up after five minutes by default, returning the ordinary cancellation result with the last status; the "Stop the tool to cancel" progress is unchanged.
- **The path cap holds against pending work.** Staging pending paths beyond the 256-path cap is refused with `full`; kept claims remain evictable, in-flight pending paths are never evicted, and a row never exceeds 256 paths.
- **Validation errors refuse the edit.** An edit evaluation whose resources fail path validation is denied with the validation message; only outside-checkout paths keep the proceed-with-notice behaviour.
- **The `who` reply caps per-peer paths** at the first eight plus a total count (`pathsTotal`).
- Packaging and refactors: drop `peerDependencies`/`peerDependenciesMeta`, one `allowTools` helper, `maxPaths`/`pathByteLimit` exported once from the store.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `session-coordination`: "Waiting for held resources" and "Blocking explicit claims" gain the five-minute bound; "Bounded per-session path tracking" gains the staging refusal; "Input validation refusals" gains the edit-hook denial; "Project-scoped activity" gains the `who` path cap.

## Impact

- `src/store.ts`: staging cap check in the Lua script; `who` reply path cap; exported `maxPaths`/`pathByteLimit`.
- `src/index.ts`: deadline in `blockOn`; denial on validation errors in the permission hook; `allowTools` helper; limit constants.
- `src/resources.ts`: `editResources` rethrows non-outside-checkout rejections; uses `maxPaths`.
- `package.json`: `peerDependencies` and `peerDependenciesMeta` removed.
- `README.md`: waiting bound and `coord_who` path-cap sentences.
- Tests: `test/store.test.mjs` (staging cap, pending preservation, `who` cap), `test/child.test.mjs` (deadline, invalid-path denial, outage during a waiting claim).
