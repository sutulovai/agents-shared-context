# Design

## Context

Verified 2026-12-29: the owner moves to one git worktree per task — up to four concurrent sessions per project, each in its own linked worktree. Only the integration ("merge") contends; everything else is disjoint by tree. The main spec still says "Build and exclusivity resources SHALL stay project-wide" (session-coordination :64). That sentence came from the archived change `2026-11-25-worktree-scoped-claims`, which has no design.md, so no rationale for keeping builds and exclusivity project-wide exists. File claims have been tree-scoped since that change.

## Decisions

Owner's decisions; reviewers must not report them as defects.

- **A1 — kept, scoped.** A session gates only sessions in the SAME working tree: exclusivity (`work`, `stable-build`), the incumbent veto, the in-flight drain, the build slot, admission under `join: "ask"`, and the project wait (`/coord-wait`, `coord_wait` without paths). The working tree is the git top level of the session's directory; a session outside git is its own working tree. `coord_who` still lists every session of the project. `stable-build` protects sources and takes the build slot in the holder's working tree. No project-wide exclusivity mode remains; the project-wide real operation is the merge turn.
- **A2 — kept with a new shape: the tool `coord_merge_turn`, not a mode of `coord_exclusive` plus `coord_share`.** Exclusivity and the turn differ in scope (working tree vs project), in what they wait for (drain of in-flight work vs the current holder only) and in what they block (peers' edits vs nothing but other turn requests). The row's `policy` is single-valued, and `coord_share` drops it, while an integration turn must be able to hold the turn AND request `stable-build` for the tests it re-runs. `coord_share` must never free the turn, while it must end source protection. The tool is named for the turn and its results say only whether this session holds or released it, so a model reads them one way.
- **A3 — dropped: `coord_who` gains no worktree/branch field.** A branch name needs a git call per session and reads `HEAD` on the detached worktrees the harness cuts (verified: a fresh harness worktree reports `## HEAD (no branch)`). `coord_status.reference` (at most 300 characters) already carries `<branch>@<worktree path>` by the owner's standing convention, and `coord_who` prints it with its age. The live-model findings (`.agents/skills/asc-testing/references/live-model-findings.md`) show models act on the refusal sentence and the peer title, never on a location field. With A1, "does that peer's exclusivity block me?" is answered directly, because only same-tree policies are shown. Nothing is stored that is not needed for coordination.
- **Supporting decision — the working tree follows the session directory.** Found during the first live run: the scope was computed once per member from the session's directory at first use, so a session that called a coord tool and then moved into a worktree within one run kept the OLD working tree (same project key, wrong tree). With tree-scoped gating that would put its exclusivity and build slot over the wrong tree. The scope is derived from the session's directory at each operation.

## API shape

- `coord_merge_turn({ reason, wait? })` takes the turn; `reason` is 1–160 characters. `coord_merge_turn({ release: true })` returns it. Rejected: a project-wide mode on `coord_exclusive` freed by `coord_share` — see A2 for the reasons.
- Without `wait`, a held turn returns a refusal naming the holder (title, last six of its session id, age, reason) and the escape `wait: true`. With `wait: true` it blocks like a waiting `coord_claim`: at most five minutes, cancellable, progress names the holder, a `waiting` record of kind `merge` is written and cleared at the end, and the call returns one decided outcome.
- A turn request first obtains ordinary admission.
- `coord_share` releases exclusivity only and never the turn.
- The `coord_exclusive` description and its `work` grant point to `coord_merge_turn`: a live model substituted `work` exclusivity for the turn because the tool catalogue has no `coord_merge_turn` entry.

## Storage

- The session row gains `tree` (the working-tree id of its session directory) and `turn` (set while this row holds the project's merge turn). The turn rides the row's lease: renewed with it, lost with it. One holder per project.
- Lua arguments after the change: `ARGV 10` is the tree id; paths start at `ARGV 11`. Positions 1–9 keep their current meaning.

## Risks

- **Rolling upgrade.** A row or a caller without a tree id — written by the previous plugin version, or a test calling the store directly — is treated as project-wide: its policy gates every tree, and every tree's policy gates it, so a mixed-version project over-gates for the upgrade window and never under-gates. A legacy build slot without a tree suffix drains nobody. The README already says to use the same plugin version in all participating sessions.
- **No fairness queue.** Turn waiters race inside Redis like waiting claims; nobody is served in arrival order.
- **The turn is advisory.** Shell commands such as `git merge` are not gated; the turn coordinates agents the way the shell-write notice does, not the way file claims do.

## Relationship to wait-resolution

`wait-resolution` adds requirements only (release, recorded waits, own-row adoption, read access, the unchanged-answer pause, the ended-peer sweep, the exclusivity deadline); its delta modifies no existing requirement. This change modifies existing requirements against the main spec at HEAD and adds the `merge` kind to the recorded waits that `wait-resolution` introduces. The owner must check the archive order: whichever change archives second needs its delta re-read against the result of the first, in particular the `Recorded waits` kinds, the unchanged-answer pause's effect on `coord_who`, and the exclusivity deadline.

## Implemented by the builder

- **Tree id.** `treeId` in `src/resources.ts` hashes the git top level of the session directory with SHA-256 and takes the first 8 hex characters; the project key hashes the git common directory. A session outside git is its own working tree, rooted at the session directory.
- **Lost-turn notice.** Produced in the `context` hook after an active admission, from the row's `turnEnded` flag set when a renewal loses the lease. A holder's belief is also verified against Redis at each model request: a read-only `turn-check` operation runs in the same hook while the session believes it holds the turn, and a row that no longer holds it sets the same one-time notice, "This session no longer holds the project merge turn. Call coord_merge_turn before integrating."
- **Read-only holder keeps the release.** A holder that is read-only in its working tree — a peer of the same tree holds exclusivity — keeps `coord_merge_turn` available so it can always give the turn back with `{ "release": true }`.
- **Relocation.** A move within one project drops the old tree's kept paths, in-flight entries, exclusivity policy, wait record and project-wait bookkeeping, locally and on the row, and keeps the peer report and a held merge turn. A move to another project ends membership. A move within the same tree updates only the local scope, with no store write.
- **Build slot key.** `buildKey(treeId(scope))` in `src/index.ts`: `build:checkout@<tree id>` for a session in git, plain `build:checkout` when the tree id is empty.
