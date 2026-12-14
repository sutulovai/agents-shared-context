import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { Redis } from "ioredis";
import { change } from "../dist/store.js";

let redis;
const key = `asc-test:${randomUUID()}`;
const a = { id: "session-a", token: "first", label: "Rename method" };
const b = { id: "session-b", token: "second", label: "Test method" };
const run = (op, owner, paths = [], ttl = 600000, project = key) => change(redis, project, op, owner, paths, ttl);
const call = (op, owner, id, files = []) => change(redis, key, op, owner, files, 600000, id);
const veto = (owner, mode = "work", ttl = 600000) =>
  change(redis, key, "exclusive", owner, [], ttl, "request", { mode, reason: "Release verification" });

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
