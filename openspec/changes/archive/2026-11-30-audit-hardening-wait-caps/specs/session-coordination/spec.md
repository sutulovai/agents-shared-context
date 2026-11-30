# session-coordination delta

## MODIFIED Requirements

### Requirement: Waiting for held resources

`coord_wait` SHALL block until admission and, for a session that is already working in parallel, until no other session holds the requested paths, ending no later than five minutes after the call started with its cancellation result. It SHALL take no path itself. Cancelling it SHALL NOT end the membership of a session that was already working. A session that wants the held paths should use `coord_claim` with `wait: true`.

#### Scenario: Parallel session waits for a held file

- **WHEN** a parallel session calls `coord_wait` for a path held by another session
- **THEN** the call stays pending without taking the path, and returns once the path is released

#### Scenario: File availability is not a reservation

- **WHEN** a file wait completes
- **THEN** the result says the files are not reserved and advises re-reading and claiming them before editing

#### Scenario: Wait ends at the deadline

- **WHEN** a blocked `coord_wait` reaches the five-minute bound without completing
- **THEN** the call returns its cancellation result naming the last blocking status, and the session may call it again

### Requirement: Blocking explicit claims

An explicit `coord_claim` MAY carry `wait: true`. When a requested path is held by another session, or the session is not yet admitted, the tool result SHALL stay pending instead of returning a conflict: it SHALL retry the same atomic claim until it succeeds, admission completes, or five minutes pass, after which it returns its cancellation result. Without `wait`, `coord_claim` SHALL behave exactly as before. A waiting claim keeps an immediate claim's bounds and conflict rules.

#### Scenario: Parallel session blocks on a held file

- **WHEN** a parallel session calls `coord_claim` with `wait: true` for a path held by another session
- **THEN** the call stays pending, takes nothing, and progress names the holding session

#### Scenario: Winner is decided atomically

- **WHEN** two waiting sessions race for the same path after its holder releases it
- **THEN** exactly one attempt reserves it in a single Redis operation and the other keeps waiting without an error reaching the model

#### Scenario: Holder releases

- **WHEN** the holder releases or its lease expires while a `wait: true` claim is pending
- **THEN** a later retry reserves the paths, progress named the holder while it waited, and the result states the reservation as the caller's claim to release

#### Scenario: Cancellation reserves nothing

- **WHEN** the caller cancels a pending `wait: true` claim
- **THEN** the result reports the cancellation, names the last holder, and no path is reserved

#### Scenario: Immediate mode unchanged

- **WHEN** a session calls `coord_claim` without `wait` for a held path
- **THEN** the result is the same conflict denial as before

#### Scenario: Waiting claim respects policy

- **WHEN** a `wait: true` claim is pending and an incumbent veto makes the project read-only
- **THEN** the wait reports the veto in its progress instead of reserving

#### Scenario: Unadmitted session blocks on a waiting reply

- **WHEN** a session that has not been admitted calls `coord_claim` with `wait: true` while another session is active
- **THEN** the call stays pending until admission and then reserves the requested paths

#### Scenario: Claim ends at the deadline

- **WHEN** a pending `wait: true` claim reaches the five-minute bound without reserving
- **THEN** the result reports cancellation with the last blocking status and no path is reserved

### Requirement: Bounded per-session path tracking

A session's row SHALL record its kept claims in acquisition order and SHALL track at most 256 distinct paths, counting kept claims and in-flight pending calls. Pushing kept claims past the count SHALL evict the oldest kept claims until it fits, and the operation SHALL still succeed. A path held by in-flight pending work SHALL NOT be evicted; pending paths beyond the cap SHALL be refused with `full`, as SHALL a 33rd distinct pending call or joining a project holding 128 session rows.

#### Scenario: Claiming beyond 256 paths evicts the oldest claims

- **WHEN** one active session claims 300 distinct files in successive operations
- **THEN** every claim succeeds, exactly 256 paths remain tracked, and the first 44 claimed files are no longer kept

#### Scenario: Cumulative cap boundary

- **WHEN** a session holds exactly 256 paths and claims one more
- **THEN** the claim succeeds and only the oldest kept path is evicted

#### Scenario: Pending-call cap

- **WHEN** a session stages 32 distinct calls and then stages a 33rd
- **THEN** the 33rd stage is refused with `full`

#### Scenario: Pending paths beyond the cap are refused

- **WHEN** a session's recorded pending calls already cover 256 distinct paths and it stages one more distinct path
- **THEN** the stage is refused with `full` and every earlier pending path stays recorded

#### Scenario: Pending path survives eviction pressure

- **WHEN** a session holds one pending path and then claims 300 distinct files in successive operations
- **THEN** the claims succeed by evicting kept claims and the pending path stays recorded

#### Scenario: Membership cap

- **WHEN** 128 session rows exist in the project and a 129th session arrives
- **THEN** the 129th session is refused with `full`

### Requirement: Input validation refusals

A request that fails the plugin's own input limits — a lease duration below one millisecond or a coordinated path larger than 4096 bytes — SHALL be refused with a message naming the offending input, never the unavailability notice or a raw filesystem error. An edit evaluation whose resources fail path validation, for example on a control character, SHALL deny the edit with that message instead of letting it proceed uncoordinated.

#### Scenario: Oversized claim path

- **WHEN** `coord_claim` is called with a path larger than 4096 bytes
- **THEN** the tool is refused with a validation message naming the path limit, and the session can claim ordinary paths afterwards

#### Scenario: Invalid edit path denies the edit

- **WHEN** a tool-call edit evaluation receives a path containing a control character
- **THEN** the edit is denied with the validation message and no reservation records the invalid path

### Requirement: Project-scoped activity

The plugin SHALL report active participating sessions, their short task labels, and their claimed files within the calling session's project, listing at most the first eight recorded paths per session plus the total count. Activity records SHALL expire. The plugin SHALL NOT store prompts, file contents, credentials, or owner tokens in user-visible reports.

#### Scenario: Same directory name in different projects

- **WHEN** two unrelated repositories have the same directory name
- **THEN** their sessions and claims remain separate

#### Scenario: Long path list is capped

- **WHEN** a session's row records ten distinct paths and another session calls `coord_who`
- **THEN** the report lists the first eight paths for that session and carries the total count of ten
