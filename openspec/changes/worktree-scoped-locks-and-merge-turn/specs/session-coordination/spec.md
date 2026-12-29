# Session coordination

## ADDED Requirements

### Requirement: Project merge turn

`coord_merge_turn` SHALL give one session at a time its project's integration turn: `{ reason }` of 1–160 characters takes it, `{ release: true }` returns it, and `wait: true` blocks like a waiting claim. The turn is stored on the holder's row, renewed with its lease, and lost with it through release, the holder leaving, the idle sweep or expiry — after which any session MAY take it. It SHALL block no edit, claim, build or admission, only other merge-turn requests.

#### Scenario: Turn is taken alone

- **WHEN** a session calls `coord_merge_turn` with a reason in a project whose turn is free
- **THEN** it holds the turn and no other session can take it until it is released or lost

#### Scenario: Held turn is refused with the escape

- **WHEN** a second session requests the held turn without `wait`
- **THEN** the refusal names the holder by title, short ID, age and reason, and names `wait: true` as the escape

#### Scenario: Waiting for the turn

- **WHEN** a session requests the held turn with `wait: true`
- **THEN** the call stays pending at most five minutes, names the holder in its progress, records a `merge` wait while waiting, and returns one decided outcome

#### Scenario: Wait record is cleared at the end

- **WHEN** a waiting turn request is granted, cancelled or reaches its bound
- **THEN** the caller's row records no wait

#### Scenario: The turn blocks only turn requests

- **WHEN** a session holds the turn and a peer edits, claims paths, launches a build or joins the project
- **THEN** nothing is refused or delayed because of the turn

#### Scenario: The turn is lost with the lease

- **WHEN** the holder's lease expires or the host-idle sweep removes its row
- **THEN** any session may take the turn, as with a veto lost with the lease

#### Scenario: Request is admitted first

- **WHEN** a session that is not yet admitted requests the turn
- **THEN** the request first obtains ordinary admission, like an exclusivity request

#### Scenario: Sharing does not free the turn

- **WHEN** the holder calls `coord_share`
- **THEN** its exclusivity is released and it still holds the turn

#### Scenario: Holder can always give the turn back

- **WHEN** a holder is read-only in its working tree because a peer of that tree holds exclusivity
- **THEN** `coord_merge_turn` with `{ release: true }` stays available to it and releases the turn

#### Scenario: Discovery names the holder

- **WHEN** the turn is held and a session calls `coord_who`
- **THEN** the report names the holder with its reason and age, addresses the holder itself with `This session has held ...`, and lists a requester as waiting for the project merge turn

### Requirement: Lost merge turn is reported

A session that believed it held the merge turn and lost its row — lease expiry, the host-idle sweep, a peer's sweep, or relocation to another project — SHALL be told at its next model request that it no longer holds the turn and that it must call `coord_merge_turn` again before integrating.

#### Scenario: Lease lost mid-turn

- **WHEN** a holder's lease expires and its next model request is prepared
- **THEN** the system text says the turn is no longer held and names `coord_merge_turn` as the way to take it again

#### Scenario: Idle sweep removed the holder

- **WHEN** the host-idle sweep removes the holder's row and the session resumes
- **THEN** its next model request carries the same notice

#### Scenario: Row removed by a peer's sweep

- **WHEN** another session's merge-turn request sweeps the holder's idle row and the holder's next model request is prepared
- **THEN** the system text says the turn is no longer held and names `coord_merge_turn`

#### Scenario: Holder moved to another project

- **WHEN** a holder's session directory moves to another project and its next model request is prepared
- **THEN** it is told that it no longer holds the turn

### Requirement: Working tree follows the session directory

The plugin SHALL derive a session's project and working tree from its session directory at each coordinated operation. When the directory changes between operations, the next operation SHALL use the new directory's project and working tree. Within one project, a move to another tree SHALL drop kept paths, in-flight entries, exclusivity and waits of the old tree and SHALL keep the peer report and a held merge turn. A move to another project SHALL leave the old project.

#### Scenario: Move into a worktree of the same project

- **WHEN** a session joined in one working tree calls its next coordinated operation from a linked worktree of the same repository
- **THEN** the operation works in the new tree, the old tree's kept paths, in-flight entries, exclusivity and waits are dropped, and the peer report and a held merge turn are kept

#### Scenario: Move to another project

- **WHEN** a session's directory changes to a directory of another project
- **THEN** its next operation joins that project and the old project no longer counts the session

## MODIFIED Requirements

### Requirement: Working-tree scope of file claims

A file resource SHALL include the working tree that holds the file. Sessions in two linked worktrees of one repository SHALL NOT conflict on files with the same relative path. The exclusivity gate and the build slot SHALL stay within the holder's working tree: only sessions of that tree see its read-only gate, its veto, its in-flight drain and its slot. `coord_who` SHALL still list every session of the project and SHALL show a policy only for a row of the caller's working tree.

#### Scenario: Same file name in two linked worktrees

- **WHEN** a session in one worktree edits a file that another session holds in a different worktree of the same repository
- **THEN** the edit is admitted

#### Scenario: Exclusivity stops at the working tree

