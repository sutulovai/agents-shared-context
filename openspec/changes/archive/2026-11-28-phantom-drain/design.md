# Design

## Decisions

- **Stored state is the only truth for locks.** Every drain decision must be derivable from the Redis row fields alone. In-process memory (m.staged/m.settling) remains the fast path for settlement, never a precondition for understanding or resolving a lock.
- **Empty pending entries are eliminated at the source.** Lua `stage` records `pending[call]` only when `next(paths)` — an entry with no paths protects nothing, so it is not work. The drain condition additionally counts only entries with at least one path, so legacy empty rows (already written by deployed versions) stop blocking without a migration.
- **Reload settlement via a sweep on first coordinated operation.** After `join`, the session lists its recorded `pending` keys, abandons every call id its current process does not hold (not in `m.staged`), then proceeds. This implements "settled before any later operation" against stored state. Cost: one extra read of the session's own row, which every operation already touches. `finish` is never guessed: an unknown claim is abandoned, never acknowledged — a reloaded process cannot know a past call succeeded.
- **Visibility.** The `exclusive` reply already names the draining session; `coord_who` gains the same for any row with a pending policy: the blocker's label and session entry are present in the report (both rows are already listed; the pending row's policy is already shown). The new requirement is satisfied by surfacing which listed session drains, via the existing per-row data. The `who` reply now computes `draining` with the exact rule the `exclusive` op uses (pending entries with at least one path, or a held build slot), so the report explains precisely why a grant is still pending. If the Lua change can return the drain owner in `who` replies cheaply, prefer that; otherwise derive it in TypeScript from the same rows. (Chosen: Lua returns it in the `owner` field of `who` replies.)
- **Reloaded sessions adopt their own row only against recorded in-flight work.** The token rule ("a new plugin instance with the same session ID gets `occupied`") stays, with one carve-out: a `join`/`parallel` whose session ID matches a row held by a different token adopts that row when the row holds no policy and at least one pending entry protects a path. This is what makes corner case 4 possible: after a reload the process holds no calls in memory, so a row still recording staged paths can only be stale in-flight work, and the sweep below then abandons it. Rows without recorded in-flight work, or with a policy, keep returning `occupied` (the stale-token replacement test stays green). Residual, accepted: two live plugin instances of one conversation is pathological; the later joiner wins the row while it records real pending work.
- **Bounds unchanged.** 32 pending entries per session still applies; the sweep abandons before admission, so a reloaded session cannot exceed bounds.
- **No foreign identifiers.** Call ids remain `message:call` from the host; nothing new is stored beyond what exists today.

## Corner cases (each gets a test)

1. Stage with zero paths records nothing; later exclusivity granted.
2. Legacy row with an empty pending entry: drain ignores it; `coord_who` shows no blocker.
3. Peer with a real nonempty pending entry: grant stays pending; `coord_who` names the peer; after peer settles, grant proceeds.
4. Reload between stage and settle: own reloaded session abandons its unknown pending on next operation and is granted.
5. Peer session dies without settling: its row's lease expiry removes the blocker.
6. Requester's own pending (in-process, live call): still drains until its own call settles (no self-deadlock: its own finished calls settle through the normal path).
7. Kept `build:checkout` rules unchanged: self with exclusive phase exempt, peers drain (existing tests must stay green).
8. Two concurrent exclusivity requests: second sees first's gate; existing rules apply.
9. Veto releasing/establishing interplay unchanged (`yieldVeto`, `buildVeto` paths; existing tests green).
10. Bounds: the sweep cannot exceed 32 — structurally unreachable: it only removes recorded entries and `stage` alone enforces the bound, so no test exists for this case; the bound itself is covered by the existing stage `full` behavior.
11. Aborted tool call (after-hook skipped): the reload sweep covers it on the session's next operation; until then the entry still drains (correct: the call may still be running).
12. Plain shell calls no longer register in-flight work (added during implementation): `stage` records nothing for an empty path set, so an ordinary shell call stops draining exclusivity requests. The child test "cancelling a draining veto preserves the running shell" used a bare shell stage as its drain source and is reworked to stage a real edit; every other drain source in the tests already protects a path.
13. Orphaned renewal after an unclean unload (added during implementation): if a plugin instance dies without its cleanup running, its heartbeat timer can keep renewing its old-token row, so a row with a policy can outlive its process. Adoption refuses policy rows on purpose, so recovery waits for expiry; `coord_who` shows the policy holder and reason the whole time. Recorded as accepted residual, not fixed here.

## Test plan

- `test/store.test.mjs`: Lua-level — empty stage, drain ignores empties, nonempty peer drains, who/drain naming, join/parallel pending list, adoption carve-out for a reloaded session's own row.
- `test/child.test.mjs`: wiring — reload scenario (new fixture instance, same session id, Redis row with phantom), who visibility of the blocker, sweep abandons only unheld calls.
- `test/acceptance.mjs`: scripted scenario — reload mid-call then exclusivity succeeds (register in `test/suite.mjs`).
- All existing exclusivity/veto/build tests must stay green unchanged (corner cases 7–9).
