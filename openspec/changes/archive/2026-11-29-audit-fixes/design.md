# Design

## Expiry invariant

The store keeps one row per session in a hash with per-field TTLs (Redis 7.4). Five sites write a row; the invariant after this change is that each `HSET` is paired with either `HPEXPIREAT <known deadline>` (the status op, which must not shorten the lease it only annotates) or `HPEXPIRE <current ttl>`. The project-wait clear was the one unpaired site; its early-return followers (`exclusive` → `waiting`/`read-only`, `claim`/`stage` → `read-only`/`lost`/`waiting`/`full`) made the missing TTL observable, because the final write that would have re-applied it is never reached. A `parallel` clear always reaches the final write, so it was already safe — the test pins both.

## Legacy-row normalization

One Lua helper normalizes the three collections with `type(...)=='table'` checks and is applied at both decode sites: the calling session's own row (read before the adoption decision, which calls `hasWork` on it) and every peer row in the scan loop. Normalization is a no-op for rows the current build writes, self-heals a legacy row on its next save, and does not touch nil-able scalars (`projectWaitUntil`, `projectWaitRequest`, `policy`), whose absence carries meaning.

## Dead disjunct

`grep` confirms the only `probe` caller passes `[]` or `fileResources` output, whose keys are always `file:<relative>@<tree>`; the literal `build:checkout` can never appear in probed paths. The disjunct is removed from the probe gate only. The claim-op check keeps it: the exclusivity holder's edit hook really does claim the build resource. Reachability note: a peer cannot reach the probe while a foreign gate is live (`enter` returns `read-only` first), so no tool-facing reply changes.

## Lean refactor (Task 6)

Refactor only; every reply stays byte-identical. The Lua script now runs through one ioredis `defineCommand` (`coordTransact`, EVALSHA with automatic EVAL fallback per socket) instead of a raw EVAL per op, proven by the `SCRIPT FLUSH` monitor test. The two tool wait loops share one `blockOn` helper and the two resource resolvers share one `resolveResources` core with a strict and a tolerant wrapper. The loops' progress-title drift is resolved to the claim variant — the `(read-only)` suffix now also appears when `coord_wait` is blocked by a read-only gate; this title text is the one deliberate observable difference.
