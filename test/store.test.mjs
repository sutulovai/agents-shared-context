import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { Redis } from "ioredis";
import { buildKey, change } from "../dist/store.js";

let redis;
const key = `asc-test:${randomUUID()}`;
const a = { id: "session-a", token: "first", label: "Rename method" };
const b = { id: "session-b", token: "second", label: "Test method" };
const run = (op, owner, paths = [], ttl = 600000, project = key) => change(redis, project, op, owner, paths, ttl);
const call = (op, owner, id, files = []) => change(redis, key, op, owner, files, 600000, id);
const veto = (owner, mode = "work", ttl = 600000) =>
  change(redis, key, "exclusive", owner, [], ttl, "request", { mode, reason: "Release verification" });
const inTree =
  (tree) =>
  (op, owner, paths = [], ttl = 600000) =>
    change(redis, key, op, owner, paths, ttl, "", undefined, "", tree);
const stageIn = (tree, owner, id, files) =>
  change(redis, key, "stage", owner, files, 600000, id, undefined, "", tree);
const vetoIn = (tree, owner, request = "request", mode = "work") =>
  change(redis, key, "exclusive", owner, [], 600000, request, { mode, reason: "Release verification" }, "", tree);
const shareIn = (tree, owner, request = "request") =>
  change(redis, key, "share", owner, [], 600000, request, undefined, "", tree);
const turnIn = (tree, owner, reason, ttl = 600000) =>
  change(redis, key, "turn", owner, [], ttl, "", undefined, "", tree, reason);
const releaseTurnIn = (tree, owner) =>
  change(redis, key, "turn-release", owner, [], 600000, "", undefined, "", tree);
const relocateIn = (tree, owner) => change(redis, key, "relocate", owner, [], 600000, "", undefined, "", tree);
const treeRow = async (owner) => JSON.parse(await redis.hget(key, owner.id));

test("exclusive work mode lets the holder edit a file another session keeps claiming", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", b, ["held"]);
  assert.equal((await run("claim", a, ["held"])).status, "conflict");
  assert.equal(
    (await change(redis, key, "exclusive", a, [], 600000, "r", { mode: "work", reason: "Rework" })).status,
    "exclusive",
  );
  assert.equal((await run("claim", a, ["held"])).status, "acquired");
  assert.equal((await run("claim", b, ["other"])).status, "read-only");
  await change(redis, key, "share", a, [], 600000, "r");
  assert.equal((await run("claim", b, ["other"])).status, "acquired", "Sharing must restore ordinary access");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("a probe reports what blocks a parallel session without taking anything", async () => {
  await run("parallel", a);
  await run("parallel", b);
  const probe = (owner, paths = []) => change(redis, key, "probe", owner, paths, 600000, "");
  assert.equal((await probe(b)).status, "ok");
  await run("claim", a, ["held"]);
  assert.equal((await probe(b, ["free"])).status, "ok");
  const blocked = await probe(b, ["held"]);
  assert.deepEqual(
    [blocked.status, blocked.owner, blocked.path, blocked.label],
    ["conflict", a.id, "held", a.label],
  );
  assert.equal((await probe(b)).path, "held");
  assert.deepEqual((await run("who", b)).sessions.find((s) => s.id === b.id).paths, []);
  await run("leave", a);
  assert.equal((await probe(b, ["held"])).status, "ok");
  await run("leave", b);
});

before(async () => {
  redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", {
    lazyConnect: true,
    retryStrategy: () => null,
  });
  await redis.connect();
});
after(async () => {
  redis.disconnect();
});

test("peer status changes only an active owner's report, not the lease or claims", async () => {
  const post = (owner, text, reference) =>
    change(redis, key, "status", owner, [], 600000, JSON.stringify({ text, reference }));
  assert.equal((await post(a, "Too early")).status, "lost");
  await run("parallel", a);
  await run("join", b);
  await run("claim", a, ["held"]);
  const expiry = () => redis.call("HPEXPIRETIME", key, "FIELDS", 1, a.id);
  const deadline = await expiry();
  assert.equal((await post(b, "Still waiting")).status, "waiting");
  assert.equal((await post({ ...a, token: "other" }, "Not mine")).status, "lost");
  assert.equal((await post(a, "Changing the auth contract", "#42")).status, "ok");
  const read = async () => (await run("who", b)).sessions.find((s) => s.id === a.id);
  const first = await read();
  assert.equal(first.reportedStatus.text, "Changing the auth contract");
  assert.equal(first.reportedStatus.reference, "#42");
  assert.equal(first.reportedStatus.stale, false);
  assert.ok(first.reportedStatus.updatedAt > 0);
  assert.equal((await post(a, "Contract ready")).status, "ok");
  const updated = await read();
  assert.equal(updated.reportedStatus.text, "Contract ready");
  assert.equal(updated.reportedStatus.reference, undefined);
  assert.deepEqual(updated.paths, ["held"]);
  assert.deepEqual(await expiry(), deadline);
  await run("renew", a, [], 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await read(), undefined);
  await run("leave", b);
});

test("only one simultaneous arrival starts; waiters do not keep each other waiting", async () => {
  const results = await Promise.all([run("join", a), run("join", b)]);
  assert.deepEqual(results.map((x) => x.status).sort(), ["active", "waiting"]);
  const [winner, waiter] = results[0].status === "active" ? [a, b] : [b, a];
  await run("leave", winner);
  assert.equal((await run("join", waiter)).status, "active");
  await run("leave", waiter);
});

