# Proposal

## Why

A project-wide work lock stayed `pending` forever with no visible blocker. Live Redis state showed the cause: a staged call recorded as in-flight with an empty path list, kept alive because settlement depends on in-process memory that a plugin reload loses (`dist/` was rebuilt and reloaded twice on 2026-11-28). One session's phantom held the whole project hostage; `coord_who` showed nothing that explained it.

## What Changes

- **The pending lock state must be explainable from stored state alone.** `coord_who` SHALL show, for a session with a pending exclusivity policy, which session and what in-flight work still drain it. No invisible in-process memory may be required to understand or resolve a lock.
- Lua `stage` SHALL record a pending entry only when at least one path is protected; an empty path set protects nothing and records nothing.
- The drain decision SHALL count only pending entries that protect at least one path; empty entries SHALL never block a grant.
- On the first coordinated operation after a (re)join, a session SHALL settle (abandon) its Redis-recorded pending entries that its current process does not hold, so settlement survives plugin reloads and aborted calls. This generalizes the existing settle-before-evaluate rule from in-memory calls to all of the session's recorded in-flight work.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `session-coordination`: "Settled calls before new operations" generalizes settlement to reload-surviving, stored-state-driven behavior; new requirement "Self-describing pending locks" for `coord_who` visibility of the drain blocker.

## Impact

- `src/store.ts` Lua script (`stage` recording, drain condition, possible new reply fields).
- `src/index.ts` (settle sweep on join, `coord_who` drain reporting).
- `test/store.test.mjs`, `test/child.test.mjs`, possibly `test/acceptance.mjs`.
- `README.md` if the lock description changes.
