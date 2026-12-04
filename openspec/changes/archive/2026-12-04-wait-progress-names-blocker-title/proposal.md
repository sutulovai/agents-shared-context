# Proposal

## Why

The progress title of a blocked `coord_claim` or `coord_wait` reads `Waiting for session 1a2b3c`: the last six characters of the blocker's session ID and no title. A person reading it cannot tell which session holds the work, and the project invariant says a peer is named by its label. The existing tests did not catch it because every test session's title equals its ID.

## What Changes

- The progress title names the blocker by its title followed by its short ID in brackets: `Waiting for session Reworking auth (1a2b3c)`. When no title is known, the title stays as it is today.
- The test fixture can give a session a title different from its ID (`titles` option).

## Capabilities

- `session-coordination`: one scenario under "Wait progress".
