# Worktree-scoped locks and the merge turn

## Why

The owner now works with one git worktree per task: up to four concurrent sessions of one project, each in its own linked worktree, and only the integration ("merge") contends. The spec still keeps the build slot and exclusivity project-wide (decided in the archived change `2026-11-25-worktree-scoped-claims`, which carries no design.md and so no recorded rationale), so two sessions in two worktrees cannot build or hold exclusivity at the same time, although their file claims never conflict. And nothing coordinates the one operation that is genuinely project-wide: the merge.

## What Changes

- Exclusivity (`work`, `stable-build`), the incumbent veto, the in-flight drain, the build slot, admission under `join: "ask"` and the project wait are scoped to the holder's working tree: a session gates only sessions of the same working tree. No project-wide exclusivity mode remains.
- The build slot becomes `build:checkout@<tree id>`: two sessions build in two linked worktrees at the same time; a second build in the same tree still conflicts.
- A session's working tree follows its directory: a move into a worktree drops the old tree's kept paths, in-flight entries, exclusivity and waits, and keeps the peer report and the merge turn.
- New tool `coord_merge_turn`: one session at a time holds the project's integration turn. It blocks only other merge-turn requests. `coord_who` names the holder; a session that lost the turn is told so at its next model request.
- `coord_who` still lists every session of the project and shows a policy only to a caller in its holder's working tree; the status reminder stays project-wide.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `session-coordination`: scope of builds and exclusivity, admission, both waits, pending-lock naming, and three new requirements: the project merge turn, the lost-turn notice, and the working tree following the session directory.

## Impact

- `src/store.ts` (Lua): same-tree gating, per-tree build slot, relocation on a directory change, turn operations; `ARGV 10` becomes the tree id and paths move to `ARGV 11`.
- `src/index.ts`: the `coord_merge_turn` tool, the lost-turn notice in context preparation, wording.
- `README.md`, skill updates, a `worktrees` acceptance scenario and a `merge-turn` live scenario.

## Out of scope

- Gating shell commands such as `git merge`; the turn is advisory coordination, like the notice on uncoordinated shell writes.
- A fairness queue for turn waiters.
- A worktree or branch field in `coord_who`.
