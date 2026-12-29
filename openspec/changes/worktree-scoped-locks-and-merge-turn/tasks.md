# Tasks

## 1. Implementation

- [x] 1.1 Lua same-tree gating: rows carry the working-tree id; only same-tree rows hold the read-only gate, count as incumbent for an exclusivity request, keep it pending through in-flight work, delay `join: "ask"` admission and block the project wait.
- [x] 1.2 Per-tree build slot `build:checkout@<tree id>`; `stable-build` keeps the slot of its own tree only.
- [x] 1.3 Relocation: the next operation after a directory change re-derives project and working tree; a same-project move drops kept paths, in-flight entries, exclusivity and waits of the old tree and keeps the peer report and the merge turn; a move to another project leaves the old project.
- [x] 1.4 Turn operations in the store: take, release, renew with the holder's lease, loss on release, holder leaving, host-idle sweep or lease expiry.
- [x] 1.5 `coord_merge_turn` tool in `src/index.ts`: `{ reason, wait? }` and `{ release: true }`, five-minute wait bound, progress naming the holder, the `merge` wait record, refusal naming the holder and the `wait: true` escape.
- [x] 1.6 Lost-turn notice in context preparation for a holder that lost its row.
- [x] 1.7 Wording: "working tree" in exclusivity results and the read-only system text, "the build slot" in build conflicts; `coord_who` shows a policy only to same-tree callers and names the turn holder and waiters.

## 2. Tests

- [x] 2.1 Store tests: same-tree gate with a cross-tree pass, per-tree build slot, the relocation drop/keep matrix, turn take/release/loss, argument layout at `ARGV 10`/`ARGV 11`.
- [x] 2.2 Child wiring tests: admission under `join: "ask"` with a cross-tree peer, veto and wait scoping, `coord_merge_turn` results, the lost-turn notice, the wording.
- [x] 2.3 Wait test: `coord_wait` without paths completes while a peer of another worktree is active; the `merge` wait record is written and cleared.
- [x] 2.4 Acceptance scenario `worktrees` in `test/acceptance.mjs`: an edit in one linked worktree is admitted while the other holds `work` exclusivity, and the merge turn passes between the two sessions.
- [ ] 2.5 Live scenario `merge-turn` in `test/live.mjs`: a model refused the turn takes `wait: true` and a holder releases with `coord_merge_turn`; the single live run did not reach the session under test (the helper model substituted `coord_exclusive` for the turn).

## 3. Docs and gates

- [x] 3.1 README: per-tree scope of builds and exclusivity, the tree-follows-directory rule, the merge turn paragraph, wording fixes.
- [x] 3.2 Skills updates: `asc-development` module map and facts, `asc-testing` layers and scenarios for the new operations.
- [x] 3.3 Full gates: `npm test`, `npm run test:managed`, `npm run test:acceptance`, `npm run format:check`, `npm run check:public`, `openspec validate --all --strict`.
- [x] 3.4 Two review passes on the same diff with merged findings; check the wait-resolution relationship note before archiving.
