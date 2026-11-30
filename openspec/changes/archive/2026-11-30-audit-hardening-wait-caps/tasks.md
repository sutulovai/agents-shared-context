# Tasks

## 1. Bounded blocking waits (finding 1)

- [x] 1.1 Test first in `test/child.test.mjs`: a `blockOn` call whose step always reports a retry returns the cancellation result once `maxMs` elapses.
- [x] 1.2 Add `maxMs` (default five minutes) to `blockOn` in `src/index.ts` and check it at the top of the retry loop.
- [x] 1.3 Spec delta: "Waiting for held resources" and "Blocking explicit claims" MODIFIED with the bound and a deadline scenario each.
- [x] 1.4 README: state the five-minute bound for `coord_claim` with `wait: true` and `coord_wait`.
- [ ] 1.5 Store and child suites green.

## 2. Path cap against pending work (findings 2, 4)

- [x] 2.1 Red tests in `test/store.test.mjs`: staging pending paths past the combined 256 cap is refused with `full`; a pending path survives eviction pressure.
- [x] 2.2 Lua: refuse `stage` with `full` when the pending union after the operation exceeds 256; keep kept-claim eviction as is.
- [x] 2.3 Spec delta: "Bounded per-session path tracking" MODIFIED with the staging refusal and a pending-preservation scenario.
- [x] 2.4 Store suite green.

## 3. Validation errors refuse the edit (finding 3)

- [x] 3.1 Red test in `test/child.test.mjs`: an edit evaluation containing a control-character path is denied with the validation message.
- [x] 3.2 `editResources` in `src/resources.ts` rethrows rejections other than "Path outside this checkout"; the permission hook in `src/index.ts` denies the edit with that message.
- [x] 3.3 Spec delta: "Input validation refusals" MODIFIED with the edit-hook denial scenario; outside-checkout behaviour unchanged.
- [x] 3.4 Child suite green, outside-checkout notice test still passes.

## 4. Redis outage during a blocking tool (finding 5)

- [x] 4.1 Test in `test/child.test.mjs`: a `wait: true` claim whose Redis proxy goes offline mid-wait returns the unavailability message and reserves nothing.
- [x] 4.2 Child suite green.

## 5. Capped who reply (finding 7)

- [x] 5.1 Red test in `test/store.test.mjs`: `who` reports at most the first eight paths per peer plus `pathsTotal`.
- [x] 5.2 Lua `who` branch truncates paths to eight and adds `pathsTotal`; `Participant` gains the optional field.
- [x] 5.3 Spec delta: "Project-scoped activity" MODIFIED with the cap; README `coord_who` sentence updated.
- [x] 5.4 Store and child suites green.

## 6. Packaging and refactors (findings 6, 8, 9)

- [x] 6.1 Remove `peerDependencies` and `peerDependenciesMeta` from `package.json`.
- [x] 6.2 One `allowTools(tools, allowed)` helper replaces the four gating loops in `src/index.ts`.
- [x] 6.3 Export `maxPaths` and `pathByteLimit` from `src/store.ts`; use them in `change()`, the tool-input checks in `src/index.ts`, and `fileResources`.
- [ ] 6.4 Full suite, format check, `openspec validate --all --strict`, and `npm run check:public` green.
