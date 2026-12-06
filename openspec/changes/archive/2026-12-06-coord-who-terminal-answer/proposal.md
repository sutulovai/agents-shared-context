## Why

A live session polled the bare `coord_who` about 37 times in six episodes while no other session was recorded. Each empty answer ended with an imperative to call `coord_claim`, `coord_wait` or a command. The model answered that sentence by calling again. The repeated-answer counter lives in one membership and resets only when the answer changes, and an empty project never changes, so after three calls every later empty answer carried the guidance for the rest of the session. Nothing in an empty project can be claimed or waited for.

A second cost: from the third identical answer the tool repeated the full participant list, so an identical result looked like new information.

## What changes

- `coord_who` appends waiting guidance only when at least one other session is listed. An empty project always returns its one sentence.
- From the third identical answer with peers listed, the result is one short line saying the answer is unchanged, followed by the guidance sentence, instead of the full list.

## Impact

- `src/index.ts` (`coord_who` execute)
- `test/child.test.mjs`
- `openspec/specs/session-coordination/spec.md`: "Repeated report guidance" and "Project-scoped activity"
