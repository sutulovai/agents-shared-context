# Wait resolution

## Why

With four orchestrators and their subagents in one project, sessions report waits that never end. The plugin gives a wait no way to finish except by the holder leaving, and it records nothing that would let a peer or a person see who waits for whom.

## What changes

- A session can release the files it has finished with (`coord_release`).
- A blocked wait is recorded in Redis, so `coord_who` shows who waits for what and since when.
- A session takes back its own row from an older plugin instance, keeps read tools when it cannot, and `coord_who` is withdrawn from the tools for a minute after three quick unchanged answers.
- A peer that the host reports as ended is removed before it can block anyone.
- An exclusivity request ends after five minutes and withdraws its request, like the other waits.

## Capabilities

- `session-coordination`: new requirements for release, recorded waits, the exclusivity deadline, own row adoption, read access, the unchanged-answer pause and sweeping ended peers.

## Impact

- `src/store.ts`: new `release` operation, a `waiting` record on the session row, the transfer branch in `claim`.
- `src/index.ts`: the `coord_release` tool, wait bookkeeping in `blockOn`, a deadline in `coord_exclusive`.
- `README.md`, skill `asc-development` module notes, a live scenario.

## Evidence and its limits

- `coord_exclusive` polls every 300 ms with no deadline (`src/index.ts`, the `while` loop in the tool). A pending request makes the project read-only for every other session, so one stuck request stalls all writers.
- No operation or tool removes a kept path. Kept paths leave a row only when the session goes idle, its lease expires, or the 256-path cap evicts them.
- A file wait is kept in process memory only; Redis holds no edge between a waiter and a holder.
- A Redis snapshot taken while writing this change showed five active sessions in a busy project, none holding a path or a policy. That snapshot did not catch a hang, so the transfer step is built on the code reading above, not on an observed deadlock.

## Out of scope

- Any call to a language model from the plugin.
- Preempting a path that a tool call is using (a pending path).
- Changing the five-minute bound of `coord_wait` and `coord_claim`.

## Diagnosis that reshaped it

Session records of the owner's lingadingo project, last 48 hours: 2,046 `coord_who` calls, four reviewer subagent sessions above 20 calls holding 1,895 of them. Every loop started right after `session.move`; the sessions were limited to `coord_who` alone by an `occupied` reply for their own row. No refusal on a kept path appeared. The waited-path transfer was dropped for that reason.
