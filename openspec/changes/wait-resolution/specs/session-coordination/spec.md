# Session coordination

## ADDED Requirements

### Requirement: Explicit release

An active session SHALL be able to release its kept paths with `coord_release`. Without a path list, the call SHALL release every kept path of the caller. A path held by one of the caller's in-flight calls SHALL NOT be released and SHALL be named. A path the caller does not hold SHALL be ignored. The result SHALL state the number of released paths in one sentence.

#### Scenario: Session finished with its files

- **WHEN** a session that keeps three paths calls `coord_release` with two of them
- **THEN** those two are free for other sessions, the third stays kept, and the result reports two released

#### Scenario: Release without a path list

- **WHEN** a session that keeps three paths calls `coord_release` with no paths
- **THEN** its row keeps no path and the result reports three released

#### Scenario: Path is in a tool call

- **WHEN** a session releases a path that one of its staged calls still holds
- **THEN** the path stays reserved, the result names it, and the result does not count it as released

#### Scenario: Another session releases a path

- **WHEN** session B calls `coord_release` for a path kept by session A
- **THEN** A keeps the path and the result reports zero released

### Requirement: Recorded waits

While a session's `coord_wait`, waiting `coord_claim` or `coord_exclusive` call is blocked, its row SHALL record the kind of wait, the wanted paths or blocker, and the time the wait started. The record SHALL be removed when the wait ends by grant, transfer or cancellation. `coord_who` SHALL show one line per waiting peer with the kind, the paths or the blocker, and the age in seconds. The record SHALL NOT change admission, claims or lease expiry.

#### Scenario: A peer sees who waits

- **WHEN** session B's `coord_claim` with `wait: true` is blocked on a path kept by session A and A calls `coord_who`
- **THEN** the report shows B waiting for that path with an age of at least zero seconds

#### Scenario: Wait ended by a grant

- **WHEN** a blocked waiting claim reserves its paths
- **THEN** the caller's row no longer records a wait

#### Scenario: Wait ended by cancellation

- **WHEN** a blocked wait returns its cancellation result
- **THEN** the caller's row no longer records a wait

#### Scenario: Exclusivity wait is recorded

- **WHEN** a session's `coord_exclusive` call is pending on another session's in-flight work
- **THEN** `coord_who` shows the requester waiting for exclusivity

### Requirement: Own row adoption

A session whose row carries an older ownership token SHALL adopt that row on its next join when the row holds no exclusivity policy, whatever in-flight work it records. While the row holds a policy, the session SHALL receive `occupied` with the remaining lease. Renewal and release by the older token SHALL then be refused.

#### Scenario: Session moved to another directory

- **WHEN** a session's row was written by an older plugin instance and holds no policy, and the session's live instance joins
- **THEN** the join is admitted, the older instance's next renewal is refused, and the session keeps its earlier kept paths

#### Scenario: Row holds a policy

- **WHEN** the row holds an exclusivity policy written by an older instance
- **THEN** the join is refused with `occupied` and the remaining lease

### Requirement: Read access while uncoordinated

When a session cannot take its own row or lost its lease, its tools SHALL be limited to reading and to `coord_who` and `coord_wait`, and the system text SHALL keep stating the reason. The session SHALL NOT be limited to `coord_who` alone.

#### Scenario: Older instance holds the row

- **WHEN** a session's context is prepared while its row belongs to an older instance that holds a policy
- **THEN** reading tools, `coord_who` and `coord_wait` stay available and edit tools are removed

### Requirement: Unchanged answer pause

When `coord_who` returns the same participants, claims and reports as the two calls before it, each less than thirty seconds apart, the result SHALL be one short unchanged line, and the tool SHALL be withdrawn from the session's tools for sixty seconds. During the pause the system text SHALL state the pause and name `coord_claim` with `wait: true` as the way to wait. A call that still reaches the tool SHALL return the short line, never the listing. A changed answer SHALL restart the count.

#### Scenario: Third quick unchanged call

- **WHEN** a session calls `coord_who` three times in a row within thirty seconds of each other and nothing changed
- **THEN** the third result is the unchanged line alone and the next context preparation offers no `coord_who`

#### Scenario: Pause ends

- **WHEN** sixty seconds have passed since the pause began
- **THEN** `coord_who` is offered again and answers with the listing

#### Scenario: Calls spaced out

- **WHEN** two identical answers are more than thirty seconds apart
- **THEN** the count starts again and the tool is not withdrawn

#### Scenario: State changed

- **WHEN** the project state changes between two calls
- **THEN** the next call answers with the listing and the count starts again

### Requirement: Ended peers are swept

When an operation is refused or delayed by another session, or `coord_who` lists it, the plugin SHALL ask the host whether that session has ended its work. If the host reports it idle with nothing pending, the plugin SHALL remove that session's row before the refusal reaches the model, and the result SHALL not count that session. If the host cannot answer, the refusal SHALL stand unchanged.

#### Scenario: Ended blocker holds a file

- **WHEN** a session claims a file kept by a peer that the host reports as ended
- **THEN** the claim reserves the file in the same call and the peer's row is removed

#### Scenario: Blocker is busy

- **WHEN** the host reports the blocking session as busy
- **THEN** the refusal stands and the session's row is kept

#### Scenario: Ended peer in discovery

- **WHEN** a session calls `coord_who` and a listed peer has ended
- **THEN** that peer is not listed, its row is removed, and the result names it as no longer counted

#### Scenario: Host cannot answer

- **WHEN** the host fails to return the status of the blocking session
- **THEN** nothing is removed and the refusal stands

### Requirement: Exclusivity deadline

A pending `coord_exclusive` call SHALL end five minutes after it started. On that deadline it SHALL withdraw its request, so the project is writable for other sessions again, and return a cancellation result naming the session whose in-flight work still blocks the grant. A granted request SHALL NOT be affected.

#### Scenario: Drain outlasts the deadline

- **WHEN** a pending exclusivity request reaches five minutes while a peer's in-flight work still blocks the grant
- **THEN** the call returns its cancellation result naming that peer and the requester's row holds no policy

#### Scenario: Grant before the deadline

- **WHEN** the pending request drains within five minutes
- **THEN** the call returns the grant and the result does not mention a deadline
