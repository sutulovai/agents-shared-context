# session-coordination delta

## MODIFIED Requirements

### Requirement: Project-scoped activity

The plugin SHALL report active participating sessions, their short task labels, and their claimed files within the calling session's project, listing at most the first eight recorded paths per session plus the total count. Activity records SHALL expire. The plugin SHALL NOT store prompts, file contents, credentials, or owner tokens in user-visible reports.

`coord_who` SHALL NOT list the calling session. When no other session is recorded, its result SHALL be the sentence `No other session is active in this project.` A listed session whose remaining lease is below eighty percent of the lease duration SHALL be named in one sentence after the list, stating that its session may have been stopped and when it stops counting, or that the row has no expiry.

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

#### Scenario: A renewing session is not marked

- **WHEN** every listed session's remaining lease is at least eighty percent of the lease duration
- **THEN** the result is the list without a sentence about a stopped session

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
