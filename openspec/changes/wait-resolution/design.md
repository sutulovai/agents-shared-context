# Design

## Goals

- Every wait ends by itself: grant, transfer, or a cancellation that leaves nothing behind.
- A session can hand back what it no longer needs.
- `coord_who` answers "who waits for what, since when" from Redis alone.

## Non-goals

- Language-model arbitration.
- Deciding whether a holder still intends to use a file. The plugin sees use, not intent.

## Anti-goals

- Two sessions taking the same path from each other in turn.
- A result shape a model can read two ways.

## Approaches considered

1. Release and recorded waits only. Smallest change; a wait still ends only when the holder leaves.
2. Release, recorded waits and transfer from an idle holder. Chosen: it is the smallest set in which a long wait resolves without a person.
3. Transfer by preempting any holder, including one with a tool call in flight. Rejected: it can take a path from under a running edit.

## Parts

### 1. Release

- New tool `coord_release` with an optional `paths` list. Without it, the call releases every kept path of the caller.
- New Lua operation `release`. It removes the named paths from `kept`, `keptOrder` and `paths` of the caller's row. A path held by a pending call is not released and is named in the result.
- A path the caller does not hold is ignored, not an error.
- The result is one sentence: how many paths were released, and that none are reserved for the caller now.
- `build:checkout` is an ordinary kept path here. A stable-build grant releases it through `coord_share` as before.

### 2. Recorded waits

- The session row gains `waiting`: `{ kind, paths, since }`, where `kind` is `paths`, `project` or `exclusive`. A session with no wait has no field.
- Every retry inside `blockOn` and inside the `coord_exclusive` loop writes the record before it asks Redis for the resource. A successful claim, probe or grant removes it. The cancellation path removes it too.
- The write goes through the same row write as the operation, so the preserved-expiry rule holds.
- `coord_who` adds one line per waiting peer: the kind, the paths or the blocker, and the age in seconds.
- A wait record older than the lease is gone with the row; nothing cleans it.

### 3. Transfer

- Runs inside `claim`, atomically with the conflict scan, when all of these hold:
  - the caller's `waiting` is of kind `paths`, lists the conflicting path, and is at least the threshold old;
  - the conflicting path is kept by one holder and is in none of its pending calls.
- Effect: the path leaves the holder's `kept`, `keptOrder` and `paths` and enters the caller's. The result states the reservation and names the former holder.
- The former holder's row records the path with the time of the transfer. For the cooldown that follows, the former holder cannot take that path from its new holder. After the cooldown it can, as any waiter can.
- The former holder learns on its next edit of that path: the ordinary conflict refusal, plus one sentence saying the path was transferred after a wait, and to use `coord_claim` with `wait: true` or work elsewhere.
- Threshold and cooldown are constants in `src/store.ts`, each with a test at the boundary.

### 4. Exclusivity deadline

- The `coord_exclusive` loop ends five minutes after the call started, like `blockOn`.
- On that deadline the pending request is withdrawn, so the project is writable again for the other sessions. The result is a cancellation that names the session whose in-flight work still drains the grant.
- A granted request is not affected: the grant is returned at once, as now.

## Choices made here, open to correction

- Threshold 120 seconds, cooldown 600 seconds. The wait bound is 300 seconds, so a waiter gets two minutes of ordinary waiting before a transfer can happen.
- Transfer applies to explicit `coord_claim` calls only. A native edit that hits a conflict is refused at once, as now; the model then claims with `wait: true`.
- `coord_release` without `paths` releases everything kept. The tool exists for a session that has finished a piece of work, and naming files one by one would make models skip it.

## Order of work

1. Release. 2. Recorded waits. 3. Exclusivity deadline. 4. Transfer, after a snapshot taken during a real hang confirms that held paths are what sessions wait on. If the snapshot points elsewhere, step 4 is dropped from this change.

## Left to the builder

- Argument layout for the new operation and for the `waiting` record inside the existing `ARGV` positions.
- Where the transfer note is appended to the conflict refusal so that the sentence stays one sentence.
- The acceptance and live scenarios for each part.

## Revision after the diagnosis

The owner's lingadingo sessions made 2,046 `coord_who` calls in 48 hours; four reviewer subagents account for 92.6% of them. Each loop began right after `session.move`, with no refusal in any tool result. The plugin had limited those sessions to `coord_who` alone after an `occupied` reply: the session's row survived the move under an older token, held no in-flight work, and the rule of the time refused adoption exactly then.

### 5. Own row adoption

- A join or parallel request under a newer token adopts the session's own row whenever the row holds no exclusivity policy. Recorded in-flight work no longer conditions it.
- The older instance's renewal and release are refused from then on, so it cannot keep the row alive.
- A host-driven operation is the proof that its instance is the live one. A timer-driven renewal never adopts.

### 6. Read access while uncoordinated

- A session that cannot take its own row keeps reading tools, `coord_who` and `coord_wait`. It is never left with one tool that cannot change anything.

### 7. Unchanged answer pause

- Two identical answers within thirty seconds of each other make the third result the short unchanged line, and withdraw `coord_who` from the session's tools for sixty seconds. The system text of each turn in the pause says so in one sentence.
- A call that still reaches the tool gets the short line, not the listing, so a loop that ignores the withdrawal costs about one sentence per turn.
- A changed answer, or answers more than thirty seconds apart, restarts the count. In the diagnosed loops 550 of 866 answers were the unchanged line and the session kept calling.

### 8. Ended peers are swept

- On a refusal caused by another session, and for every peer listed by `coord_who`, the plugin asks the host for that session's status. Idle with nothing pending: the row is removed before the model sees the refusal. Busy or no answer: nothing changes.
- A session whose row was removed rejoins on its next operation, as after a lease loss.

### Dropped

- Part 3, transfer. No snapshot or session record showed a wait on a kept path.
