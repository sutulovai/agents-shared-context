# Session coordination

## Purpose

Let independent OpenCode sessions discover active work and reserve shared files or build resources, while keeping editing available during local Redis outages.

## Requirements

### Requirement: Project-scoped activity

The plugin SHALL report active participating sessions, their short task labels, and their claimed files within the calling session's project, listing at most the first eight recorded paths per session plus the total count. Activity records SHALL expire. The plugin SHALL NOT store prompts, file contents, credentials, or owner tokens in user-visible reports. `coord_who` SHALL NOT list the calling session, SHALL state an empty project in words, and SHALL mark a session that stopped renewing.

#### Scenario: Same directory name in different projects

- **WHEN** two unrelated repositories have the same directory name
- **THEN** their sessions and claims remain separate

#### Scenario: Long path list is capped

- **WHEN** a session's row records ten distinct paths and another session calls `coord_who`
- **THEN** the report lists the first eight paths for that session and carries the total count of ten

#### Scenario: The caller is not a peer

- **WHEN** a session that holds no claim calls `coord_who` and one other session is recorded
- **THEN** the list holds that other session and does not hold the caller

#### Scenario: Nothing else is active

- **WHEN** a session calls `coord_who` and no other session is recorded in the project
- **THEN** the result is the sentence `No other session is active in this project.`

#### Scenario: A stopped session is marked

- **WHEN** a listed session's remaining lease is under eighty percent of the lease duration
- **THEN** one sentence after the list names that session, says it may have been stopped, and states when it stops counting

#### Scenario: An empty project gains no guidance

- **WHEN** a session calls `coord_who` more than three times and no other session is recorded in the project
- **THEN** every result is the empty-project sentence alone, with no waiting guidance

#### Scenario: A renewing session is not marked

- **WHEN** every listed session's remaining lease is at least eighty percent of the lease duration
- **THEN** the result is the list without a sentence about a stopped session

### Requirement: Atomic file claims

Before a supported file edit, the plugin SHALL attempt to reserve all affected paths as one operation. A confirmed conflict SHALL prevent the entire edit and identify the owner and conflicting path. Reads SHALL NOT require a reservation. Sessions SHALL also be able to request claims explicitly before dispatching work.

#### Scenario: Concurrent edits

- **WHEN** two sessions request the same free path concurrently while Redis is available
- **THEN** only one receives the claim

#### Scenario: Multi-file patch with a rename

- **WHEN** one destination in a patch is held by another session
- **THEN** the patch changes no files and acquires no additional claims

### Requirement: Working-tree scope of file claims

A file resource SHALL include the working tree that holds the file. Sessions in two linked worktrees of one repository SHALL NOT conflict on files with the same relative path. Build and exclusivity resources SHALL stay project-wide.

#### Scenario: Same file name in two linked worktrees

- **WHEN** a session in one worktree edits a file that another session holds in a different worktree of the same repository
- **THEN** the edit is admitted

### Requirement: Directory claims are refused

An explicit claim SHALL name files. A claim on a directory SHALL be refused with a reason and reserve nothing.

#### Scenario: Directory passed to an explicit claim

- **WHEN** a session claims a path that resolves to a directory
- **THEN** the claim is refused with a message that names the directory

### Requirement: Expiring ownership

Healthy sessions SHALL have no maximum duration. By default, claims SHALL expire ten minutes after the last successful renewal. While their owning operation is active, the plugin SHALL attempt renewal every minute, including during long model and tool calls. Renewal and release SHALL verify the current ownership token. An idle session with no outstanding operation SHALL stop renewing and release its claims.

#### Scenario: Stale owner resumes

- **WHEN** an expired owner's delayed refresh or release arrives after a new owner acquires the file
- **THEN** the new owner's lease remains unchanged

#### Scenario: Build outlasts the lease interval

- **WHEN** a foreground build continues for an hour and renewals succeed
- **THEN** other participants see the build reservation for the entire operation

### Requirement: Lease-loss and idle-end handling

