## Decisions

- **Gate on listed peers, not on the caller's state.** The plugin cannot know whether the caller is blocked. Peers listed is the only condition under which any named escape can do something, so it is the gate.
- **Keep the counter in membership memory.** Resetting it at a turn boundary needs a new hook and a new stored fact. With the short unchanged line, a repeat late in a membership costs one line instead of a list.
- **Drop the stopped-session sentences on an unchanged answer.** They were part of the previous answer. Keep the pending-exclusivity sentence: the specification requires a pending lock to be explainable from `coord_who` alone, and a session waiting on its own lock is a caller that reaches the third identical answer.

## Risks

- A model that needs a path from the list on an unchanged answer must look at its previous call. The list is in the same conversation, one call earlier.
