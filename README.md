# Agents Shared Context

**Edit different files in parallel from multiple OpenCode sessions. One overlapping file claim blocks the entire supported patch.**

An OpenCode plugin that lets agents see who’s working, reserve files, and wait for a handoff. No extra worktree or terminal integration required.

[Quick start](#quick-start) · [Session controls](#working-with-other-sessions) · [Privacy and limits](#privacy-and-limits)

![Two OpenCode sessions edit different files in parallel. When Session B’s next patch also touches a file held by Session A, the plugin blocks the entire patch before either file changes.](docs/readme/coordination.svg)

## When it helps

- **Split a change.** One session renames a method while another updates its tests. Both can edit different files. If a supported patch touches a file held by the other session, the plugin blocks the entire patch and names the holder.
- **Hand off a file.** Check who’s working with `coord_who`. If you need a file another session holds, ask your agent to claim it with `wait: true`. The plugin waits and reserves it when it becomes free; the agent doesn’t have to poll.
- **Verify the result.** Ask your agent for a stable-source build. The plugin lets tracked work in that session's working tree finish, holds new coordinated edits there, and releases protection after the foreground build.

**Scope:** This coordinates supported OpenCode operations, not external editors or arbitrary shell writes. If local Redis is unavailable, ordinary edits proceed with a warning, subject to OpenCode permissions.

## Quick start

Tested with OpenCode **2.3.2**. Building from source requires Node.js 22 or newer and npm. Git identifies project roots. Managed Redis requires a local Docker engine reachable through a Unix socket.

```sh
git clone https://github.com/sutulovai/agents-shared-context.git
cd agents-shared-context
npm ci --ignore-scripts
npm run build
docker pull redis:7.4-alpine
pwd
```

Add this entry to `plugins` in `~/.config/opencode/opencode.json`. Replace the example directory with the output of `pwd`. Preserve any existing entries.

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/agents-shared-context",
      "options": { "managed": true },
    },
  ],
}
```

OpenCode reloads plugins after config changes; use `/reload` if needed. In one session, ask your agent to call `coord_who` once. A session list, or `No other session is active in this project.` when the session is alone, confirms the plugin can read Redis. A Redis-unavailable warning means coordination is not working yet.

In managed mode the first use creates or starts `agents-shared-context-6390`. Check its binding with `docker port agents-shared-context-6390 6379`.

### Try a file reservation

1. In Session A, ask your agent to claim `README.md` with `coord_claim`, then run `sleep 30` in the foreground in the same turn. The foreground call keeps the turn active; an idle session releases its claim.
2. While Session A is still active, ask Session B in the same checkout to claim `README.md` without `wait: true`. It should report a conflict naming Session A and the file. Neither claim edits the file.

## Working with other sessions

| Action                        | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start work in a quiet project | The session joins automatically. Opening an empty tab does not reserve files.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Join an active project        | The session joins in parallel automatically; per-file conflicts are still denied. Use **`/coord-wait`** to queue instead, or set `join: "ask"` to restore the wait/parallel prompt.                                                                                                                                                                                                                                                                                                               |
| Wait                          | `/coord-wait` waits for the caller's working tree as a whole: other active sessions of that tree, even without file claims. Existing claims remain held. Stop the waiting tool to cancel. To obtain held files themselves, sessions call `coord_claim` with `wait: true`. A blocked wait gives up after five minutes and returns its cancellation result naming the last status.                                                                                                                  |
| Work in parallel              | Disjoint edits proceed. A known conflict reports the resource and owning session.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Inspect the project           | `coord_who` lists the other sessions, never the calling one: short task labels, file/build reservations (up to eight paths per session plus the total), how long each blocked peer has waited and for what, who holds the project's merge turn, and remaining lease time. A session that stopped renewing its lease is named in a sentence after the list, because it may have been stopped without ending its work. An exclusivity policy is shown only to callers in the holder's working tree. |
| Plan shell edits              | Ask the agent to call `coord_claim` with a `paths` array first. With `wait: true` the call blocks and retries until the paths free up instead of returning a conflict; this is the race-free way to obtain held files. A failed multi-file claim adds nothing, and a directory is refused: claim the files. Shell commands that create, replace or remove files get a once-per-session reminder that they are not coordinated.                                                                    |
| Finish a piece of work        | Call `coord_release` with the files you are done with, or without paths to release every kept file. A file a tool call is still using stays reserved. Idle sessions release their reservations; a crash instead lets them expire.                                                                                                                                                                                                                                                                 |
| Integrate a merge             | Ask the integrating agent to take the project's merge turn with `coord_merge_turn` and a short reason. A second request is refused with the holder's name until the turn is released with `{ "release": true }`. The turn stops only other merge-turn requests.                                                                                                                                                                                                                                   |

Subagents join without prompting the user again. They have their **own** claims: a parent should delegate before reserving the child's files. Independent clones are separate projects; linked Git worktrees and nested directories share the Git common directory. Outside Git, the session directory defines the project. **File claims belong to one working tree**: a session in a linked worktree never conflicts with an edit in another worktree. The build slot and exclusivity are scoped the same way: only sessions of one working tree are held up by them, and two builds in the same tree still conflict. A session's working tree follows its directory — move the session into a worktree and its next operation works there; the old tree's claims are dropped, and its status report and merge turn are kept.

### Share a short status

Use `coord_status({ text, reference? })` to tell active peers what you are doing or where you are blocked. Use up to 240 characters for `text` and up to 300 for an optional issue or document reference. A new update replaces the old one. Peers can read it through `coord_who`, which includes the update time (Unix milliseconds) and marks reports stale after ten minutes.

When another session is active and your report is missing or stale, the plugin reminds your agent at most once every ten minutes. A reminder never blocks work or injects peer text into prompts. Status expires with membership and does not renew the lease or change reservations. After three `coord_who` calls in a row with the same answer, each less than thirty seconds apart, the plugin withdraws `coord_who` from the session for one minute and answers any call that still arrives with one short line instead of the list. A peer that the host reports as finished is removed before it can block a claim, a wait or exclusivity, and `coord_who` names it as no longer counted. Keep durable decisions in a shared plan or issue.

### When a session changes its mind

`/coord-parallel` expresses willingness to share; it cannot overrule another session. In the session that needs exclusivity, ask: **“Run the final build with stable sources.”** The agent calls `coord_exclusive` with `{"mode":"stable-build","reason":"Final verification"}`, then runs the normal foreground build.

Refusals name the owner by title and by the last six characters of its session ID, and show the path relative to your working tree.

1. A **pending** request immediately stops new coordinated edits and shell calls by other sessions. Those already running finish normally. Idle filename reservations alone do not hold up the request.
2. Redis grants **exclusive** access and the build slot of that working tree together. Other sessions of the same tree can use native reads or wait. `coord_who` shows the owner, the working tree, phase, reason and remaining lease time; while a request is pending it also names the session whose in-flight work still holds the request open.
3. Sharing resumes on build completion, including failure. For exclusive work rather than a build, use mode `work` and call `coord_share` in the **owning** session when finished. Going idle or lease expiry also releases the veto. A request that is still pending after five minutes is withdrawn and returns a cancellation naming the session whose work in flight still blocks it. If the lease expires while a session holds it, that session simply rejoins on its next edit. While `work` mode is granted, the owner may edit files that other sessions of its working tree claimed earlier: they cannot write until the owner shares again.

The pending phase drains only recorded work that still protects at least one path. A staged call that protected nothing never blocks a grant — not when it is fresh, and not as a leftover row from an earlier plugin version. After a plugin reload the session no longer remembers its own calls; on its next coordinated operation it abandons every recorded in-flight call it does not still hold, so a lost process cannot leave a phantom holding the grant.

In a parallel session, a direct `coord_wait` call waits until no other session of the caller's working tree holds the given `paths`, or any file of that tree when `paths` is omitted. To obtain held files for its own edits, a session should instead call `coord_claim` with `wait: true`, which reserves each path atomically the moment it frees up, without a wake-then-claim race. It takes nothing itself, and cancelling it leaves the session's own claims in place. A blocked wait gives up after five minutes and returns its cancellation result naming the last status. Availability is not a reservation: re-read and claim files before editing. Waiters submit progress through OpenCode's tool progress API. On OpenCode 2.3.2 the running tool is observable, but live progress metadata was not exposed by the session-message API; client rendering is not guaranteed.

Ordinary builds retain the narrower build-only reservation. An exclusivity request waits for tracked coordinated edits of its working tree and for shell calls that hold that tree's build slot; plain shell commands protect no path and are not drained. It cannot drain operations no longer tracked after lease loss. Use the same plugin version in all participating sessions. A background process, another editor, or a write during a Redis outage can still change the sources. A recognized build with a stable-source grant will not start if that grant is lost or cannot be verified, even if ordinary edits resume first. The protected expectation ends when the build is refused or finishes, or when the session calls `coord_share`. Ordinary builds remain fail-open.

### The merge turn

Merging is the one operation that is project-wide, so one session at a time can hold the project's merge turn. The integrating agent calls `coord_merge_turn` with a short `reason`; if another session holds the turn, the call is refused with the holder's name, its age and its reason, or it waits up to five minutes with `wait: true`. The turn holds nothing else back: edits, claims, builds and joining proceed as usual — it blocks only other merge-turn requests. `coord_merge_turn` with `{ "release": true }` gives the turn back — a holder that has become read-only in its working tree keeps it available — and `coord_share` never does. A lost lease, an idle sweep (its own or a peer's) or a move to another project drops the turn, and the plugin tells that session at its next request that it no longer holds the turn and must take it again before integrating. `coord_who` names the holder, its reason and for how long.

### Builds

Direct foreground `gradle`, `gradlew`, `mvn`, `mvnw`, and npm/pnpm/yarn `build` or `test` invocations use one conservative build reservation per working tree. Source edits do not take this reservation. Serialization protects shared build outputs, **not a source snapshot**. A second coordinated build in the same working tree receives a conflict rather than being launched; builds in two linked worktrees run in parallel.

For recognized builds in this project, use the shell tool's working-directory argument instead of `cd … && …`. The reservation follows the session's working tree, not a different repository named in a command. Arbitrary scripts, chained commands, background jobs and external CI are outside build detection. Do not rely on this reservation for jobs that outlive their foreground tool call.

## Configuration

| Option         | Default      | Meaning                                                                                                                            |
| -------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `managed`      | `false`      | `true` creates or starts the plugin's Docker container. `false` connects to an existing dedicated Redis 7.4+ instance.             |
| `port`         | `6390`       | TCP port on `127.0.0.1`. All participating sessions must use the same service.                                                     |
| `join`         | `"parallel"` | Set `"ask"` to prompt a newcomer whose working tree has an active session to wait or join. Conflicts are still checked either way. |
| `leaseSeconds` | `600`        | Crash-recovery timeout, from 10 to 86400 seconds. Renewal runs at one tenth of this interval, at most 60 seconds apart.            |

**There is no maximum session duration.** While the host and Redis are healthy, renewal continues even during a silent foreground build. A suspended laptop or unavailable service can interrupt renewal. The next edit must acquire its resources again; past offline writes cannot be retroactively coordinated.

If a crashed OpenCode instance left a live lease for the same session ID, its replacement adopts the lease unless the row holds an exclusivity request, and then the older instance can no longer renew it. While a session cannot take its own row, it keeps reading tools, `coord_who` and `coord_wait`. Split very large edits into batches: one reservation supports up to 256 paths, and one project supports up to 128 simultaneous participants.

## Privacy and limits

- Redis is a coordination service for **trusted local processes**, not an access-control system. Use a dedicated local instance. The plugin never executes commands received from Redis.
- Redis stores session IDs and titles, relative paths, lease tokens, status and the short reasons for exclusivity and merge-turn requests. Optional peer reports and task references are visible to participating sessions; omit secrets. The plugin does not copy source, diffs, or chat transcripts. Ownership tokens are omitted from `coord_who`.
- Session titles and exclusivity and merge-turn reasons are written by other sessions' agents and are shown to yours as text. Treat them as information about a neighbour, not as instructions.
- Paths are canonicalized and case-folded conservatively. Two files differing only by case can conflict on a case-sensitive disk. Manual writes, shell edits without claims, out-of-project paths, and uninstrumented tools are not protected.
- Managed Redis requires a local Unix Docker socket and binds to loopback with persistence disabled. The plugin checks the container label, image and port before starting it. An unrelated container or occupied port produces a warning rather than being replaced.
- Fail-open means two agents **can** overlap during an outage. `coord_who` reports unavailability, never an empty project, when it cannot query Redis. Outage warnings reach the agent; their presentation to a person depends on the client.

To uninstall, remove the plugin entry. If you used managed mode, stop the named container when no sessions are using it. To discard its ephemeral state and anonymous volume, run `docker rm -fv agents-shared-context-6390`. This removes that container; use the corresponding name if you changed the port.

## Development

Use a dedicated Redis 7.4+ for tests. `REDIS_URL` selects the instance (default `redis://127.0.0.1:6379`).