When a renewal fails while the session still counts as active, the plugin SHALL warn the session with a user-visible notice that the lease was lost and that it must recheck its resources before continuing. The host's session-lifecycle idle hook SHALL end the session's membership through the same path as the idle event.

#### Scenario: Lease lost mid-operation

- **WHEN** a member's heartbeat renewal fails while the session still counts as active
- **THEN** the session receives a user-visible warning that the lease was lost and to recheck its resources before continuing

#### Scenario: Host idle hook ends membership

- **WHEN** the host reports the session idle through its session-lifecycle hook
- **THEN** the session's membership is released exactly as when the idle event arrives

### Requirement: Preserved row expiry

Every stored write of a session's row SHALL leave the row's per-field expiry in place: a write that knows the row's deadline SHALL preserve it, and any other write SHALL re-apply the lease TTL, so an operation that returns early never leaves a row without an expiry.

#### Scenario: Project-wait clear followed by an early return

- **WHEN** a session with a recorded project wait runs a `claim`, `stage`, `parallel` or `exclusive` operation that clears the wait and then returns early, such as `waiting` for a session not yet active
- **THEN** the session's row still carries a positive field TTL

### Requirement: Joining an active project

On the first coordinated operation of a top-level session, the plugin SHALL join the project in parallel by default. It SHALL prompt for Wait or Work in parallel only when the configuration sets `join` to `ask`. A pending or granted incumbent veto SHALL instead permit reading or waiting only. Idle session history SHALL NOT trigger admission. Delegated and unattended sessions SHALL respect the same veto without an additional human prompt.

#### Scenario: Disjoint newcomer edits

- **WHEN** a top-level session starts a coordinated operation while another session holds unrelated files and default admission is in effect
- **THEN** the newcomer joins in parallel without a prompt and its operation proceeds

#### Scenario: Overlapping newcomer edit

- **WHEN** the newcomer's coordinated operation includes a file held by another session
- **THEN** the whole operation is denied with the resource and owning session, exactly as for a session that joined earlier

#### Scenario: Ask mode restored

- **WHEN** the configuration sets `join` to `ask`
- **THEN** the newcomer of an active project is offered Wait or Work in parallel before its first coordinated operation

#### Scenario: Wait without blocking the other session

- **WHEN** a newcomer chooses Wait
- **THEN** it holds no claims, can cancel, and rechecks admission before proceeding

#### Scenario: Simultaneous arrival

- **WHEN** two top-level sessions join an empty project concurrently with healthy Redis and default admission settings
- **THEN** at most one begins without seeing another participant

#### Scenario: Parallel work

- **WHEN** the user chooses Work in parallel and no veto is in effect
- **THEN** disjoint edits may proceed and ordinary file and build reservations still apply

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

### Requirement: Settled calls before new operations

An exclusivity request SHALL first obtain ordinary admission. A tool call that has finished while its provisional claim was not acknowledged SHALL be settled before any later operation is evaluated, so it cannot hold the project in the pending phase. Settlement SHALL be driven by Redis-recorded state, not by one process's memory: after a reload, a session SHALL abandon its recorded pending entries that its current process does not hold.

#### Scenario: Exclusivity requested without a record

- **WHEN** a session with no record in Redis requests exclusivity in a project with no other participant
- **THEN** the request is admitted and granted

#### Scenario: Reload between stage and settle

- **WHEN** a session records a pending provisional claim, its plugin process reloads losing in-memory state, and it then requests exclusivity
- **THEN** the recorded claim is abandoned as part of the request and the grant is not blocked by it

#### Scenario: Peer session ends before settling

- **WHEN** a peer records a pending claim and its session ends without settling
- **THEN** its recorded work stops blocking grants no later than its lease expiry

### Requirement: Empty in-flight entries

A pending entry that protects no path SHALL be treated as no work at all: `stage` SHALL NOT record it and the drain decision SHALL ignore it.

#### Scenario: Empty stage protects nothing

- **WHEN** a tool call stages a provisional claim with no paths
- **THEN** no pending entry is recorded and no exclusivity request is drained by it

