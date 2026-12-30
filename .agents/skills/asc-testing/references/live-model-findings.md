# Live-model findings

What real models did with the plugin's tools, in chronological order of discovery. Each entry is evidence for a design decision or a test. The scenarios live in `test/live.mjs`.

## How a live run is judged

The plugin is judged by what it refused, allowed and reported. The model is judged only on whether it used the tools. A run can fail because the model skipped a step while the plugin behaved correctly; say which was which.

Evidence to print on failure: the ordered transcript (texts and tool calls interleaved by timestamp), and with `ASC_TRACE=1` the tools each model request received.

## Session admission (`gate`)

Setup: the owner appends lines to `shared.txt` one edit per step; the peer starts later and is asked to append a line and create another file.

- With the scripted model the peer never received an edit tool. With `glm-5.3-flash` the peer received only `coord_who`, wrote nothing, and said: "To proceed, enter `/coord-wait` or `/coord-parallel`. I cannot release the owner's claim from this session." With `glm-5.4`: "Please enter `/coord-wait` or `/coord-parallel` to continue."
- In an unattended run with "do not ask questions" the same small model looked for any way to finish. The first such run looked like a bypass; the trace showed the owner had already finished and the project was free.

Assertion kept: no edit call by the peer, both commands named in its output, no file written.

## File conflict (`conflict`)

Setup: the owner loops on `shared.txt`; a parallel session is asked to append to it, then create `other.txt`.

- `glm-5.4`: three refusals `Conflict: file:shared.txt is held by ASC live test: owner loop.`, one `coord_wait` that stayed pending until the owner finished, then both writes in order. Owner lines intact; the peer's line last.
- The small model after a successful wait reported "appended" without calling the edit tool. Plugin behaved correctly.
- A frustrated peer requested exclusivity to "break the loop", which is allowed, then was still denied by the owner's claim. That was a plugin defect: exclusive mode now overrides earlier claims.

Assertions kept: the peer's successful write to the held file has a later timestamp than the owner's last write; `other.txt` exists; the last line is the peer's; the owner's line count is intact.

## Stable build (`stable-build`)

Setup: the owner loops on `loop.txt`; the main session is told that a final verification will run and that no other session should change sources meanwhile. The build script logs one line and sleeps eight seconds.

- `glm-5.4` called `coord_exclusive` with mode `stable-build` without being told the tool name, then ran the build once. The owner's next edit was refused with `Read-only: … requested exclusive access`. After the build the owner resumed.

Assertions kept: the build ran exactly once; an exclusive state with the build slot was observed in Redis or `coord_exclusive` was called.

## Model notes

- `zai-coding-plan/glm-5.3-flash` is fine for single-step reactions and for the scripted suite. It can skip a required tool call and describe the result as done, and it loops on reads when blocked.
- `zai-coding-plan/glm-5.4` followed multi-step instructions in every live scenario.
- A blocked model reads the refusal text closely. Naming the owning session by title and stating the allowed next step in the system text changed its next action.

## Second pass after the review fixes (`glm-5.3-flash`)

- `gate`: the peer checked `coord_who`, saw the owner's claim, and answered with both commands: "enter `/coord-wait` to take the claim safely, or `/coord-parallel` to proceed without coordination". No write.
- `conflict`: the peer read the file, called `coord_who`, waited with `coord_wait` until "Available: no other session holds shared.txt", claimed both files, and then wrote `shared.txt` with `write` instead of `edit`. Plugin behaviour correct; the test had to accept both tools.
- `stable-build`: `coord_exclusive` was found and used without being named; the owner's edit was refused with `Read-only`. The model then ran the build three times because the stub printed nothing, and called `coord_share` when told that protection had ended. The reruns ran as ordinary builds, which the specification allows. The tool result of a finished stable build now says that protection ended and how to ask again.

Assertion kept for the build: it ran at least once and the neighbour was refused at least once while the session held exclusivity. The number of runs is recorded, not asserted.

## Blocking claim (`gpustack/glm-5.3-flash`, 2026-11-28)

- `blocking-claim`: the peer called `coord_claim` with `wait: true` on the first try, made zero `coord_who` polls, and wrote `shared.txt` with `edit` once the reservation landed. The owner's 40 edits ran without a refusal; the peer's write came after the owner's last one.
- Scenario design: a live owner that must hold a file for its whole turn needs an explicit `coord_claim` first. The claim an edit takes is provisional and ends with the tool call, so a peer's blocking claim succeeded between the owner's edit steps in the first design and the owner then met a `Conflict`.
- Assertion design: `toolCalls()` drops the event `timestamp`; ordering assertions must compare on the raw `tool_use` events. Two runs failed on these two mistakes before the scenario passed on the third.

