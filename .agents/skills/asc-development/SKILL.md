---
name: asc-development
description: Use when changing TypeScript or Lua under src/, wiring or reordering OpenCode hooks and tools, changing the Redis data layout, packaging the plugin, reviewing a change before a commit, or updating the README or OpenSpec in the agents-shared-context repo. Gives the module map, the invariants a change must keep, the order of a change, the review steps before a commit, and points at the verified OpenCode 2.3.2 behaviours and at every mistake that already happened here.
---

# Developing the plugin

Read [references/opencode-and-redis-facts.md](references/opencode-and-redis-facts.md) before touching a hook, the Lua script, or anything that depends on how OpenCode reports a session. It lists what was verified on OpenCode `2.3.2` and Redis `7.4`, and the wrong assumption each entry replaced. For a red test, read skill `asc-testing` and its failure playbook first.

## Module map

| File                | Responsibility                                                           | Depends on                  |
| ------------------- | ------------------------------------------------------------------------ | --------------------------- |
| `src/store.ts`      | One Lua script. All shared state and every rule about who may hold what. | Redis 7.4 hash field expiry |
| `src/resources.ts`  | Project identity, path normalization, build and shell-write classifiers. | Nothing in the plugin       |
| `src/connection.ts` | Redis connection with bounded waits; managed container lifecycle.        | Docker CLI                  |
| `src/index.ts`      | Hooks, tools, commands, session membership, warnings.                    | All of the above            |

Rules live in Lua when two sessions can race for them. Rules live in TypeScript only when they concern one session's own bookkeeping.

## Invariants

