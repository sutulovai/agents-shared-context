# Tasks

## 1. Lua store (findings 1, 2, 12)

- [x] 1.1 Red tests in `test/store.test.mjs`: `row keeps TTL after projectWait clear and early return`, `legacy row without kept/pending/paths does not abort ops`.
- [x] 1.2 Pair every `HSET` in the Lua script with an expiry: `HPEXPIREAT` where the deadline is known, else `HPEXPIRE ttl` (fixes the project-wait clear).
- [x] 1.3 Normalize `kept`/`pending`/`paths` to tables at both `cjson.decode` sites (peers and own row).
- [x] 1.4 Remove the dead `not paths['build:checkout']` disjunct from the probe gate only.
- [x] 1.5 Suite green with both new tests.

## 2. Path cap eviction + cap tests (findings 3, 7)

- [x] 2.1 Red test: `claim evicts oldest kept beyond 256 paths` in `test/store.test.mjs`.
- [x] 2.2 Add the missing cap tests (32-pending, 128-session, cumulative-256 boundary).
- [x] 2.3 Maintain `keptOrder` and replace the `#self.paths>256 → full` branch with head eviction.
- [x] 2.4 Suite green; OpenSpec scenarios updated.

## 3. Connection (finding 4)

- [x] 3.1 Red test: command timeout disconnects a cached `ready` client; `get()` re-establishes.
- [x] 3.2 Disconnect on command timeout; keep `retryAfter` backoff; cover it with one test.
- [x] 3.3 Suite green.

## 4. Hook/index fixes (findings 5, 6, 8, 15, 16, 19)

- [x] 4.1 Red tests in `test/child.test.mjs`: wait loop blocks on `waiting`; `execute.after` survives member rejection; validation errors surface as validation messages; `waiting`/`occupied` message content; exclusive re-request after grant.
- [x] 4.2 Implement: wait loop retries on `waiting`; `.catch` on member lookup; `RangeError` caught as validation; messages name blocker and remaining lease.
- [x] 4.3 Suite green.

## 5. Recovery-path tests (findings 17, 18)

- [x] 5.1 Tests: lost-lease warning, `experimental.idle` handler test (hook is reachable — registered via `ctx.session.hook` and fired by the host on idle), outside-checkout notice, op-level replacements for the three raw-field assertions.
- [x] 5.2 Suite green (89/89); real bugs fixed red-first if surfaced (none surfaced).

## 6. Lean (findings 13, 14, 20)

- [x] 6.1 Red test: `SCRIPT FLUSH` then op succeeds via EVAL fallback; second call uses EVALSHA.
- [x] 6.2 `defineCommand` with fallback; dedupe twin wait loops and resource helpers.
- [x] 6.3 Suite, `format:check`, `check:public` green.

## 7. Docs, skills, CI (findings 9, 10, 11)

- [x] 7.1 README expiry claim qualified; 4th live scenario added; asc-testing admission-default rows fixed; playbook absolute path replaced; CI gains `openspec validate --all --strict`.
- [x] 7.2 `check:public`, `openspec validate --all --strict` green.

## 8. Final sweep

- [x] 8.1 All task boxes ticked; archive the change.
- [x] 8.2 Full gates green; no leftover containers.
- [x] 8.3 Report per-finding status.
