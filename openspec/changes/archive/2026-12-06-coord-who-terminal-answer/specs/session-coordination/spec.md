## MODIFIED Requirements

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