- **Fail open, never lie.** When Redis cannot answer, the edit proceeds with a visible warning. `coord_who` reports unavailability instead of an empty project. An OpenCode `deny` is never upgraded to `allow`.
- **One atomic decision.** A claim checks every peer and writes in the same Lua invocation. There is no read-then-write across two calls and no key scan outside the project hash.
- **Ownership is a token.** Renewal and release are refused when the token differs. A new plugin instance with the same session ID adopts its own row when the row holds no exclusivity policy, whatever work it records, and gets `occupied` while it holds one. A host-driven join is the proof that its instance is the live one; a timer-driven renewal never adopts. (2026-12-14: adoption used to require in-flight work, so a reviewer moved by `session.move` got `occupied`, was left with `coord_who` alone, and called it 866 times.)
- **Native edits are provisional.** A claim taken for a tool call exists until that call finishes. Rejection or failure abandons only that call's claim.
- **Parallel needs both sides.** A newcomer's choice cannot override a veto. Exclusive `work` mode outranks earlier file claims because their owners are read-only meanwhile.
- **A grant must be usable.** A session told "exclusive" must be able to edit; a tool called "wait" must actually wait. A live model lost trust in both when they did not, and went looking for a way around the plugin.
- **One call, not a loop.** An LLM-facing tool returns a terminal, decided outcome in one call. Any inspect, acquire, block, re-check cycle runs inside the plugin — atomically in Lua or as a blocking call that retries server-side — never as model turns. A blocked model left to poll `coord_who` made ~77 polls until its context burned; one blocking `coord_claim` with `wait: true` replaced that state machine, and the live model then polled zero times through 40 owner edits.
- **Nothing is stored that is not needed for coordination.** Session IDs, titles, relative paths, tokens, a short reason. No prompts, diffs or credentials.
- **Bounds everywhere.** 128 sessions per project, 256 paths per session, 32 concurrent provisional calls, 160 characters for a reason. Each has a visible status (`full`), never a silent drop.
- **A file belongs to one working tree.** Linked worktrees share a project but not files: a file resource carries a hash of its working tree. Exclusivity, the incumbent veto, the in-flight drain, the build slot, admission under `join: "ask"` and the project wait gate only sessions of the same working tree; the `coord_who` listing, the status reminder and the merge turn stay project-wide.
- **The merge turn rides the holder's row.** Stored on the holder's row under its lease: renewed with it, lost with it. It blocks only other merge-turn requests — no shell command is gated, it is advisory like the shell-write notice. The holder's belief is verified against Redis at each model request (`turn-check` in the `context` hook), and a lost turn is reported once. `coord_share` never frees it; a holder can always release it, even when read-only.
- **A session's working tree follows its session directory.** The scope used to be cached per member, so a session that used a coord tool and then moved within one run kept the old tree and gated the wrong one. The scope is re-derived at each operation: a tree change inside one project (`relocate`) drops the old tree's kept paths, in-flight entries, policy, wait record and project-wait bookkeeping, and keeps the peer report and a held merge turn; a move to another project ends membership.
- **Memory defers to Redis.** A veto, membership or claim that Redis no longer holds is gone. The next operation rejoins from ordinary admission instead of refusing with `lost`.
- **The lock explains itself.** Every fact a decision depends on is readable from the stored row: a pending marker or in-flight path kept only in one process's memory is invisible to peers and lost on reload. (2026-11-28 phantom-drain: provisional work tracked only in process memory left stale rows no survivor could settle or verify.)
- **No phantom in-flight work.** A finished tool call whose provisional claim was not acknowledged is settled on the next successful operation, or every exclusivity request stays pending.
- **Every wait has an end and a record.** A blocked `coord_wait`, waiting `coord_claim` or `coord_exclusive` writes `waiting` on its own row (`wait-mark`, cleared by `wait-clear` and by the grant); a kept path leaves a row through `coord_release` as well as idle and expiry. Any new blocking loop marks and clears the same way, or `coord_who` cannot say who waits for what.
- **A row write that drops kept paths rederives `paths`.** `kept`, `keptOrder` and `paths` are three views of one set; changing one without the others shows a freed file as held (2026-12-14: the first `release` freed `kept` and `coord_who` still listed the file).
- **No `return <promise>` inside a `try` whose `finally` awaits.** `blockOn` ends in `return await …` for that reason: a rejected promise returned through an awaiting `finally` is reported as an unhandled rejection and fails the test on Node 26.13.1, while the same code without the `finally` passes.
- **Never one tool.** A session that cannot coordinate keeps `read`, `glob`, `grep`, `coord_who` and `coord_wait`. A restriction to `coord_who` alone is a box the model cannot leave, and a subagent has no user to run a slash command.
- **A guidance sentence is not a loop breaker.** Three identical `coord_who` answers under thirty seconds apart withdraw the tool for sixty seconds through the `context` hook (`whoPausedUntil`); a call that still arrives gets the short line. Before that, a live session read "Unchanged" 550 times and kept calling.
- **The host outranks a row that says nothing is happening.** On a refusal by a peer, and for every peer `coord_who` lists, `sweepEnded` asks `ctx.session.get` whether that session is idle; an idle peer's row is deleted by `sweep`. Busy or no answer changes nothing. The sweep runs in the caller (`enter`, `reserve`, `coord_who`) and retries once; inside `transact` only after `probe` and `exclusive`, whose loops retry by themselves. Sweeping in both places for one reply makes the caller's own check see no row and skip the retry (2026-12-14).
- **Text from other sessions is data.** Titles and reasons are written by other agents and reach this session's model. The system text tells the model to treat them as information.
- **A model-facing result reads one way.** The Lua `who` returns every row, including the caller's; only `coord_who` strips the caller, states an empty project in words, and names a peer that stopped renewing (2026-12-04: a session read its own row as a working agent and stopped). A new result shape gets a test that reads it as a model would. Tests read a session's own row through `change(…, "who", …)`, never through the tool.
- **Notices are one sentence.** A denial or warning names the peer by label, never by session ID, and states the choice or fix once. The owner rejected multi-sentence coordination prompts as machine-facing noise.

## Order of a change

