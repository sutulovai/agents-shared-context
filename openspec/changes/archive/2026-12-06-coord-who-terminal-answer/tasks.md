## 1. Empty project

- [x] 1.1 Red wiring test: five bare `coord_who` calls in an empty project return the sentence alone.
- [x] 1.2 `coord_who` appends guidance only when another session is listed.

## 2. Unchanged answer

- [x] 2.1 Red wiring test: the third identical answer with a peer is the unchanged line plus the guidance.
- [x] 2.2 `coord_who` returns the unchanged line from the third identical answer, keeping the pending-lock sentence.

## 3. Spec and checks

- [x] 3.1 `npm test` green on macOS (101 of 101).
- [x] 3.2 Record the finding in skill `asc-development` and in the live-model findings.
- [x] 3.3 Archive the change and pass `openspec validate --all --strict`.
- [x] 3.4 Live scenario `empty-project` in `test/live.mjs`: green on `zai-coding-plan/glm-5.3-flash` (two runs, 2 and 7 `coord_who` calls, every answer the sentence alone).
