# Spec Delta

## MODIFIED Requirements

### Requirement: Expiring ownership

Healthy sessions SHALL have no maximum duration. By default, claims SHALL expire ten minutes after the last successful renewal. While their owning operation is active, the plugin SHALL attempt renewal every minute, including during long model and tool calls. Renewal and release SHALL verify the current ownership token. An idle session with no outstanding operation SHALL stop renewing and release its claims. When a renewal fails while the session still counts as active, the plugin SHALL warn the session with a user-visible notice that the lease was lost and that it must recheck its resources before continuing. The host's session-lifecycle idle hook SHALL end the session's membership through the same path as the idle event. Every stored write of a session's row SHALL leave the row's per-field expiry in place: a write that knows the row's deadline SHALL preserve it, and any other write SHALL re-apply the lease TTL, so an operation that returns early — including a project-wait clear followed by a `waiting`, `read-only`, `lost` or `full` reply — never leaves a row without an expiry.

#### Scenario: Stale owner resumes

- **WHEN** an expired owner's delayed refresh or release arrives after a new owner acquires the file
- **THEN** the new owner's lease remains unchanged

#### Scenario: Build outlasts the lease interval

- **WHEN** a foreground build continues for an hour and renewals succeed
- **THEN** other participants see the build reservation for the entire operation

#### Scenario: Project-wait clear followed by an early return

- **WHEN** a session with a recorded project wait runs a `claim`, `stage`, `parallel` or `exclusive` operation that clears the wait and then returns early, such as `waiting` for a session not yet active
- **THEN** the session's row still carries a positive field TTL

#### Scenario: Lease lost mid-operation

- **WHEN** a member's heartbeat renewal fails while the session still counts as active
- **THEN** the session receives a user-visible warning that the lease was lost and to recheck its resources before continuing

#### Scenario: Host idle hook ends membership

- **WHEN** the host reports the session idle through its session-lifecycle hook
- **THEN** the session's membership is released exactly as when the idle event arrives

### Requirement: Local startup and degraded operation

In managed mode the plugin SHALL start its own loopback-only Redis container on demand. Concurrent starts SHALL converge on one instance. If coordination is unavailable, it SHALL warn the affected session and allow its edit. It SHALL NOT report a successful reservation or an empty list of active sessions merely because Redis failed to answer. A cached client whose command times out SHALL be treated as unusable even while it still reports ready: the plugin SHALL disconnect it and re-establish the connection on the next request. A failed connect SHALL back off briefly before the next attempt.

#### Scenario: Docker is stopped

- **WHEN** a session attempts a supported edit and managed Redis cannot start within the startup deadline
- **THEN** the session receives an actionable warning and the edit proceeds subject to existing OpenCode permissions

#### Scenario: Redis recovers

- **WHEN** a session attempts another edit after an outage
- **THEN** the plugin checks ownership again before treating the edit as coordinated

#### Scenario: Command timeout on a ready client

- **WHEN** a command on the cached connection rejects with a client-side command timeout while the connection still reports ready
- **THEN** the cached client is disconnected and the next request re-establishes the connection

## MODIFIED Requirements

### Requirement: Understandable refusals

A conflict or read-only refusal SHALL name the owning session by its title and by the last six characters of its session ID, and SHALL show the path relative to the caller's working tree with a marker when it belongs to another worktree. A `waiting` refusal SHALL name the active session that blocks admission. An `occupied` refusal SHALL state the lease time remaining on the session's row. A discovery call that cannot read the project SHALL report that failure instead of an empty list.

#### Scenario: Two sessions share a title

- **WHEN** two sessions have the same title and one holds a file the other requests
- **THEN** the refusal distinguishes the owner by the short ID

#### Scenario: Waiting refusal names the blocker

- **WHEN** a claim is refused because the calling session is not yet admitted while another session is active
- **THEN** the refusal names that session instead of an anonymous placeholder

#### Scenario: Occupied refusal shows the remaining lease

- **WHEN** a session's row is owned by another plugin instance and the reply carries the remaining field TTL
- **THEN** the refusal states the remaining lease time

### Requirement: Blocking explicit claims

An explicit `coord_claim` MAY carry `wait: true`. When a requested path is then held by another session, the tool result SHALL stay pending instead of returning a conflict: it SHALL retry the same atomic claim at a regular interval until an attempt succeeds. A `waiting` reply for a session that is not yet admitted SHALL also keep the call pending until admission. Without `wait`, or when no requested path is held, `coord_claim` SHALL behave exactly as before. A waiting claim SHALL be subject to the same bounds, policies and conflict rules as an immediate claim.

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

### Requirement: Duplicate veto identity