test("project probes ignore waiting peers and observe active peers without paths", async () => {
  const guest = { id: "session-c", token: "third", label: "Another waiter" };
  assert.equal((await run("parallel", a)).status, "active");
  assert.equal((await run("join", b)).status, "waiting");
  assert.equal((await run("join", guest)).status, "waiting");
  assert.equal((await run("project-probe", b)).owner, a.id);
  await run("leave", a);
  assert.equal((await run("project-probe", b)).status, "ok");
  assert.equal((await run("project-probe", guest)).status, "ok");
  await Promise.all([b, guest].map((owner) => run("leave", owner)));
});

test("project-wait markers never hide file claims, in-flight work, or resumed sessions", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", b, ["held"]);
  assert.equal((await run("project-probe", b)).status, "waiting");
  assert.equal((await run("claim", a, ["held"])).status, "conflict");
  assert.equal((await call("stage", b, "edit", ["busy"])).status, "acquired");
  assert.equal((await run("project-probe", b)).status, "waiting");
  assert.equal((await run("project-probe", a)).owner, b.id);
  await call("finish", b, "edit");
  await run("project-unwait", b);
  assert.equal((await run("project-probe", a)).owner, b.id);
  await Promise.all([a, b].map((owner) => run("leave", owner)));
});

test("a project wait cannot bypass a waiting peer's veto", async () => {
  await run("parallel", a);
  await run("parallel", b);
  assert.equal((await run("project-probe", a)).status, "waiting");
  assert.equal((await veto(a)).status, "exclusive");
  assert.equal((await run("project-probe", b)).status, "read-only");
  await call("share", a, "request");
  await Promise.all([a, b].map((owner) => run("leave", owner)));
});

test("an old wait cannot clear a newer project's wait marker", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await call("project-probe", b, "old");
  await call("project-probe", b, "new");
  await call("project-unwait", b, "old");
  await run("leave", a);
  const observer = { id: "session-o", token: "fourth", label: "Observer" };
  await run("parallel", observer);
  assert.equal(
    (await run("project-probe", observer)).status,
    "ok",
    "a session still holding a newer wait marker must not block another session's probe",
  );
  await call("project-unwait", b, "new");
  const cleared = await run("project-probe", observer);
  assert.equal(cleared.status, "waiting");
  assert.equal(cleared.owner, b.id);
  await Promise.all([b, observer].map((owner) => run("leave", owner)));
});

test("an incumbent drains in-flight work; neither a peer nor a newcomer can override its veto", async () => {
  const guest = { ...b, id: "guest" };
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", b, ["idle-file"]);
  await call("stage", b, "edit", ["busy-file"]);
  assert.equal((await veto(a, "stable-build")).status, "pending");
  assert.equal((await run("parallel", guest)).status, "read-only");
  assert.equal((await run("claim", guest, ["other"])).status, "read-only");
  assert.equal((await veto(b)).status, "read-only");
  await call("share", b, "request");
  assert.equal((await call("stage", b, "new", ["x"])).status, "read-only");
  let report = (await run("who", guest)).sessions.find((s) => s.id === a.id);
  assert.equal(report.policy.phase, "pending");
  assert.equal(report.policy.reason, "Release verification");
  assert.ok(!report.paths.includes("build:checkout"));
  await call("finish", b, "edit");
  assert.equal((await veto(a, "stable-build")).status, "exclusive");
  report = (await run("who", guest)).sessions.find((s) => s.id === a.id);
  assert.ok(report.paths.includes("build:checkout"));
  assert.equal((await call("stage", a, "own-edit", ["x"])).status, "read-only");
  await call("share", a, "wrong");
  assert.equal((await run("parallel", guest)).status, "read-only");
  await call("share", a, "request");
  assert.equal((await run("parallel", guest)).status, "active");
  await Promise.all([a, b, guest].map((o) => run("leave", o)));
});

test("cancellation releases pending policy; expired exclusive owner cannot release its successor", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", b, ["build:checkout"]);
  assert.equal((await veto(a)).status, "pending");
  await call("share", a, "request");
  assert.equal((await run("claim", b, ["other"])).status, "acquired");
  await run("leave", b);
  await run("parallel", b);
  assert.equal((await veto(a, "work", 30)).status, "exclusive");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await veto(b)).status, "exclusive");
  assert.equal((await call("share", a, "request")).status, "lost");
  assert.equal((await run("parallel", a)).status, "read-only");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("competing multi-path edits are all-or-nothing and isolated by project", async () => {
  await Promise.all([run("parallel", a), run("parallel", b)]);
  const [x, y] = await Promise.all([run("claim", a, ["a", "shared"]), run("claim", b, ["b", "shared"])]);
  assert.deepEqual([x.status, y.status].sort(), ["acquired", "conflict"]);
  const [winner, loser] = x.status === "acquired" ? [a, b] : [b, a];
  const refused = x.status === "conflict" ? x : y;
  assert.equal(refused.label, winner.label, "Conflicts should name the owner's session title, not only its ID");
  const report = await run("who", loser);
  assert.deepEqual(report.sessions.find((s) => s.id === loser.id).paths, []);
  assert.ok(!JSON.stringify(report).includes(winner.token));
  const other = `${key}:other`;
  await run("parallel", loser, [], 500, other);
  assert.equal((await run("claim", loser, ["shared"], 500, other)).status, "acquired");
  await Promise.all([run("leave", a), run("leave", b)]);
});

