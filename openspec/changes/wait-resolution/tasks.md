# Wait resolution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every wait in a busy project ends by grant, transfer or a cancellation that leaves nothing behind, and `coord_who` shows who waits for what.

**Architecture:** All rules about who holds what stay in the one Lua script in `src/store.ts`. `src/index.ts` gains one tool and writes a wait record around its existing blocking loops. No language model is called.

**Tech Stack:** TypeScript, one Redis 7.4 Lua script, `node:test`.

**Spec:** `openspec/changes/wait-resolution/design.md` and `openspec/changes/wait-resolution/specs/session-coordination/spec.md`.

## Global Constraints

- Tick a box only after the check that proves it has passed.
- No comments in code beyond the mandates of the global instructions.
- No commit and no push unless the user asks in this conversation.
- Threshold 120000 ms, cooldown 600000 ms, exclusivity deadline 300000 ms, as constants next to the other bounds in `src/store.ts`.
- A model-facing result reads one way and a denial is one sentence that names the peer by title.
- A new result shape gets a test that reads it as a model would.
- Verify on macOS. Check `docker ps -a` for `agents-shared-context-*` after the managed tests.
- Update the README sentence each task makes untrue, in the same task.

## Review Focus

1. A session calls `coord_release` with no active membership: it must get the ordinary lost-lease reply, not a created membership. Covered in Task 1, Step 1.
2. A wait record outlives a wait because the process was reloaded mid-wait: the row's field expiry removes it, and the next operation of that session overwrites it. Covered in Task 2, Step 1.
3. A session whose own row is held by an older instance: it keeps read tools and is never limited to `coord_who`. Covered in Task 4, Step 1.
4. `coord_exclusive` cancelled by the user before the deadline: the request is withdrawn as today. Covered in Task 3, Step 1.

---

### Task 1: Release

**Files:**

- Modify: `src/store.ts` (`Operation` union, script)
- Modify: `src/index.ts` (tool registration next to `coord_share`)
- Modify: `test/store.test.mjs`, `test/child.test.mjs`, `README.md`
- Create: `openspec/changes/wait-resolution/tasks.md` boxes for this task

**Interfaces:**

- Produces: `change(redis, project, "release", owner, paths, ttl)` returning `{ status: "released", released: number, kept: string[] }`, where `kept` lists the requested paths that stay reserved because a staged call holds them.

- [x] **Step 1: Write the failing Lua tests in `test/store.test.mjs`**

  `release frees kept paths and keeps the rest`: A claims `one`, `two`, `three`; `run("release", a, ["one", "two"])` returns `released: 2`; `who` shows A with `["three"]`; B's `run("claim", b, ["one"])` returns `acquired`.
  `release without paths frees everything`: same setup; `run("release", a)` returns `released: 3`; `who` shows A with `[]`.
  `release keeps a path held by a staged call`: A runs `call("stage", a, "m1", ["one"])`; `run("release", a, ["one"])` returns `{ released: 0, kept: ["one"] }`; B's claim on `one` returns `conflict`.
  `release of a path another session keeps reports zero`: B releases A's path; A still keeps it; result `released: 0`.
  `release without membership is not a membership`: a session with no row calls `release`; result status is `lost`; `who` does not list it.

- [x] **Step 2: Run `npm test` and confirm the five tests fail with an unknown operation**

- [x] **Step 3: Add `release` to the `Operation` union and to the script**

  It runs after the token check and the read-only gate check, removes the requested paths from `kept`, `keptOrder` and the rederived `paths` unless a pending call holds them, and writes the row with the preserved expiry rule.

- [x] **Step 4: Add the `coord_release` tool in `src/index.ts`**

  Input `{ paths?: string[] }`. It joins through the same admission path as `coord_claim` and returns one sentence: `Released N path(s). None of them is reserved for this session now.` with `kept` paths named when the list is not empty. Tool description: `Release kept files this session has finished with. Without paths, release all kept files.`

- [x] **Step 5: Write the wiring test in `test/child.test.mjs`**

  The fake context claims two paths through `coord_claim`, calls `coord_release` with one, and asserts the result sentence and that `coord_who` for a peer lists one path.

- [x] **Step 6: Run `npm test` and confirm it passes; update the README sentence that says kept paths last until the session goes idle**

### Task 2: Recorded waits

**Files:**

- Modify: `src/store.ts` (`Participant`, `Operation`, script, `who`)
- Modify: `src/index.ts` (`blockOn`, the `coord_exclusive` loop, the `coord_who` formatter)
- Modify: `test/store.test.mjs`, `test/child.test.mjs`, `test/acceptance.mjs`, `test/live.mjs`, `README.md`
- Modify: `.agents/skills/asc-testing/references/live-model-findings.md` after the live run

**Interfaces:**

- Produces: `Participant.waiting?: { kind: "paths" | "project" | "exclusive"; paths: string[]; since: number }` on the `who` reply.
- Produces: `change(redis, project, "wait-mark", owner, paths, ttl, kind, undefined, sinceMs)` writing the record and returning `{ status: "waiting" }`.
- Produces: `change(redis, project, "wait-clear", owner, [], ttl)` removing the record.
- `claim`, `probe`, `project-probe`, `exclusive` with a granted status remove the caller's record on success.

- [x] **Step 1: Write the failing Lua tests in `test/store.test.mjs`**

  `who shows a recorded wait with its age`: A keeps `held`; `wait-mark` for B with kind `paths`, path `held`, `since` = now minus 5000; `who` reply for B has `waiting.kind === "paths"` and the report text gives an age of 5 seconds; after `wait-clear` B has no `waiting`.
  `a successful claim removes the wait`: same setup; A releases; B's `claim` returns `acquired`; B has no `waiting`.
  `a wait mark does not touch admission or paths`: after `wait-mark`, B's `paths` are `[]` and B's `state` is unchanged.
  `a reload leaves no immortal wait`: after `wait-mark`, the field TTL of B's row is positive.

