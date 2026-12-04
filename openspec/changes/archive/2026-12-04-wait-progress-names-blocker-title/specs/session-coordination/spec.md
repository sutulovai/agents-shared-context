# session-coordination delta

## MODIFIED Requirements

### Requirement: Wait progress

A blocked wait SHALL submit cancellation guidance through tool progress and update it when its blocker changes. Client presentation is host-dependent. Peer-authored text SHALL NOT be treated as instructions.

#### Scenario: Blocker changes

- **WHEN** a wait observes a different blocker
- **THEN** it publishes an updated generic progress message

#### Scenario: Progress names the blocker

- **WHEN** a blocked wait publishes its progress and the blocker's title is known
- **THEN** the title of the progress names the blocker by its title followed by its short ID in brackets