test("expired token cannot renew or delete a replacement, even with the same session ID", async () => {
  const newOwner = { ...a, token: "replacement" };
  await run("parallel", a, [], 25);
  await run("claim", a, ["x"], 25);
  await new Promise((resolve) => setTimeout(resolve, 65));
  await run("parallel", newOwner);
  await run("claim", newOwner, ["x"]);
  assert.equal((await run("renew", a)).status, "lost");
  assert.equal((await run("leave", a)).status, "lost");
  assert.deepEqual((await run("who", a)).sessions[0].paths, ["x"]);
  await run("leave", newOwner);
});

test("renewal outlives the original TTL and waiters never acquire edits", async () => {
  await run("parallel", a, [], 600);
  await run("claim", a, ["shared"], 600);
  assert.equal((await run("join", b)).status, "waiting");
  assert.equal((await run("claim", b, ["independent"])).status, "waiting");
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal((await run("renew", a, [], 600)).status, "ok");
  }
  const snapshot = (await run("who", b)).sessions.find((s) => s.id === a.id);
  assert.ok(snapshot.expiresInMs > 0 && snapshot.expiresInMs <= 600);
  await run("leave", a);
  assert.equal((await run("join", b)).status, "active");
  await run("leave", b);
});

test("failed edit releases only its own provisional claims, including overlapping in-flight calls", async () => {
  await run("parallel", a);
  await run("claim", a, ["preclaimed"]);
  await call("stage", a, "one", ["preclaimed", "shared", "unused"]);
  await call("stage", a, "two", ["shared", "written"]);
  await call("abandon", a, "one");
  assert.deepEqual((await run("who", a)).sessions[0].paths, ["preclaimed", "shared", "written"]);
  await call("finish", a, "two");
  await call("stage", a, "three", ["written", "retry"]);
  await call("abandon", a, "three");
  assert.deepEqual((await run("who", a)).sessions[0].paths, ["preclaimed", "shared", "written"]);
  await run("leave", a);
});

test("stage records nothing when it protects no path", async () => {
  await run("parallel", a);
  await call("stage", a, "shell-call", []);
  assert.deepEqual(JSON.parse(await redis.hget(key, a.id)).pending, {});
  assert.deepEqual((await run("who", b)).sessions.find((s) => s.id === a.id).paths, []);
  await run("leave", a);
});

