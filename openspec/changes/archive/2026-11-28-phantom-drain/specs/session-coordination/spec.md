# Spec Delta

## ADDED Requirements

### Requirement: Self-describing pending locks

A pending exclusivity policy SHALL be explainable from `coord_who` alone: for a session whose policy is pending, the report SHALL name the session whose recorded in-flight work still drains the grant, and that session's report SHALL show the pending work. Resolution of a pending lock SHALL NOT depend on any single process's memory.

#### Scenario: Phantom in-flight entry is visible and harmless

- **WHEN** a session's row records a pending entry that protects no path, or was recorded by a process that no longer exists
- **THEN** `coord_who` does not show it as a blocker and an exclusivity request is granted

#### Scenario: Real in-flight work is named

- **WHEN** another session has an unacknowledged provisional claim on at least one path while a work lock is pending
- **THEN** `coord_who` names that session as the blocker

## MODIFIED Requirements

### Requirement: Settled calls before new operations

An exclusivity request SHALL first obtain ordinary admission. A tool call that has finished while its provisional claim was not acknowledged SHALL be settled before any later operation is evaluated, so it cannot hold the project in the pending phase. Settlement SHALL be driven by Redis-recorded state, not by one process's memory: after a reload, a session SHALL abandon its recorded pending entries that its current process does not hold. A pending entry that protects no path SHALL be treated as no work at all: `stage` SHALL NOT record it and the drain decision SHALL ignore it.

#### Scenario: Exclusivity requested without a record

- **WHEN** a session with no record in Redis requests exclusivity in a project with no other participant
- **THEN** the request is admitted and granted

#### Scenario: Reload between stage and settle

- **WHEN** a session records a pending provisional claim, its plugin process reloads losing in-memory state, and it then requests exclusivity
- **THEN** the recorded claim is abandoned as part of the request and the grant is not blocked by it

#### Scenario: Empty stage protects nothing

- **WHEN** a tool call stages a provisional claim with no paths
- **THEN** no pending entry is recorded and no exclusivity request is drained by it

#### Scenario: Peer session ends before settling

- **WHEN** a peer records a pending claim and its session ends without settling
- **THEN** its recorded work stops blocking grants no later than its lease expiry
