# Design

## Decisions

- **Five minutes, one default.** `blockOn` gains `maxMs` in its options (default `300000`), checked at the top of each retry against a start timestamp; expiry returns the caller's `cancelled(blocked)` result unchanged. Tests pass `maxMs: 0` or a small value. Both blocking tools share the bound; no per-tool configuration surface is added.
- **Refuse, never evict pending.** The staging cap counts the union of all pending calls' paths after the current call is applied; above 256 the operation returns `full` without touching the row. Claims keep evicting oldest kept entries, so a `claim` still succeeds whenever pending alone fits. A row already past the cap written by an older build is not repaired in place; it ages out with the lease.
- **Deny on invalid, notice on outside.** `editResources` rethrows the first rejection that is not "Path outside this checkout"; the permission hook catches it and denies the edit with that message. Outside-checkout paths keep the existing notice-and-proceed path.
- **Eight paths plus a count.** The `who` Lua branch truncates each peer's `paths` to the first eight (row paths are sorted) and adds `pathsTotal`. Additive JSON field; consumers reading short lists are unaffected.
- **Constants live in the store.** `maxPaths` and `pathByteLimit` are exported from `src/store.ts` and used by `change()`, the tool-input checks in `src/index.ts`, and `fileResources`. `src/resources.ts` gains a dependency on `src/store.ts` for the two numbers.
- **peerDependencies removed.** `@opencode/plugin` is imported type-only, so the compiled plugin has no runtime dependency on it; the devDependency keeps compilation and tests working.