1. Write the behaviour as an OpenSpec change (`openspec new change <name>`), with a failing test at the lowest layer that can express it.
2. For a Lua change: extend the `Operation` union in `src/store.ts`, then the script. See the argument layout below.
3. For wiring: extend the `fixture(t)` fake context in `test/child.test.mjs` only with methods the plugin really calls.
4. Run `npm test`, the acceptance suite, and the managed suite when `src/connection.ts` changed. Add or extend a live scenario when the change concerns what a model will see or decide.
5. Update the README sentence the change made untrue. Then review the change (next section).
6. `openspec archive <name> --yes`, then `openspec validate --all --strict`. List the new archive directory: it must contain `.openspec.yaml` and `tasks.md`. Shorten a requirement before archiving when the delta added text to it: strict validation fails above 500 characters, and editing the archived copy afterwards is not possible. A requirement text over 500 characters fails strict validation; state one behaviour per requirement and put details in scenarios.
   A `MODIFIED` block replaces the whole requirement: copy every existing scenario into it and add the new ones, or the archive stops with "scenario(s) not present in the modified block". A new requirement header placed above existing scenarios takes those scenarios with it; check which requirement each scenario sits under after an edit.

## Review before a commit

The owner's standing rule: every change is reviewed through two passes on the same diff, and the findings are merged into one list.

1. **OCR in delegation mode.** The skill file lives in another repository on this machine, so it may not load here; follow its steps directly. `ocr delegate preview --format json` lists the reviewable files and the excluded ones. `ocr delegate rule --format json <paths…>` returns the rule checklist. Read every reviewable file against that checklist and account for each file as reviewed or skipped with a reason. This repository has no `.opencodereview/rule.json`, so the system rules apply. They forbid nested ternaries, `var`, loose equality and `any`; a chain of `? :` in `describe()` and in the acceptance harness was the first finding.
2. **`ponytail-review`** on the same files: bugs, risks, scale, missing tests, speed, lean.
3. An independent reviewer on a capable model is worth its cost for this code. Give it the spec path and the owner's deliberate decisions, or it will report those decisions as defects. Restrict it to reading. It may still run things: check `docker ps -a` and for stray `opencode` processes while and after it runs, and look at container creation times before blaming it for anything.

Report findings merged, most severe first, each with file:line, the case that triggers it and the smallest fix.

## Lua argument layout

`change()` passes positional arguments to the script. Adding one means shifting every index after it.

```
ARGV 1..5   op, id, token, label, ttl
ARGV 6      call id (message:id) for provisional claims and veto requests
ARGV 7      policy mode
ARGV 8      policy reason; the merge-turn reason when no policy is given
ARGV 9      expected veto request for a build that requires stable sources
ARGV 10     tree id
ARGV 11..   paths
```

`wait-mark` carries its wait kind in ARGV 6 and stamps `since` from Redis time on the first mark only, so retries never reset a wait's age. `answer()` takes an 11th parameter, `since`, so a reply can carry an age stamped by Redis. The operations that compare against peers carry the tree id as `ARGV 10` and gate on rows of the same tree; the merge turn itself is project-wide, and `relocate` is the one operation that changes a row's tree. `turn-check` is read-only and returns before the final `HSET`. Operations that compare against peers are listed in one `if` before the `HGETALL`. A new read-only operation must also return before the `HSET` at the end; `probe` shows the pattern. Every return path after a write must leave `pending`, `kept`, `policy` and `build:checkout` in a state that matches what the caller will do next.

## Things that broke before

Plugin:

