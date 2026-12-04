# Tasks

- [x] 1.1 Red test in `test/child.test.mjs`: with a title different from the ID, the progress title is `Waiting for session <title> (<last six ID characters>)`.
- [x] 1.2 Carry the blocker's title in the retry step of `coord_claim` and `coord_wait`; `blockOn` writes it into the title.
- [x] 1.3 Spec delta: a scenario under "Wait progress"; README unchanged, because it does not describe the title.
- [x] 1.4 `npm test`, `npm run test:acceptance`, `npm run format:check`, `npm run check:public`, `openspec validate --all --strict` green on macOS.