A duplicate exclusivity request SHALL be refused while the local request is being established or Redis still holds that exact request for the same owner. A stale local request SHALL NOT block a new request.

#### Scenario: Concurrent request during admission

- **WHEN** a second exclusivity request arrives while the first is still establishing its Redis record
- **THEN** the second request is refused without replacing the first

#### Scenario: Lease lost before a new request

- **WHEN** an earlier veto has left Redis and the owner requests exclusivity again
- **THEN** the new request is evaluated instead of being refused as a duplicate

#### Scenario: Re-request after a grant

- **WHEN** a session that already holds an exclusivity grant requests exclusivity again
- **THEN** the request is refused as a duplicate without disturbing the grant

### Requirement: Ambiguous stage settlement

The plugin SHALL remember a stage attempt before sending it. A completed or refused call with an ambiguous stage reply SHALL be settled by its call identity without removing another call's reservations. The after hook SHALL survive a failed session member lookup without throwing into the host.

#### Scenario: Stage reply is lost

- **WHEN** Redis applies a stage but its reply is lost and the tool finishes
- **THEN** a later successful operation settles that call and it no longer blocks exclusivity

#### Scenario: Protected shell launch is refused

- **WHEN** a protected shell stage has an ambiguous reply and the before hook rejects the launch
- **THEN** the plugin schedules abandonment without relying on an after callback

#### Scenario: After hook survives a failed member lookup

- **WHEN** a tool call finishes for a session whose member lookup rejects
- **THEN** the after hook resolves instead of throwing into the host, and a later successful operation still settles recorded work

## ADDED Requirements

### Requirement: Tolerant row decoding

A stored participant row MAY lack the `kept`, `keptOrder`, `pending` or `paths` collections or carry them with a non-table value. Every read SHALL normalize these four collections to tables, so no operation aborts on such a row and `coord_who` reports the peer with an empty path list; a legacy row's kept order SHALL be reconstructed so eviction can shrink it. Normalization also applies to the calling session's own row, covering crash adoption and later claims.

#### Scenario: Legacy peer row does not abort operations

- **WHEN** the coordination hash holds a row without `kept`, `pending` or `paths`, and another session runs `who`, then `parallel`, then `claim`
- **THEN** all three return their ordinary replies and `who` shows the legacy peer with an empty path list

#### Scenario: Legacy own row is adoptable

- **WHEN** a session's own row lacks `kept` and `paths` but records pending in-flight work, and the session re-attaches with a new token and then claims a file
- **THEN** adoption succeeds and the claim is recorded on the normalized row

### Requirement: Bounded per-session path tracking

A session's row SHALL record its kept claims in acquisition order and SHALL track at most 256 distinct paths, counting kept claims and in-flight pending calls. Pushing the row past that count SHALL evict the oldest kept claims until it fits, and the operation SHALL still succeed. A path held by in-flight pending work SHALL NOT be evicted. Staging a 33rd distinct pending call SHALL return `full`, and joining a project that already holds 128 session rows SHALL return `full`.

#### Scenario: Claiming beyond 256 paths evicts the oldest claims

- **WHEN** one active session claims 300 distinct files in successive operations
- **THEN** every claim succeeds, exactly 256 paths remain tracked, and the first 44 claimed files are no longer kept

#### Scenario: Cumulative cap boundary

- **WHEN** a session holds exactly 256 paths and claims one more
- **THEN** the claim succeeds and only the oldest kept path is evicted

#### Scenario: Pending-call cap

- **WHEN** a session stages 32 distinct calls and then stages a 33rd
- **THEN** the 33rd stage is refused with `full`

#### Scenario: Membership cap

- **WHEN** 128 session rows exist in the project and a 129th session arrives
- **THEN** the 129th session is refused with `full`

### Requirement: Input validation refusals

A request that fails the plugin's own input limits — a lease duration below one millisecond or a coordinated path larger than 4096 bytes — SHALL be refused with a validation message that names the offending input. It SHALL NOT surface as the unavailability notice or as a raw filesystem error.

#### Scenario: Oversized claim path

- **WHEN** `coord_claim` is called with a path larger than 4096 bytes
- **THEN** the tool is refused with a validation message naming the path limit, and the session can claim ordinary paths afterwards

### Requirement: Outside-checkout notice

An edit evaluation whose resources include a path that cannot be resolved inside the session's checkout SHALL still coordinate the resolvable paths and SHALL attach a once-per-call notice to that tool call's result stating that some paths are outside the checkout and not coordinated. The outside path SHALL NOT refuse the whole edit.

#### Scenario: Mixed edit carries the notice

- **WHEN** a tool-call edit touches one path inside the checkout and one outside it
- **THEN** the in-checkout path is claimed as usual and the completed tool result carries the outside-checkout notice