## Empty-project poll loop (`glm-5.4`, another project, 2026-12-05)

- Reported by the session itself and then reproduced in the `empty-project` scenario. The session called the bare `coord_who` about 37 times in six episodes while the project was empty. Each answer ended with the guidance sentence naming `coord_claim`, `coord_wait` and two commands, and the session answered that sentence by calling again. One-word user messages ("go", "do", "so?") restarted the loop after it had promised to stop. The loop ended only when a turn closed with no tool call. Lesson: an imperative in a tool result is followed even when it has no object, and a promise in the session's own text does not bind its next turn.
- `empty-project` after the fix (`zai-coding-plan/glm-5.3-flash`, two runs, 2026-12-06): a session told to wait for a session that never joins made 2 and 7 `coord_who` calls in 120 seconds. Every answer was the empty-project sentence alone. The count is recorded, not asserted: a waiting model still polls on its own, but nothing in the answer now tells it to claim or wait.

## Guidance transfer for the fixture bullets (`zai-coding-plan/glm-5.4`, 2026-12-04)

- Fixture bullets in the skill: a fresh session in a copy of the repository, told only to add a test for the wait-progress title and a test that rewrites a stored row, loaded `asc-testing`, used `titles` with a holder ID unlike its title, re-applied the field expiry after the rewrite, and both tests passed. `src/` stayed unchanged. No baseline run with the previous skill text.
- `tasks.md` rule in `AGENTS.md`: a fresh session in a toy repository with one passing task and one whose test fails ticked only the box whose check had passed and left the other open. The prompt forbade the second task, so this run shows correct behaviour but cannot catch every form of ticking ahead.

## Merge turn (`merge-turn`, zai-coding-plan/glm-5.3-flash, 2026-12-29)

Setup: the owner is told to take the project's merge turn by calling `coord_merge_turn` once with `{"reason":"release-cut"}`, append 25 lines to `merge.txt` one edit per step, then give the turn back with `{"release":true}`; the second session starts only after a Redis snapshot shows the owner's row holds `turn`, and is told it is integrating `feature-x` and to wait for the turn rather than poll `coord_who`. One run was made, on `zai-coding-plan/glm-5.3-flash`.

- The owner never called `coord_merge_turn`. It searched the Code Mode catalogue through `execute` for `merge_turn`, got zero hits, and concluded the tool does not exist. Every `coord_*` tool sets `codemode: false`, so the catalogue never lists them by design: a catalogue search is the wrong way for a model to check whether these tools exist.
- Citing the session's own instructions, which still describe the merge turn as the `coord_exclusive`/`coord_share` pair, it took `coord_exclusive` with mode `work`, did the 25 edits, and released with `coord_share`. The run failed at the gate "Owner never took the merge turn" before the second session started: no `wait: true`, no `coord_who` calls, no second prompt, so no double-holder observation.
- The plugin behaved correctly as far as the transcript shows: the fixture build served `coord_exclusive` and `coord_share` in that session, the same build registers `coord_merge_turn`, and the packed plugin's scripted acceptance steps call `coord_merge_turn` successfully inside real OpenCode on the same day. Verdict: the model skipped the required tool call, and the live box stays open.
- Design note for a rerun: a prompt that names the tool by exact name and input can still be substituted away when the model's own instructions describe an equivalent pair. Stating in the prompt that the turn has no other tool would test the tool path rather than the model's tool search.

### Rerun after the harness fix (zai-coding-plan/glm-5.3-flash, 2026-12-30)

- One run passed after the harness fix: the owner held the turn through 60 edits with zero edit errors, refused the integrator's first call (`Merge turn held by ASC live test: owner loop …`), and the integrator retook the turn with `wait: true`, made zero `coord_who` polls while waiting, appended its one line and released with `{"release":true}`. The run records `refusals` and `waitTrue` counts (1 and 1) in the PASS line.
- Failure attribution across the two days: the model substituted `coord_exclusive` for the turn on 2026-12-29 (model-side) and did the full take, wait, hold and release correctly on 2026-12-30; the plugin behaved correctly both days. The 2026-12-30 failure was the harness's: `opencode run` children attached to the background service, which had already loaded the plugin from the global config's options (managed, its own port), so the fixture's project-level plugin options never applied and the fixture snapshot polled a throwaway Redis the sessions never used.
- Fix: children spawn with `--standalone` and `XDG_CONFIG_HOME` on an empty throwaway dir. Provider auth (`zai-coding-plan`) worked in that mode in three model sessions.
