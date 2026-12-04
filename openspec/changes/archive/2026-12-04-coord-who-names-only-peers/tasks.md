# Tasks

## 1. `coord_who` lists other sessions only

- [x] 1.1 Red test in `test/child.test.mjs`: the caller's own ID is absent from the list; a peer is present.
- [x] 1.2 Red test: with no other session the result is `No other session is active in this project.`
- [x] 1.3 Filter the caller's row in `coord_who` in `src/index.ts`; empty list becomes the sentence.
- [x] 1.4 Red test and fix: the `waiting` refusal adds the stopped-session sentence when the blocker stopped renewing (`describe`).

## 2. Overdue renewal is marked

- [x] 2.1 Red test: a peer row with a lease below eighty percent of the duration is named in a sentence after the list; a healthy peer adds no sentence.
- [x] 2.2 Compute the mark from `expiresInMs` in `coord_who`; append one sentence per overdue peer.

## 3. Docs and proof

- [x] 3.1 Spec delta: scenarios under "Project-scoped activity".
- [x] 3.2 README: the empty-project sentence, the self-exclusion and the overdue mark.
- [x] 3.3 `npm test`, `npm run test:acceptance`, `npm run format:check`, `npm run check:public`, `openspec validate --all --strict` green on macOS.