- Two sessions creating the managed container at once: the second `inspect` ran before Docker made the container visible. The loop retries `no such container` a few times before giving up.
- A session that ended while another operation was still resolving its member record. `end()` is serialized through the `ending` map, and a new member record waits for it.
- `session.idle` arriving for a session that had already started new work. The handler re-reads session time and ignores the event when `idle` is older than `busy`.
- A cancelled `coord_wait` ending a session that was already an active participant. It now ends membership only for sessions that had not been admitted.
- The event stream ending without an abort. Renewal keeps running on its timer and falls back to the host's session status.
- An outage notice left in a session's instructions after Redis came back, when the session only ever waited. `recovered()` now runs on every successful admission and reservation.
- `coord_wait` was a no-op for a parallel session, and exclusive `work` mode was still blocked by earlier claims. Both were found by live models, not by tests.
- A repeated-output guard compared full `coord_who` output and could never fire: each result carries a live `expiresInMs` countdown that differs on every call. Compare a signature that omits per-call volatile fields, not the raw text.
- Found by an independent reviewer, each with a test now: a stale in-memory veto blocked its own owner after a lease loss; two linked worktrees conflicted on same-named files; a claim on a directory reserved nothing; a session without a Redis record was told "another session is active" when it asked for exclusivity; a once-per-session notice was spent on a failed command; `coord_who` printed `[]` for a session that had left.
- A model that distrusts a quiet command reruns it. The tool result of a finished stable build states that source protection ended, so a rerun asks for it again.
- The unused `drop` operation was removed from the Lua script and the `Operation` union together. An operation with no caller in `src/index.ts` is dead code.
- `coord_who` guidance fired on an empty project and outlived the turn that earned it (2026-12-05). The repeat counter resets only when the answer changes, so after three bare calls every later empty answer told the model to claim or wait for nothing, and a live session polled about 37 times. Guidance now needs a listed peer, and the third identical answer is one unchanged line that keeps the pending-lock sentence.
- A session that called a coord tool and then moved into a worktree within one run kept the working tree computed at its first operation: the scope was cached per member, so its exclusivity and build slot gated the wrong tree. The scope is now re-derived from the session directory at each operation, and a tree change inside one project relocates the row.
- A row or a caller without a tree id (`same()` in the script) is treated as project-wide: its policy gates every tree and every tree's policy gates it, so a mixed-version project over-gates instead of under-gating, and a legacy build slot without a tree suffix drains nobody. Keep that rule when touching the script; it is the rolling-upgrade guarantee.

Working in the repository as an agent:

- The harness built its plugin options in one refactor with `managed` inverted. Outage scenarios hid it. Guards in `test/acceptance.mjs` now fail on the first container.
- A review by the author misses the author's assumptions. The inverted flag, the port-1 assumption and the `PWD` problem were each found by looking at evidence from outside the code: a config file, a container list, a `redis-cli MONITOR` log.
- Tool slips that cost a round each: an edit that inserted a literal `+` line into a YAML file; a shell redirect placed before the directory it writes into exists; a `mkdir -p` that stopped one level short. Re-read the file after a mechanical edit.
- `openspec new change` can report "already exists" after creating the directory. Write the artifacts into the directory it names and check the result after archiving.
- Changing a plugin default broke a unit assertion that encoded the old mode's semantics (an observer got patch tools only under `join: "ask"`). When changing a default, grep test assertions that branch on the mode, not only README and message strings.
- A skill that quotes a forbidden literal, such as a home-directory prefix, fails the public-tree scan. Describe patterns in words.

## Packaging and the public repository

The package is public and pinned to one OpenCode version.

- `@opencode/plugin` is imported type-only, so the package carries no `peerDependencies`; the `devDependencies` entry pins the version every check runs against. Changing it means re-running every layer.
- `test/suite.mjs` asserts the exact file list of the packed tarball. A new file under `dist/` must be added there, or the suite fails at the allowlist.
- The consumer install in the suite runs with `--ignore-scripts`. So does `npm ci`. Nothing in this package needs an install script.
- Before proposing a commit, run `npm run check:public`. It fails on home-directory paths, internal hostnames, key patterns, access tokens and live session identifiers in any tracked or untracked file.
- Never commit or push without an explicit request in the conversation. Report the branch and offer.
- CI runs on Linux with Node 22. Local verification was on macOS arm64 only. Say so when reporting; do not call a platform verified that was not exercised.

## Platform

The owner runs macOS, and that is where results count. Run checks in a Linux container only when the change is Linux-specific, when CI failed on Linux, or when the owner asks. One such run cost an hour and proved nothing: it replaced `node_modules` with Linux binaries and had to be redone on macOS. Say which platform a result was observed on.
