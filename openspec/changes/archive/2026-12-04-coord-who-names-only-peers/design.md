# Design

## Self-exclusion in the tool, not in Lua

The Lua `who` operation returns every row and the index code uses the full list for two purposes: finding the session that holds a pending exclusivity request (`r.owner`) and the repeated-answer signature. Only the text given to the model changes. Filtering in `coord_who` keeps the store contract and the nine store tests that read a session's own row intact.

## Overdue renewal

The heartbeat renews every member that is busy once per `min(60000, leaseSeconds * 100)` milliseconds and ends an idle member, which deletes its row. A live row therefore always holds at least ninety percent of the lease duration. A row below eighty percent has missed more than one renewal, which happens when the owning process was killed without an idle event. The margin absorbs timer drift under load; a false mark costs one hedged sentence, a missing mark costs the misreading this change removes.

The mark is a sentence after the JSON list, not a field inside it: a model reads a sentence, and the existing tests that parse the list keep working for healthy peers.

## Out of scope

Shortening the lease, or deleting a row on behalf of a session the plugin cannot see. The lease bound is a spec decision (`spec.md`, "Claims expire").