- [x] **Step 2: Run `npm test` and confirm the tests fail**

- [x] **Step 3: Implement `wait-mark`, `wait-clear` and the removal on success in the script**

- [x] **Step 4: Write the marks into `blockOn`**

  `blockOn` takes `wait: { kind: "paths" | "project"; paths: string[] }` in its options. Before the first `step()` it calls `wait-mark` with `since = Date.now()` taken once at the start of the call. Every return path, including `cancelled`, `recover` and `aborted`, calls `wait-clear`.

- [x] **Step 5: Write the marks into the `coord_exclusive` loop**

  Kind `exclusive`, no paths, the same `since` rule, cleared on grant, on the cancellation return and in the `finally` that yields the veto.

- [x] **Step 6: Add the wait line to the `coord_who` report and its model-reading test in `test/child.test.mjs`**

  Line format, one per waiting peer: `<title> (<short ID>) has waited <N>s for <paths joined by ", "> | the project | exclusivity.` The repeat-unchanged signature of `coord_who` omits the age so a ticking age does not reset the counter.

- [x] **Step 7: Extend the `blocking-claim` scenario in `test/acceptance.mjs`**

  While the peer is blocked, the owner calls `coord_who` and the result contains `has waited` and the held path.

- [ ] **Step 8: Run `npm test` and `npm run test:acceptance`; extend the `blocking-claim` scenario in `test/live.mjs` the same way and run it on the model the user names; update README and the live-model findings**

### Task 3: Exclusivity deadline

**Files:**

- Modify: `src/index.ts` (`coord_exclusive`)
- Modify: `test/child.test.mjs`, `test/acceptance.mjs`, `README.md`

**Interfaces:**

- Consumes: Task 2's `wait-clear`.
- Produces: constant `exclusiveMaxMs = 300000` in `src/index.ts`, injectable through the test fixture's clock or delay so the test does not sleep.

- [x] **Step 1: Write the failing test in `test/child.test.mjs`**

  `a pending exclusivity request ends at its deadline`: a peer row holds a staged path; the `coord_exclusive` call reaches the deadline; the result is a cancellation that contains the peer's title; the caller's row has no `policy`; a second session's `coord_claim` returns `acquired`.
  `a user cancel still withdraws the request`: abort the signal before the deadline; the row has no `policy`.

- [x] **Step 2: Run `npm test` and confirm the first test fails by hanging until the test timeout or by looping**

- [x] **Step 3: Add the deadline to the loop**

  Same shape as `blockOn`: a start time, a bound check at the top of each iteration, the cancellation result `Exclusivity request cancelled after 5 minutes: <title> (<short ID>) still has work in flight.`, and the existing `finally` withdraws the request.

- [ ] **Step 4: Extend the pending-exclusivity acceptance scenario with the deadline result, run `npm test` and `npm run test:acceptance`, and update the README sentence on exclusivity**

### Task 4: Own row adoption, read access, unchanged-answer limit

Added after a diagnosis of the owner's lingadingo sessions: 2,046 `coord_who` calls in 48 hours, 92.6% in four reviewer sessions that were limited to `coord_who` alone after `session.move`, with the message of an `occupied` reply. The waited-path transfer planned here first is dropped: no wait on a kept path was observed.

**Files:**

- Modify: `src/store.ts` (token mismatch on `join` and `parallel`)
- Modify: `src/index.ts` (`context` hook, `coord_who`)
- Modify: `test/store.test.mjs`, `test/child.test.mjs`, `README.md`

- [x] **Step 1: Write the failing tests** — `a reloaded session adopts its own row unless the row holds a policy`, `a session whose own row is held by an older instance is not boxed into coord_who`, `coord_who goes quiet after quick repeated answers and returns after the pause`
- [x] **Step 2: Run `npm test` and confirm they fail**
- [x] **Step 3: Adopt the row when it holds no policy; allow read, glob, grep, `coord_who` and `coord_wait`; withdraw `coord_who` for a minute after three quick unchanged answers**
- [x] **Step 4: Update the three tests that encoded `occupied` for a row without a policy; update the README sentence on adoption**

### Task 5: Ended peers are swept

**Files:**

- Modify: `src/store.ts` (`sweep` operation)
- Modify: `src/index.ts` (`sweepEnded`, `enter`, `reserve`, `coord_who`, the `probe` and `exclusive` post-step)
- Modify: `test/store.test.mjs`, `test/child.test.mjs`, `README.md`

- [x] **Step 1: Write the failing tests** — `sweep removes another session's row, never the caller's, and creates no row`, `a blocker the host reports as ended is swept before the refusal reaches the model`, `coord_who does not list a peer the host reports as ended and says so`
- [x] **Step 2: Run `npm test` and confirm they fail**
- [x] **Step 3: Implement `sweep` and `sweepEnded`**
- [x] **Step 4: Run `npm test`**

### Task 6: Close the change

**Files:**

- Modify: `.agents/skills/asc-development/SKILL.md` invariants and the layers table in `.agents/skills/asc-testing/SKILL.md` where the new operations and scenarios changed them.
- Modify: `openspec/changes/wait-resolution/tasks.md`

- [ ] **Step 1: Run `npm run format:check`, `npm run check:public`, `openspec validate --all --strict`, `docker ps -a`**

- [ ] **Step 2: Review twice on the same diff (OCR in delegation mode, then `ponytail-review`), merge findings, fix the authorized ones and re-run Step 1**

- [ ] **Step 3: Report the branch and offer `openspec archive wait-resolution --yes` and the commit; neither runs without the user's request**