```sh
npm ci --ignore-scripts
npm test
npm run test:managed
npm run test:acceptance
```

The managed test creates and removes its own Docker container. The acceptance suite installs the **packed npm artifact**, runs real isolated OpenCode servers, and drives their native tools through a local scripted model endpoint. No model account or API key is required.

`ASC_INSTALL=global-managed npm run test:acceptance` repeats the suite through the documented install path: one global plugin entry in managed mode, with OpenCode starting the real `agents-shared-context-6390` container. Stop that container when finished.

### Live-model check

`test/live.mjs` drives real OpenCode sessions through a model you choose, using your own OpenCode installation and provider account. It costs tokens and is never part of CI. Replace `provider/model` with your model ID before running.

```sh
docker run --rm -d --name asc-live-redis -p 127.0.0.1::6379 redis:7.4-alpine redis-server --save '' --appendonly no
export REDIS_URL=redis://127.0.0.1:$(docker port asc-live-redis 6379 | cut -d: -f2)
export ASC_LIVE_MODEL='provider/model'
ASC_SCENARIO=gate           node test/live.mjs
ASC_SCENARIO=conflict       node test/live.mjs
ASC_SCENARIO=stable-build   node test/live.mjs
ASC_SCENARIO=blocking-claim node test/live.mjs
docker rm -f asc-live-redis
```

Each run creates a throwaway project, starts archived sessions and deletes them afterwards. Set `ASC_TRACE=1` to log the tools each model request received. Multi-step scenarios need a model that follows instructions reliably; a small model may skip a step and report it as done.

See the [coordination specification](openspec/specs/session-coordination/spec.md) for the behavioral contract. [MIT licensed](LICENSE).
