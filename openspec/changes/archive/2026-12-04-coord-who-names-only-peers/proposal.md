# Proposal

## Why

`coord_who` returns every stored row of the project, including the calling session's own row. On 2026-12-04 a session read its own entry, took it for another working agent, and stopped instead of continuing. Two more shapes of the same answer invite the same misreading: a project with no other session prints a bare `[]`, and a row left by a session that was killed without an idle event is listed exactly like a live one for up to ten minutes. The answer must be readable in one way by a model that does not reason about it.

## What Changes

- **`coord_who` lists other sessions only.** The caller's own row is removed from the list.
- **An empty project is stated in words.** With no other session, the result is `No other session is active in this project.` instead of `[]`.
- **A row whose owner stopped renewing is marked.** A peer whose lease has fallen below eighty percent of the lease duration has missed more than one renewal; its entry says so, and one sentence after the list names it and states when it stops counting.
- The Lua `who` operation is unchanged: the store tests read a session's own row through it.

## Capabilities

- `session-coordination`: new scenarios under "Project-scoped activity" and "Peer status".

## Impact

- `src/index.ts` (`coord_who`), `test/child.test.mjs`, `README.md`.