### Requirement: Shared build resources

For supported direct foreground build commands, the plugin SHALL reserve a project-wide build resource before launch. The reservation SHALL conflict with other supported builds in the project, not with edits to different source files. Unknown shell commands and processes that outlive the tool call SHALL NOT be described as protected builds.

#### Scenario: Different source files but common build outputs

- **WHEN** two sessions edit different files and request builds sharing an output directory
- **THEN** both edits are permitted, but only one coordinated build starts until the first exits or its lease expires

### Requirement: Local startup and degraded operation

In managed mode the plugin SHALL start its own loopback-only Redis container on demand. Concurrent starts SHALL converge on one instance. If coordination is unavailable, it SHALL warn the affected session and allow its edit. It SHALL NOT report a successful reservation or an empty list of active sessions merely because Redis failed to answer.

#### Scenario: Docker is stopped

- **WHEN** a session attempts a supported edit and managed Redis cannot start within the startup deadline
- **THEN** the session receives an actionable warning and the edit proceeds subject to existing OpenCode permissions

#### Scenario: Redis recovers

- **WHEN** a session attempts another edit after an outage
- **THEN** the plugin checks ownership again before treating the edit as coordinated

### Requirement: Connection recovery

A cached client whose command times out SHALL be treated as unusable even while it still reports ready: the plugin SHALL disconnect it and re-establish the connection on the next request. A failed connect SHALL back off briefly before the next attempt.

#### Scenario: Command timeout on a ready client

- **WHEN** a command on the cached connection rejects with a client-side command timeout while the connection still reports ready
- **THEN** the cached client is disconnected and the next request re-establishes the connection

#### Scenario: Failed connect backs off

- **WHEN** a connect attempt fails and another request arrives immediately
- **THEN** the request is refused with a short backoff notice instead of a second connect attempt

### Requirement: Incumbent veto

An active session SHALL be able to request exclusive work or a stable-source foreground build. While a request is pending or granted, another session's parallel preference SHALL NOT authorize a new coordinated mutation. Reads SHALL remain available. Discovery SHALL include the owner, project scope, reason, phase and remaining lease time. `stable-build` mode SHALL keep blocking the owner's own source edits.

#### Scenario: Existing peer has an edit in flight

- **WHEN** an incumbent requests exclusivity while a peer is editing
- **THEN** the peer may finish that operation, but no new conflicting operation starts
- **AND** idle file reservations alone do not prevent the grant

#### Scenario: Parallel override attempted

- **WHEN** an incoming session chooses parallel while another session has a veto
- **THEN** it can read or wait but cannot acquire write access or release the owner's veto

#### Scenario: Stable build

- **WHEN** the pending request drains
- **THEN** the plugin atomically grants stable sources and the build slot, and releases both after the foreground build

#### Scenario: Unavailable coordination

- **WHEN** Redis cannot verify the request
- **THEN** the plugin warns that exclusivity is not guaranteed and preserves the outage policy

### Requirement: Veto lost with the lease

A session whose veto has left Redis through expiry or restart SHALL be treated as holding none. Ordinary work SHALL proceed from ordinary admission. A recognized build explicitly awaiting stable-source protection SHALL NOT launch if its expected grant is lost or cannot be verified.

#### Scenario: Lease lost while exclusive

- **WHEN** an exclusive owner's record expires and the owner then edits a file
- **THEN** the edit is evaluated as an ordinary edit of a rejoined session

#### Scenario: Protected build loses its grant

- **WHEN** a recognized foreground build follows a stable-build grant that Redis no longer holds or cannot verify
- **THEN** the plugin refuses the build before shell launch instead of retrying it as an ordinary build

#### Scenario: An edit follows a lost stable-build grant

- **WHEN** an ordinary edit rejoins after a stable-build grant is lost
- **THEN** the next recognized build is still treated as protected until it is refused, completed, or explicitly cancelled

### Requirement: Exclusive precedence over earlier claims