test("an empty pending entry never drains a grant and shows no blocker", async () => {
  await run("parallel", a);
  await run("parallel", b);
  const row = JSON.parse(await redis.hget(key, a.id));
  row.pending = { z: [] };
  await redis.hset(key, a.id, JSON.stringify(row));
  assert.equal((await veto(b, "work")).status, "exclusive");
  assert.equal((await run("who", a)).owner, undefined);
  await call("share", b, "request");
  const mixed = JSON.parse(await redis.hget(key, b.id));
  mixed.pending = { e: [], r: ["busy"] };
  await redis.hset(key, b.id, JSON.stringify(mixed));
  assert.equal((await veto(b, "work")).status, "pending");
  await call("abandon", b, "r");
  assert.equal((await veto(b, "work")).status, "exclusive");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("who names the session whose work drains a pending lock", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await call("stage", b, "edit", ["busy"]);
  assert.equal((await veto(a, "work")).status, "pending");
  assert.equal((await run("who", a)).owner, b.id);
  assert.equal((await run("who", b)).owner, b.id);
  await call("finish", b, "edit");
  assert.equal((await veto(a, "work")).status, "exclusive");
  assert.equal((await run("who", a)).owner, undefined);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("join and parallel replies list the session's own recorded pending calls", async () => {
  await run("parallel", a);
  await call("stage", a, "c1", ["x"]);
  assert.deepEqual((await run("join", a)).pending, ["c1"]);
  assert.deepEqual((await run("parallel", b)).pending, []);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("a reloaded session adopts its own row unless the row holds a policy", async () => {
  await run("parallel", a);
  await call("stage", a, "c1", ["x"]);
  const r = await run("join", { ...a, token: "replacement" });
  assert.equal(r.status, "active");
  assert.deepEqual(r.pending, ["c1"]);
  await call("abandon", { ...a, token: "replacement" }, "c1");
  assert.deepEqual((await run("who", b)).sessions.find((s) => s.id === a.id).paths, []);
  await run("leave", { ...a, token: "replacement" });
  await run("parallel", b);
  await run("claim", b, ["y"]);
  const reloaded = { ...b, token: "stale" };
  assert.equal((await run("parallel", reloaded)).status, "active");
  assert.equal((await run("renew", b)).status, "lost");
  assert.equal((await run("claim", reloaded, ["y"])).status, "acquired");
  assert.equal((await run("leave", b)).status, "lost");
  const granted = JSON.parse(await redis.hget(key, b.id));
  granted.policy = { request: "q", mode: "work", reason: "Release verification", phase: "pending" };
  granted.pending = { z: ["busy"] };
  await redis.hset(key, b.id, JSON.stringify(granted));
  assert.equal((await run("parallel", { ...b, token: "newer" })).status, "occupied");
  await run("leave", reloaded);
});

test("row keeps TTL after projectWait clear and early return", async () => {
  const ttlOf = async (id) => (await redis.call("HPTTL", key, "FIELDS", 1, id))[0];
  await run("parallel", a);
  await run("parallel", b);
  assert.equal((await run("project-probe", a)).status, "waiting");
  await run("parallel", a);
  assert.ok((await ttlOf(a.id)) > 0, "clearing the project wait must keep the lease TTL");
  const waiter = { id: "session-w", token: "waiter", label: "Queued behind the pair" };
  assert.equal((await run("join", waiter)).status, "waiting");
  assert.equal((await run("project-probe", waiter)).status, "waiting");
  assert.equal((await veto(waiter)).status, "waiting");
  assert.ok((await ttlOf(waiter.id)) > 0, "an early return must keep the lease TTL");
  await Promise.all([a, b, waiter].map((o) => run("leave", o)));
});

test("claim evicts oldest kept beyond 256 paths", async () => {
  await run("parallel", a);
  const claimed = Array.from({ length: 300 }, (_, i) => `cap-${String(i + 1).padStart(3, "0")}`);
  const replies = [];
  for (const f of claimed) replies.push((await run("claim", a, [f])).status);
  assert.deepEqual(replies, Array(300).fill("acquired"));
  const row = JSON.parse(await redis.hget(key, a.id));
  assert.equal(row.keptOrder.length, 256);
  assert.deepEqual(row.keptOrder, claimed.slice(44));
  assert.deepEqual(Object.keys(row.kept).sort(), claimed.slice(44));
  const report = (await run("who", a)).sessions.find((s) => s.id === a.id);
  assert.deepEqual(report.paths, claimed.slice(44, 52));
  assert.equal(report.pathsTotal, 256);
  await run("leave", a);
});

test("who caps each peer's path list at eight entries and reports the total", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run(
    "claim",
    a,
    Array.from({ length: 10 }, (_, i) => `who8-${String(i).padStart(2, "0")}`),
  );
  const report = (await run("who", b)).sessions.find((s) => s.id === a.id);
  assert.deepEqual(report.paths, [
    "who8-00",
    "who8-01",
    "who8-02",
    "who8-03",
    "who8-04",
    "who8-05",
    "who8-06",
    "who8-07",
  ]);
  assert.equal(report.pathsTotal, 10);
  await run("claim", b, ["who8-single"]);
  const small = (await run("who", a)).sessions.find((s) => s.id === b.id);
  assert.equal(small.pathsTotal, 1);
  assert.deepEqual(small.paths, ["who8-single"]);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("claims hold at exactly 256 paths and the 257th evicts the oldest", async () => {
  await run("parallel", a);
  const files = Array.from({ length: 257 }, (_, i) => `edge-${String(i + 1).padStart(3, "0")}`);
  for (const f of files.slice(0, 256)) assert.equal((await run("claim", a, [f])).status, "acquired");
  const row = JSON.parse(await redis.hget(key, a.id));
  assert.deepEqual(row.keptOrder, files.slice(0, 256));
  const report = (await run("who", a)).sessions.find((s) => s.id === a.id);
  assert.deepEqual(report.paths, files.slice(0, 8));
  assert.equal(report.pathsTotal, 256);
  assert.equal((await run("claim", a, [files[256]])).status, "acquired");
  const after = JSON.parse(await redis.hget(key, a.id));
  assert.deepEqual(after.keptOrder, files.slice(1));
  await run("leave", a);
});

test("a 33rd pending call exceeds the staging cap and is refused", async () => {
  await run("parallel", a);
  for (let i = 1; i <= 32; i++) {
    assert.equal((await call("stage", a, `call-${i}`, [`p-${i}`])).status, "acquired");
  }
  assert.equal((await call("stage", a, "call-33", ["p-33"])).status, "full");
  await run("leave", a);
});

test("staging pending paths past the combined cap is refused with full", async () => {
  await run("parallel", a);
  const staged = Array.from({ length: 256 }, (_, i) => `pend-${String(i + 1).padStart(3, "0")}`);
  assert.equal((await call("stage", a, "one", staged)).status, "acquired");
  assert.equal((await call("stage", a, "two", ["pend-over"])).status, "full");
  const row = JSON.parse(await redis.hget(key, a.id));
  assert.deepEqual(Object.keys(row.pending), ["one"]);
  assert.deepEqual(row.pending.one, staged);
  await run("leave", a);
  const near = { id: "session-near", token: "near", label: "Boundary" };
  await run("parallel", near);
  assert.equal((await call("stage", near, "one", staged.slice(0, 255))).status, "acquired");
  assert.equal((await call("stage", near, "two", ["pend-last"])).status, "acquired");
  const report = (await run("who", near)).sessions.find((s) => s.id === near.id);
  assert.deepEqual(report.paths, staged.slice(0, 8));
  assert.equal(report.pathsTotal, 256);
  await run("leave", near);
});

test("a pending path survives eviction pressure", async () => {
  await run("parallel", a);
  assert.equal((await call("stage", a, "edit", ["busy"])).status, "acquired");
  for (let i = 1; i <= 300; i++) {
    assert.equal((await run("claim", a, [`flood-${String(i).padStart(3, "0")}`])).status, "acquired");
  }
  const row = JSON.parse(await redis.hget(key, a.id));
  assert.equal(row.paths.length, 256);
  assert.ok(row.paths.includes("busy"));
  await run("leave", a);
});

test("a 129th session exceeds the membership cap and is refused", async () => {
  const crowd = Array.from({ length: 128 }, (_, i) => ({
    id: `crowd-${i}`,
    token: `t-${i}`,
    label: `Crowd ${i}`,
  }));
  for (const o of crowd) assert.equal((await run("parallel", o)).status, "active");
  const extra = { id: "crowd-128", token: "t-128", label: "One too many" };
  assert.equal((await run("parallel", extra)).status, "full");
  await redis.del(key);
});

test("a legacy row with kept paths but no order is adoptable under the cap", async () => {
  await redis.hset(
    key,
    "session-legacy-cap",
    JSON.stringify({
      token: "t",
      state: "active",
      label: "old",
      kept: { "legacy-a": true },
      pending: { c: ["legacy-p"] },
    }),
  );
  const owner = { id: "session-legacy-cap", token: "t2", label: "Adopted legacy" };
  await run("parallel", owner);
  assert.equal((await run("claim", owner, ["legacy-b"])).status, "acquired");
  const row = JSON.parse(await redis.hget(key, owner.id));
  assert.deepEqual(Object.keys(row.kept).sort(), ["legacy-a", "legacy-b"]);
  assert.deepEqual(row.keptOrder, ["legacy-a", "legacy-b"]);
  assert.deepEqual((await run("who", owner)).sessions.find((s) => s.id === owner.id).paths, [
    "legacy-a",
    "legacy-b",
    "legacy-p",
  ]);
  await run("leave", owner);
});

test("occupied reply carries the remaining lease", async () => {
  await run("parallel", a);
  await veto(a);
  const r = await run("parallel", { ...a, token: "stale" });
  assert.equal(r.status, "occupied");
  assert.ok(r.leaseMs > 598000 && r.leaseMs <= 600000, `leaseMs=${r.leaseMs}`);
  await redis.hdel(key, a.id);
});

test("legacy row without kept/pending/paths does not abort ops", async () => {
  await redis.hset(key, "session-legacy", JSON.stringify({ token: "t", state: "active", label: "old" }));
  assert.deepEqual((await run("who", a)).sessions.find((s) => s.id === "session-legacy").paths, []);
  assert.equal((await run("parallel", b)).status, "active");
  assert.equal((await run("claim", b, ["fresh"])).status, "acquired");
  await run("leave", b);
  await run("leave", { id: "session-legacy", token: "t", label: "old" });
  await redis.hset(
    key,
    "session-legacy",
    JSON.stringify({ token: "t", state: "active", label: "old", pending: { c: ["p"] } }),
  );
  const adopted = { id: "session-legacy", token: "t2", label: "Adopted legacy" };
  assert.equal((await run("parallel", adopted)).status, "active");
  assert.equal((await run("claim", adopted, ["legacy-file"])).status, "acquired");
  await run("leave", adopted);
});

test("ops reach Redis through one defined script with EVALSHA and an EVAL fallback", async () => {
  const wire = [];
  const monitor = await redis.monitor();
  monitor.on("monitor", (_time, args) => {
    if (/^eval/i.test(String(args[0])) && String(args[3]) === key) wire.push(String(args[0]).toLowerCase());
  });
  try {
    await run("parallel", a);
    await redis.call("script", "flush");
    wire.length = 0;
    assert.equal((await run("parallel", a)).status, "active");
    assert.equal((await run("claim", a, ["scripted"])).status, "acquired");
    for (let i = 0; i < 100 && wire.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(wire, ["evalsha", "eval", "evalsha"]);
    await run("leave", a);
  } finally {
    monitor.disconnect();
  }
});

test("release frees kept paths and keeps the rest", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", a, ["one", "two", "three"]);
  const reply = await run("release", a, ["one", "two"]);
  assert.equal(reply.status, "released");
  assert.equal(reply.released, 2);
  assert.deepEqual((await run("who", a)).sessions.find((s) => s.id === a.id).paths, ["three"]);
  assert.equal((await run("claim", b, ["one"])).status, "acquired");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("release without paths frees every kept path", async () => {
  await run("parallel", a);
  await run("claim", a, ["one", "two", "three"]);
  assert.equal((await run("release", a)).released, 3);
  assert.deepEqual((await run("who", a)).sessions.find((s) => s.id === a.id).paths, []);
  await run("leave", a);
});

test("release keeps a path held by a staged call", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await call("stage", a, "m1", ["one"]);
  assert.deepEqual(
    (({ status, released, pending }) => ({ status, released, pending }))(await run("release", a, ["one"])),
    { status: "released", released: 0, pending: ["one"] },
  );
  assert.equal((await run("claim", b, ["one"])).status, "conflict");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("release of a path another session keeps reports zero", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", a, ["held"]);
  assert.equal((await run("release", b, ["held"])).released, 0);
  assert.deepEqual((await run("who", b)).sessions.find((s) => s.id === a.id).paths, ["held"]);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("release without membership creates none", async () => {
  const stranger = { id: "session-stranger", token: "none", label: "Stranger" };
  assert.equal((await run("release", stranger, ["held"])).status, "lost");
  assert.equal(
    (await run("who", a)).sessions.find((s) => s.id === stranger.id),
    undefined,
  );
});

const waitMark = (owner, kind, paths = []) => change(redis, key, "wait-mark", owner, paths, 600000, kind);
const ageWait = async (owner, ms) => {
  const row = JSON.parse(await redis.hget(key, owner.id));
  row.waiting.since -= ms;
  await redis.hset(key, owner.id, JSON.stringify(row));
  await redis.call("HPEXPIRE", key, "600000", "FIELDS", 1, owner.id);
  return row;
};
const rowOf = async (owner) => JSON.parse(await redis.hget(key, owner.id));

test("who shows a recorded wait, and a second mark keeps its start time", async () => {
  await run("parallel", b);
  await waitMark(b, "paths", ["held"]);
  const wait = (await run("who", b)).sessions.find((s) => s.id === b.id).waiting;
  assert.equal(wait.kind, "paths");
  assert.deepEqual(wait.paths, ["held"]);
  assert.ok(Math.abs(Date.now() - wait.since) < 10000, "since must be a current timestamp");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await waitMark(b, "paths", ["held"]);
  assert.equal((await rowOf(b)).waiting.since, wait.since);
  await run("wait-clear", b);
  assert.equal((await rowOf(b)).waiting, undefined);
  await run("leave", b);
});

test("a successful claim removes the wait", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", a, ["held"]);
  await waitMark(b, "paths", ["held"]);
  assert.equal((await run("claim", b, ["held"])).status, "conflict");
  assert.ok((await rowOf(b)).waiting, "a refused claim keeps the wait");
  await run("release", a);
  assert.equal((await run("claim", b, ["held"])).status, "acquired");
  assert.equal((await rowOf(b)).waiting, undefined);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("a granted exclusivity request removes the wait", async () => {
  await run("parallel", a);
  await waitMark(a, "exclusive");
  assert.equal((await rowOf(a)).waiting.kind, "exclusive");
  assert.equal(
    (await change(redis, key, "exclusive", a, [], 600000, "r", { mode: "work", reason: "Rework" })).status,
    "exclusive",
  );
  assert.equal((await rowOf(a)).waiting, undefined);
  await change(redis, key, "share", a, [], 600000, "r");
  await run("leave", a);
});

test("a wait mark changes neither admission nor paths nor the lease", async () => {
  await run("parallel", b);
  await waitMark(b, "project");
  const row = await rowOf(b);
  assert.equal(row.state, "active");
  assert.deepEqual(Object.keys(row.paths), []);
  assert.deepEqual(row.waiting.paths, undefined);
  assert.ok((await redis.call("HPTTL", key, "FIELDS", 1, b.id))[0] > 0);
  await run("leave", b);
});

test("a wait mark without membership is lost", async () => {
  const stranger = { id: "session-stranger", token: "none", label: "Stranger" };
  assert.equal((await waitMark(stranger, "paths", ["held"])).status, "lost");
  assert.equal(await rowOf(stranger), null);
});

test("sweep removes another session's row, never the caller's, and creates no row", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", b, ["held"]);
  const gone = await change(redis, key, "sweep", a, [], 600000, b.id);
  assert.equal(gone.status, "ok");
  assert.equal(gone.owner, b.id);
  assert.equal(gone.label, b.label);
  assert.deepEqual(
    (await run("who", a)).sessions.map((s) => s.id),
    [a.id],
  );
  assert.equal((await run("claim", a, ["held"])).status, "acquired");
  assert.equal((await change(redis, key, "sweep", a, [], 600000, a.id)).status, "lost");
  assert.equal((await change(redis, key, "sweep", a, [], 600000, "nobody")).status, "lost");
  const stranger = { id: "session-stranger", token: "none", label: "Stranger" };
  assert.equal((await change(redis, key, "sweep", stranger, [], 600000, b.id)).status, "lost");
  assert.equal(
    (await run("who", a)).sessions.find((s) => s.id === stranger.id),
    undefined,
  );
  await run("leave", a);
});

const treeA = inTree("tree-a");
const treeB = inTree("tree-b");
const clean = (...owners) => Promise.all(owners.map((o) => run("leave", o)));

test("a work policy gates only sessions in the holder's working tree", async () => {
  const peerA = { ...a, id: "peer-a", token: "peer-a", label: "Tree A peer" };
  const guestB = { ...a, id: "guest-b", token: "guest-b", label: "Tree B newcomer" };
  const guestA = { ...a, id: "guest-a", token: "guest-a", label: "Tree A newcomer" };
  await treeA("parallel", a);
  await treeB("parallel", b);
  assert.equal((await vetoIn("tree-a", a)).status, "exclusive");
  assert.equal((await treeA("claim", a, ["held-a"])).status, "acquired");
  assert.equal((await treeB("claim", b, ["held-b"])).status, "acquired");
  assert.equal((await treeA("join", peerA)).status, "read-only");
  assert.equal((await treeA("claim", peerA, ["other"])).status, "read-only");
  await treeB("leave", b);
  assert.equal((await treeB("join", guestB)).status, "active");
  assert.equal((await treeA("join", guestA)).status, "read-only");
  await clean(a, b, peerA, guestB, guestA);
});

test("in-flight work and a kept build slot in another tree do not drain an exclusivity request", async () => {
  const peerA = { ...a, id: "peer-a", token: "peer-a", label: "Tree A peer" };
  await treeA("parallel", a);
  await treeB("parallel", b);
  await treeA("parallel", peerA);
  await treeB("claim", b, ["build:checkout@tree-b"]);
  await stageIn("tree-b", b, "edit", ["busy"]);
  assert.equal((await vetoIn("tree-a", a, "r1")).status, "exclusive");
  assert.equal((await treeA("who", a)).owner, undefined);
  await shareIn("tree-a", a, "r1");
  await treeA("claim", peerA, ["build:checkout@tree-a"]);
  const slot = await vetoIn("tree-a", a, "r2");
  assert.deepEqual([slot.status, slot.owner, slot.label], ["pending", peerA.id, peerA.label]);
  assert.equal((await treeA("who", a)).owner, peerA.id);
  await treeA("release", peerA, ["build:checkout@tree-a"]);
  assert.equal((await vetoIn("tree-a", a, "r2")).status, "exclusive");
  await shareIn("tree-a", a, "r2");
  await stageIn("tree-a", peerA, "edit", ["busy-a"]);
  assert.equal((await vetoIn("tree-a", a, "r3")).status, "pending");
  await clean(a, b, peerA);
});

test("the build slot is one resource per working tree", async () => {
  const peerA = { ...a, id: "peer-a", token: "peer-a", label: "Tree A peer" };
  assert.equal(buildKey(""), "build:checkout");
  assert.equal(buildKey("tree-a"), "build:checkout@tree-a");
  await treeA("parallel", a);
  await treeB("parallel", b);
  await treeA("parallel", peerA);
  await treeA("claim", a, ["build:checkout@tree-a"]);
  assert.equal((await stageIn("tree-b", b, "build", ["build:checkout@tree-b"])).status, "acquired");
  const blocked = await stageIn("tree-a", peerA, "build", ["build:checkout@tree-a"]);
  assert.deepEqual([blocked.status, blocked.owner, blocked.path], ["conflict", a.id, "build:checkout@tree-a"]);
  await treeA("release", a);
  await treeA("leave", peerA);
  assert.equal((await vetoIn("tree-a", a, "request", "stable-build")).status, "exclusive");
  const granted = await treeRow(a);
  assert.deepEqual(Object.keys(granted.kept), ["build:checkout@tree-a"]);
  assert.deepEqual(granted.paths, ["build:checkout@tree-a"]);
  assert.deepEqual(granted.keptOrder, ["build:checkout@tree-a"]);
  await clean(a, b);
  await run("parallel", a);
  assert.equal((await veto(a, "stable-build")).status, "exclusive");
  assert.deepEqual((await treeRow(a)).paths, ["build:checkout"]);
  await clean(a);
});

test("a project probe sees only the caller's working tree", async () => {
  const peerA = { ...a, id: "peer-a", token: "peer-a", label: "Tree A peer" };
  await treeA("parallel", a);
  await treeB("parallel", b);
  assert.equal((await treeA("project-probe", a)).status, "ok");
  assert.equal((await vetoIn("tree-b", b)).status, "exclusive");
  const unblocked = await treeA("project-probe", a);
  assert.equal(unblocked.status, "ok", "a policy in another tree must not make the caller read-only");
  await treeA("parallel", peerA);
  const waiting = await treeA("project-probe", a);
  assert.deepEqual([waiting.status, waiting.owner, waiting.label], ["waiting", peerA.id, peerA.label]);
  assert.equal((await vetoIn("tree-a", peerA)).status, "exclusive");
  const readOnly = await treeA("project-probe", a);
  assert.deepEqual([readOnly.status, readOnly.owner, readOnly.label], ["read-only", peerA.id, peerA.label]);
  await clean(a, b, peerA);
});

test("who shows a policy only in the holder's tree and carries the merge turn from any tree", async () => {
  await treeA("parallel", a);
  await treeB("parallel", b);
  assert.equal((await vetoIn("tree-a", a)).status, "exclusive");
  const fromA = (await treeA("who", a)).sessions;
  assert.equal(fromA.find((s) => s.id === a.id).policy.scope, "worktree");
  assert.equal(fromA.find((s) => s.id === b.id).policy, undefined);
  const fromB = (await treeB("who", b)).sessions;
  assert.equal(fromB.find((s) => s.id === a.id).policy, undefined);
  assert.equal(fromB.find((s) => s.id === b.id).policy, undefined);
  assert.equal((await turnIn("tree-a", a, "Release 1.2")).status, "ok");
  const holder = (await treeB("who", b)).sessions.find((s) => s.id === a.id);
  assert.equal(holder.turn.reason, "Release 1.2");
  assert.ok(Number.isInteger(holder.turn.since) && holder.turn.since > 0);
  assert.equal((await treeB("who", b)).sessions.find((s) => s.id === b.id).turn, undefined);
  await clean(a, b);
});

test("one session per project holds the merge turn until release, leave, expiry or sweep", async () => {
  const stranger = { ...a, id: "stranger", token: "none", label: "Stranger" };
  assert.equal((await turnIn("tree-b", stranger, "Release")).status, "lost");
  assert.equal(await treeRow(stranger), null);
  await treeA("parallel", a);
  await treeB("parallel", b);
  const taken = await turnIn("tree-a", a, "Release 1.2");
  assert.equal(taken.status, "ok");
  assert.ok(Number.isInteger(taken.since) && taken.since > 0, `since=${taken.since}`);
  const refused = await turnIn("tree-b", b, "Release 1.3");
  assert.deepEqual(
    [refused.status, refused.owner, refused.label, refused.reason, refused.since],
    ["conflict", a.id, a.label, "Release 1.2", taken.since],
  );
  const again = await turnIn("tree-a", a, "Another reason");
  assert.equal(again.status, "ok");
  assert.equal(again.since, taken.since);
  assert.equal((await treeRow(a)).turn.reason, "Release 1.2");
  assert.equal((await releaseTurnIn("tree-a", a)).status, "released");
  assert.equal((await treeRow(a)).turn, undefined);
  assert.equal((await releaseTurnIn("tree-a", a)).status, "lost");
  assert.equal((await turnIn("tree-b", b, "Release 1.3")).status, "ok");
  await treeB("leave", b);
  assert.equal((await turnIn("tree-a", a, "Release 1.4")).status, "ok");
  assert.equal((await releaseTurnIn("tree-a", a)).status, "released");
  assert.equal((await turnIn("tree-a", a, "Release 1.5", 25)).status, "ok");
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(await treeRow(a), null);
  await treeB("parallel", b);
  assert.equal((await turnIn("tree-b", b, "Release 1.6")).status, "ok");
  await treeA("parallel", a);
  assert.equal((await turnIn("tree-a", a, "Release 1.7")).status, "conflict");
  assert.equal((await releaseTurnIn("tree-b", b)).status, "released");
  assert.equal((await turnIn("tree-a", a, "Release 1.7")).status, "ok");
  assert.equal((await change(redis, key, "sweep", b, [], 600000, a.id)).status, "ok");
  assert.equal((await turnIn("tree-b", b, "Release 1.8")).status, "ok");
  assert.equal((await releaseTurnIn("tree-b", b)).status, "released");
  const waiter = { ...a, id: "waiter", token: "waiter", label: "Waiter" };
  assert.equal((await treeB("join", waiter)).status, "waiting");
  assert.equal((await turnIn("tree-b", waiter, "Too early")).status, "waiting");
  assert.equal((await treeRow(waiter)).turn, undefined);
  assert.equal(
    (await change(redis, key, "wait-mark", waiter, [], 600000, "merge", undefined, "", "tree-b")).status,
    "waiting",
  );
  const wait = (await treeA("who", a)).sessions.find((s) => s.id === waiter.id).waiting;
  assert.equal(wait.kind, "merge");
  await clean(b, waiter);
});

test("turn-check verifies the caller's turn without writing a row", async () => {
  const checkIn = (tree, owner) => change(redis, key, "turn-check", owner, [], 600000, "", undefined, "", tree);
  assert.equal((await checkIn("tree-a", a)).status, "lost");
  assert.equal(await treeRow(a), null, "a lost check must not create a row");
  await treeA("parallel", a);
  assert.equal((await checkIn("tree-a", a)).status, "lost");
  const taken = await turnIn("tree-a", a, "Release 1.2");
  const held = await checkIn("tree-a", a);
  assert.deepEqual([held.status, held.reason, held.since], ["ok", "Release 1.2", taken.since]);
  assert.equal((await releaseTurnIn("tree-a", a)).status, "released");
  assert.equal((await checkIn("tree-a", a)).status, "lost");
  assert.equal((await treeRow(a)).turn, undefined);
  await clean(a);
});

test("relocate moves a row to another tree, keeping the turn and the status report", async () => {
  const stranger = { ...a, id: "stranger", token: "none", label: "Stranger" };
  const peerA = { ...a, id: "peer-a", token: "peer-a", label: "Tree A peer" };
  assert.equal((await relocateIn("tree-b", stranger)).status, "lost");
  await treeA("parallel", a);
  assert.equal((await vetoIn("tree-a", a)).status, "exclusive");
  await treeA("claim", a, ["kept-file"]);
  await stageIn("tree-a", a, "edit", ["busy"]);
  assert.equal(
    (await change(redis, key, "status", a, [], 600000, JSON.stringify({ text: "Merging" }))).status,
    "ok",
  );
  assert.equal((await turnIn("tree-a", a, "Release 1.2")).status, "ok");
  assert.equal(
    (await change(redis, key, "wait-mark", a, [], 600000, "merge", undefined, "", "tree-a")).status,
    "waiting",
  );
  assert.equal((await relocateIn("tree-b", a)).status, "ok");
  const row = await treeRow(a);
  assert.equal(row.tree, "tree-b");
  assert.deepEqual(Object.keys(row.paths), []);
  assert.deepEqual(Object.keys(row.kept), []);
  assert.deepEqual(Object.keys(row.keptOrder), []);
  assert.deepEqual(row.pending, {});
  assert.equal(row.policy, undefined);
  assert.equal(row.waiting, undefined);
  assert.equal(row.projectWaitUntil, undefined);
  assert.equal(row.turn.reason, "Release 1.2");
  assert.equal(row.reportedStatus.text, "Merging");
  assert.equal(row.state, "active");
  await treeB("parallel", b);
  await treeA("parallel", peerA);
  const guest = { ...a, id: "guest", token: "g", label: "Guest" };
  assert.equal((await treeA("parallel", guest)).status, "active");
  assert.equal((await vetoIn("tree-b", a)).status, "exclusive");
  assert.equal((await treeB("claim", b, ["x"])).status, "read-only");
  await clean(a, b, peerA, guest);
});