- **WHEN** a session holds an exclusivity grant and a session in another linked worktree starts a coordinated edit
- **THEN** the edit is not gated by that grant

#### Scenario: Policy is shown to the same tree alone

- **WHEN** two sessions of one project sit in different linked worktrees and one holds a policy
- **THEN** `coord_who` shows the policy only to a caller in the holder's working tree, and lists both sessions in either call

#### Scenario: Wording names the working tree

- **WHEN** an exclusivity result or the read-only system text describes its coverage
- **THEN** it names the working tree and not the project, and a build conflict names the build slot

### Requirement: Joining an active project

On the first coordinated operation of a top-level session, the plugin SHALL join the project in parallel by default. It SHALL prompt for Wait or Work in parallel only when `join` is `ask` and a session of the newcomer's working tree is active. A pending or granted incumbent veto of that tree SHALL instead permit reading or waiting only. Idle session history SHALL NOT trigger admission. Delegated and unattended sessions SHALL respect the same veto without an additional human prompt.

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

#### Scenario: Active peer in another worktree does not prompt

- **WHEN** `join` is `ask` and the only active session works in another linked worktree
- **THEN** the newcomer joins in parallel without the prompt

### Requirement: Waiting for held resources

`coord_wait` SHALL block until admission and, for a parallel session, until no other session of its working tree holds the requested paths — any recorded path of the tree when the call names none — ending no later than five minutes after the call started with its cancellation result. It SHALL take no path itself. Cancelling it SHALL NOT end the membership of a session that was already working. A session that wants the held paths should use `coord_claim` with `wait: true`.

#### Scenario: Parallel session waits for a held file

- **WHEN** a parallel session calls `coord_wait` for a path held by another session
- **THEN** the call stays pending without taking the path, and returns once the path is released

#### Scenario: File availability is not a reservation

- **WHEN** a file wait completes
- **THEN** the result says the files are not reserved and advises re-reading and claiming them before editing

#### Scenario: Wait ends at the deadline

- **WHEN** a blocked `coord_wait` reaches the five-minute bound without completing
- **THEN** the call returns its cancellation result naming the last blocking status, and the session may call it again

#### Scenario: A wait without paths stays in its tree

- **WHEN** a parallel session calls `coord_wait` without paths while the only other active session works in another linked worktree
- **THEN** the wait completes without that session leaving

### Requirement: Shared build resources

For supported direct foreground build commands, the plugin SHALL reserve the build slot of the session's working tree before launch. The reservation SHALL conflict with another supported build in the same working tree, not with edits to different source files and not with a build in another linked worktree. Unknown shell commands and processes that outlive the tool call SHALL NOT be described as protected builds.

#### Scenario: Different source files but common build outputs

- **WHEN** two sessions of one working tree edit different files and request builds sharing an output directory
- **THEN** both edits are permitted, but only one coordinated build starts until the first exits or its lease expires

#### Scenario: Builds in two linked worktrees run in parallel

- **WHEN** sessions in two linked worktrees of one repository each launch a supported build
- **THEN** both builds start, each holding its own tree's build slot

### Requirement: Incumbent veto

An active session SHALL be able to request exclusive work or a stable-source foreground build. While a request is pending or granted, another session of the requester's working tree SHALL NOT have its parallel preference authorize a new coordinated mutation. Reads SHALL remain available. Discovery SHALL include the owner, the working-tree scope, the reason, the phase and the remaining lease time. `stable-build` mode SHALL keep blocking the owner's own source edits.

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

#### Scenario: Veto does not cross working trees

- **WHEN** a granted veto gates its holder's working tree and a session of another linked worktree starts a coordinated mutation
- **THEN** the mutation is admitted

### Requirement: Explicit project wait

`/coord-wait` SHALL wait for other active participants of the caller's working tree and any same-tree participant's veto, even when no files are held. A newcomer SHALL remain waiting until admission. Existing claims SHALL survive cancellation.

#### Scenario: Active peer without files

- **WHEN** a session requests project wait while another active participant of its tree holds no files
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

#### Scenario: Participant in another worktree

- **WHEN** the only other active participant of the project works in another linked worktree
- **THEN** the wait completes without that participant leaving

### Requirement: Self-describing pending locks

A pending exclusivity policy SHALL be explainable from `coord_who` alone: for a session whose policy is pending, the report SHALL name the session of its working tree whose recorded in-flight work still drains the grant, and that session's report SHALL show the pending work. Resolution of a pending lock SHALL NOT depend on any single process's memory.

#### Scenario: Phantom in-flight entry is visible and harmless

- **WHEN** a session's row records a pending entry that protects no path, or was recorded by a process that no longer exists
- **THEN** `coord_who` does not show it as a blocker and an exclusivity request is granted

#### Scenario: Real in-flight work is named

- **WHEN** another session of the same working tree has an unacknowledged provisional claim on at least one path while a work lock is pending
- **THEN** `coord_who` names that session as the blocker

#### Scenario: In-flight work in another tree does not drain

- **WHEN** a session of another linked worktree has an unacknowledged provisional claim while a work lock is pending
- **THEN** the request does not stay pending for it and `coord_who` does not name it as the blocker