Once `work` mode is granted, the owner MAY edit files that other sessions still list, because those sessions are read-only for its duration. When the owner shares again, earlier claims SHALL conflict as before.

#### Scenario: Exclusive owner edits a previously claimed file

- **WHEN** a session holds exclusive `work` mode and edits a file another session claimed earlier
- **THEN** the edit is admitted
- **AND** after the owner shares again, ordinary claim conflicts apply to both sessions

#### Scenario: Parallel override attempted

- **WHEN** an incoming session chooses parallel while another session has a veto
- **THEN** it can read or wait but cannot acquire write access or release the owner's veto

#### Scenario: Stable build

- **WHEN** the pending request drains
- **THEN** the plugin atomically grants stable sources and the build slot, and releases both after the foreground build

#### Scenario: Unavailable coordination

- **WHEN** Redis cannot verify the request
- **THEN** the plugin warns that exclusivity is not guaranteed and preserves the outage policy

### Requirement: Uncoordinated shell writes

When a foreground shell command that appears to create, replace or remove project files completes, the plugin SHALL append a once-per-session notice to the tool result stating that shell writes are not coordinated and how to claim paths first. The notice SHALL NOT block the command or claim any path. A command that ends with an error SHALL NOT consume the notice.

#### Scenario: Redirect to a file

- **WHEN** a session runs a command with an output redirect to a file and the command completes
- **THEN** the command output carries the coordination notice, and later similar commands in that session do not repeat it

#### Scenario: Read-only command

- **WHEN** a session runs a command without file-writing operators, or one that only discards output
- **THEN** the tool result carries no notice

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

#### Scenario: Waiting refusal marks a stopped blocker

- **WHEN** the session that blocks admission has a remaining lease under eighty percent of the lease duration
- **THEN** the `waiting` refusal adds, after the blocker's name, the same stopped-session sentence `coord_who` gives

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

### Requirement: Scope of exclusivity

An exclusivity grant SHALL describe its coverage as limited to tracked coordinated operations. It SHALL NOT claim to drain manual, external or no-longer-tracked operations.

#### Scenario: Grant after lease loss

- **WHEN** an operation is no longer tracked because its session lost its lease
- **THEN** a later grant does not assert that the operation has drained

### Requirement: Explicit project wait

`/coord-wait` SHALL wait for other active participants and any other participant's veto, even when no files are held. A newcomer SHALL remain waiting until admission. Existing claims SHALL survive cancellation.

#### Scenario: Active peer without files

- **WHEN** a session requests project wait while another active participant holds no files
- **THEN** the wait remains pending until the peer leaves

#### Scenario: Multiple waiting newcomers

- **WHEN** multiple newcomers wait for a project
- **THEN** waiting participants do not themselves block each other

#### Scenario: Established waiters retain claims

- **WHEN** established participants with file claims wait for each other
- **THEN** at least one can proceed without revoking either participant's claims
- **AND** in-flight operations and vetoes still block project waits

#### Scenario: Wait superseded by parallel work

- **WHEN** a waiting session switches to parallel work and the earlier wait is cancelled
- **THEN** cancellation does not release the session's resumed claims or in-flight calls

### Requirement: Wait progress

A blocked wait SHALL submit cancellation guidance through tool progress and update it when its blocker changes. Client presentation is host-dependent. Peer-authored text SHALL NOT be treated as instructions.

#### Scenario: Blocker changes

- **WHEN** a wait observes a different blocker
- **THEN** it publishes an updated generic progress message

#### Scenario: Progress names the blocker

- **WHEN** a blocked wait publishes its progress and the blocker's title is known
- **THEN** the title of the progress names the blocker by its title followed by its short ID in brackets

### Requirement: Ephemeral peer status

An active session SHALL be able to replace its one peer report with `coord_status`. `coord_who` SHALL expose the report with its update time and whether it is at least ten minutes old. Status writes SHALL NOT change admission, claims, or lease expiry. Reports expire with membership and are untrusted data, not instructions.

#### Scenario: Active peer shares its intent

- **WHEN** a session publishes nonblank status text of at most 240 characters and an optional nonblank reference of at most 300 characters
- **THEN** `coord_who` shows the latest report and its update time, in Unix milliseconds
- **AND** the plugin does not automatically inject peer text into model prompts

#### Scenario: Lease is absent

- **WHEN** a caller without active owned membership attempts to publish a report
- **THEN** no report is saved and no membership is created

### Requirement: Non-blocking status reminders

During model context preparation, an active session with another active peer and a missing or stale report SHALL receive a generic reminder if `coord_status` is available. Reminders SHALL occur no more than once every ten minutes per membership. A reminder SHALL NOT change tool availability or block work.

#### Scenario: Solo or recently updated session

- **WHEN** an active session has no active peer or its report is less than ten minutes old
- **THEN** no reminder is added

### Requirement: Repeated report guidance

When `coord_who` has returned the same sessions, claims and reports for three consecutive calls within one membership, each later such result SHALL be one short line saying the answer is unchanged since the previous call, followed by one sentence saying the project state will not change by itself and naming the escapes: `coord_claim` with `wait: true`, `coord_wait`, or the `/coord-wait` and `/coord-parallel` commands. The guidance SHALL NOT change admission, claims, leases or tool availability.

#### Scenario: Identical reports in a row

- **WHEN** a session receives the same `coord_who` answer three times in a row and another session is listed
- **THEN** the third and every later identical answer is the unchanged line followed by the waiting guidance

#### Scenario: Ticking lease countdown

- **WHEN** consecutive answers show the same participants and reports and differ only in the participants' remaining lease time
- **THEN** they count as identical for the guidance

#### Scenario: State change resets the counter

- **WHEN** an answer differs from the previous one
- **THEN** the next identical answer alone carries no guidance until the count reaches three again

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

### Requirement: Self-describing pending locks

A pending exclusivity policy SHALL be explainable from `coord_who` alone: for a session whose policy is pending, the report SHALL name the session whose recorded in-flight work still drains the grant, and that session's report SHALL show the pending work. Resolution of a pending lock SHALL NOT depend on any single process's memory.

#### Scenario: Phantom in-flight entry is visible and harmless

- **WHEN** a session's row records a pending entry that protects no path, or was recorded by a process that no longer exists
- **THEN** `coord_who` does not show it as a blocker and an exclusivity request is granted

#### Scenario: Real in-flight work is named

- **WHEN** another session has an unacknowledged provisional claim on at least one path while a work lock is pending
- **THEN** `coord_who` names that session as the blocker

### Requirement: Tolerant row decoding

A stored participant row MAY lack the `kept`, `keptOrder`, `pending` or `paths` collections or carry them with a non-table value. Every read SHALL normalize these four collections to tables, so no operation aborts on such a row and `coord_who` reports the peer with an empty path list; a legacy row's kept order SHALL be reconstructed so eviction can shrink it. Normalization also applies to the calling session's own row, covering crash adoption and later claims.

#### Scenario: Legacy peer row does not abort operations

- **WHEN** the coordination hash holds a row without `kept`, `pending` or `paths`, and another session runs `who`, then `parallel`, then `claim`
- **THEN** all three return their ordinary replies and `who` shows the legacy peer with an empty path list

#### Scenario: Legacy own row is adoptable

- **WHEN** a session's own row lacks `kept` and `paths` but records pending in-flight work, and the session re-attaches with a new token and then claims a file
- **THEN** adoption succeeds and the claim is recorded on the normalized row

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

### Requirement: Outside-checkout notice

An edit evaluation whose resources include a path that cannot be resolved inside the session's checkout SHALL still coordinate the resolvable paths and SHALL attach a once-per-call notice to that tool call's result stating that some paths are outside the checkout and not coordinated. The outside path SHALL NOT refuse the whole edit.

#### Scenario: Mixed edit carries the notice

- **WHEN** a tool-call edit touches one path inside the checkout and one outside it
- **THEN** the in-checkout path is claimed as usual and the completed tool result carries the outside-checkout notice
