import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { before, after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Redis } from "ioredis";
import plugin from "../dist/index.js";
import { locate } from "../dist/resources.js";
import { change } from "../dist/store.js";

let redis;
const key = `asc-test-extra:${randomUUID()}`;
const a = { id: "session-a", token: "first", label: "Alpha" };
const b = { id: "session-b", token: "second", label: "Beta" };
const c = { id: "session-c", token: "third", label: "Gamma" };
const run = (op, owner, paths = [], ttl = 600000) => change(redis, key, op, owner, paths, ttl);
const call = (op, owner, id, files = []) => change(redis, key, op, owner, files, 600000, id);
const veto = (owner, mode = "work") =>
  change(redis, key, "exclusive", owner, [], 600000, "request", { mode, reason: "Adversarial checks" });
const waitMark = (owner, kind, paths = []) => change(redis, key, "wait-mark", owner, paths, 600000, kind);
const rowOf = async (owner) => JSON.parse(await redis.hget(key, owner.id));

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

test("release works while another session holds a pending exclusivity gate", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", b, ["bkept"]);
  await call("stage", b, "edit", ["bwork"]);
  assert.equal((await veto(a)).status, "pending");
  assert.equal((await run("claim", b, ["another"])).status, "read-only");
  const reply = await run("release", b, ["bkept"]);
  assert.equal(reply.status, "released");
  assert.equal(reply.released, 1);
  assert.deepEqual((await run("who", b)).sessions.find((s) => s.id === b.id).paths, ["bwork"]);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("release by the exclusivity holder frees paths and keeps the grant", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("claim", a, ["held"]);
  assert.equal((await veto(a)).status, "exclusive");
  const reply = await run("release", a, ["held"]);
  assert.equal(reply.status, "released");
  assert.equal(reply.released, 1);
  assert.equal((await rowOf(a)).policy?.phase, "exclusive");
  assert.equal((await run("claim", b, ["held"])).status, "read-only");
  await change(redis, key, "share", a, [], 600000, "request");
  assert.equal((await run("claim", b, ["held"])).status, "acquired");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("a wait mark on a waiting session does not change its admission state", async () => {
  await run("parallel", a);
  assert.equal((await run("join", b)).status, "waiting");
  await waitMark(b, "paths", ["wanted"]);
  const row = await rowOf(b);
  assert.equal(row.state, "waiting");
  assert.equal(row.waiting?.kind, "paths");
  assert.deepEqual(Object.keys(row.paths), []);
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("an oversized wait mark is refused without writing", async () => {
  await run("parallel", a);
  await assert.rejects(
    waitMark(
      a,
      "paths",
      Array.from({ length: 300 }, (_, i) => `p${i}`),
    ),
    RangeError,
  );
  assert.equal((await rowOf(a)).waiting, undefined);
  await assert.rejects(waitMark(a, "paths", ["x".repeat(5000)]), RangeError);
  const row = await rowOf(a);
  assert.equal(row.waiting, undefined);
  assert.equal(row.state, "active");
  await run("leave", a);
});

test("after a full release 300 more claims still work and eviction holds at 256", async () => {
  await run("parallel", a);
  await run("parallel", b);
  const names = (round) => Array.from({ length: 300 }, (_, i) => `${round}-${i}`);
  const rounds = ["r1", "r2"];
  for (const round of rounds) {
    const replies = [];
    for (let i = 0; i < 3; i++) replies.push(await run("claim", a, names(round).slice(i * 100, i * 100 + 100)));
    assert.deepEqual(
      replies.map((r) => r.status),
      ["acquired", "acquired", "acquired"],
    );
    const row = await rowOf(a);
    assert.equal(row.paths.length, 256, `round ${round} must evict down to 256`);
    assert.ok(!row.paths.includes(`${round}-0`), `round ${round} must evict the oldest claim`);
    assert.ok(row.paths.includes(`${round}-299`), `round ${round} must keep the newest claim`);
    if (round === "r1") {
      assert.equal((await run("release", a)).released, 256);
      assert.deepEqual(Object.keys((await rowOf(a)).paths), []);
    }
  }
  assert.equal((await run("claim", b, ["free"]))?.status, "acquired");
  await Promise.all([a, b].map((o) => run("leave", o)));
});

test("two waiters on one released path: exactly one acquires, the loser keeps waiting", async () => {
  await run("parallel", a);
  await run("parallel", b);
  await run("parallel", c);
  await run("claim", a, ["hot"]);
  await waitMark(b, "paths", ["hot"]);
  await waitMark(c, "paths", ["hot"]);
  await run("release", a);
  const [rb, rc] = await Promise.all([run("claim", b, ["hot"]), run("claim", c, ["hot"])]);
  assert.deepEqual([rb.status, rc.status].sort(), ["acquired", "conflict"]);
  const loser = rb.status === "conflict" ? b : c;
  const winner = rb.status === "conflict" ? c : b;
  assert.equal((await rowOf(loser)).waiting?.kind, "paths");
  assert.equal((await rowOf(winner)).waiting, undefined);
  await Promise.all([a, b, c].map((o) => run("leave", o)));
});

const scratchBase = "/private/var/folders/vs/00xzgv9d7nl7b4jz5v51t8sc0000gn/T/opencode/asc-wait-extra";

async function fixture(t, options = {}) {
  await mkdir(scratchBase, { recursive: true });
  const directory = await mkdtemp(path.join(scratchBase, "asc-child-"));
  execFileSync("git", ["init", "--quiet", directory]);
  let feed;
  const events = new ReadableStream({
    start(controller) {
      feed = controller;
    },
  });
  const upstreamPort = Number(new URL(process.env.REDIS_URL ?? "redis://127.0.0.1:6379").port || 6379);
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    client.on("error", () => client.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("data", (data) => upstream.write(data));
    upstream.on("data", (data) => client.write(data));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const hooks = new Map(),
    tools = new Map(),
    commands = new Map();
  const instructions = [];
  const clock = {};
  const hook = async (key, fn) => {
    hooks.set(key, fn);
  };
  const ctx = {
    options: { managed: false, port: proxy.address().port, ...options },
    session: {
      hook,
      get: async ({ sessionID }) => ({
        id: sessionID,
        title: options.titles?.[sessionID] ?? sessionID,
        location: { directory },
        time: clock[sessionID] ?? { busy: Date.now() },
        ...(sessionID === "child" ? { parentID: "parent" } : {}),
      }),
      instructions: {
        entry: {
          put: async (entry) => instructions.push({ ...entry, action: "put" }),
          remove: async (entry) => instructions.push({ ...entry, action: "remove" }),
        },
      },
      prompt: async () => {},
    },
    permission: { hook },
    tool: { hook, transform: async (fn) => fn({ add: (t) => tools.set(t.name, t) }) },
    command: { transform: async (fn) => fn({ add: (c) => commands.set(c.name, c) }) },
    event: {
      subscribe: async function* ({ signal }) {
        signal.addEventListener("abort", () => feed.close(), { once: true });
        for await (const { event, handled } of events) {
          yield event;
          handled();
        }
      },
    },
  };
  const cleanup = await plugin.setup(ctx);
  const client = new Redis(upstreamPort, "127.0.0.1");
  let cleaned;
  const unload = () => (cleaned ??= cleanup());
  t.after(async () => {
    try {
      await unload();
    } finally {
      client.disconnect();
      proxy.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const turn = async (sessionID) => {
    const event = { sessionID, tools: { patch: {}, coord_who: {}, coord_status: {} }, system: [] };
    await hooks.get("context")(event);
    return event;
  };
  return {
    tools,
    commands,
    hooks,
    turn,
    feed,
    clock,
    directory,
    client,
    instructions,
    cleanup: unload,
    project: (await locate(directory)).project,
  };
}

const invoke = (tools, name, id, input = {}, signal = new AbortController().signal) =>
  tools.get(name).execute(input, { sessionID: id, signal });

test("coord_who reads a legacy waiting record with an empty paths object", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await client.hset(
    project,
    "legacy",
    JSON.stringify({
      token: "t",
      state: "active",
      label: "Legacy",
      kept: {},
      pending: {},
      paths: [],
      waiting: { kind: "paths", paths: {}, since: 123 },
    }),
  );
  await client.call("HPEXPIRE", project, "300000", "FIELDS", "1", "legacy");
  const reply = await invoke(tools, "coord_who", "parent");
  assert.match(reply.content, /Legacy \(legacy\) has waited \d+s for the project\./);
});

test("a released holder resolves a blocked waiting claim and names the holder in progress", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const progress = [];
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const task = tools
    .get("coord_claim")
    .execute(
      { paths: ["held.txt"], wait: true },
      { sessionID: "child", signal: ctl.signal, progress: async (update) => progress.push(update) },
    );
  task.catch(() => {});
  const waitRow = async () => JSON.parse(await client.hget(project, "child")).waiting;
  for (let i = 0; i < 200 && !(await waitRow()); i++) await delay(10);
  for (let i = 0; i < 200 && !progress.length; i++) await delay(10);
  assert.equal((await waitRow())?.kind, "paths");
  assert.ok(progress.length, "A blocked claim must publish progress");
  assert.match(progress[0].title, /Waiting for session parent \(/);
  await invoke(tools, "coord_release", "parent");
  assert.match((await task).content, /^Reserved held\.txt$/);
  assert.equal(await waitRow(), undefined);
});

test("coord_release ignores another session's path and refuses a directory", async (t) => {
  const { tools, turn, client, project, directory } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["one.txt"] });
  const foreign = await invoke(tools, "coord_release", "child", { paths: ["one.txt"] });
  assert.match(foreign.content, /^Released 0 path\(s\)\. None of them is reserved for this session now\.$/);
  assert.deepEqual(
    JSON.parse(await client.hget(project, "parent")).paths.map((f) => f.slice(5, f.lastIndexOf("@"))),
    ["one.txt"],
  );
  await mkdir(path.join(directory, "subdir"), { recursive: true });
  await assert.rejects(
    invoke(tools, "coord_release", "child", { paths: ["subdir"] }),
    /Claim individual files; a directory is not reserved: subdir/,
  );
  assert.deepEqual(Object.keys(JSON.parse(await client.hget(project, "child")).paths), []);
  assert.deepEqual(
    JSON.parse(await client.hget(project, "parent")).paths.map((f) => f.slice(5, f.lastIndexOf("@"))),
    ["one.txt"],
  );
});

test("coord_who never lists the calling session itself among waiters", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const task = invoke(tools, "coord_claim", "child", { paths: ["held.txt"], wait: true }, ctl.signal);
  task.catch(() => {});
  const waitRow = async () => JSON.parse(await client.hget(project, "child")).waiting;
  for (let i = 0; i < 200 && !(await waitRow()); i++) await delay(10);
  assert.match(
    (await invoke(tools, "coord_who", "parent")).content,
    /child \(child\) has waited \d+s for held\.txt/,
  );
  const self = (await invoke(tools, "coord_who", "child")).content;
  assert.deepEqual(
    JSON.parse(self).map((s) => s.id),
    ["parent"],
  );
  assert.doesNotMatch(self, /has waited/);
});

test("after the exclusivity deadline the same session can request exclusivity again", async (t) => {
  const { tools, hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await hooks.get("evaluate")({
    action: "edit",
    sessionID: "child",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  });
  const task = invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Rework" });
  task.catch(() => {});
  const policy = async () => JSON.parse(await client.hget(project, "parent")).policy;
  for (let i = 0; i < 200 && (await policy())?.phase !== "pending"; i++) await delay(10);
  assert.equal((await policy())?.phase, "pending");
  const real = Date.now();
  const mocked = t.mock.method(Date, "now", () => real + 300001);
  const reply = await Promise.race([task, delay(5000, null)]);
  mocked.mock.restore();
  assert.ok(reply, "The pending request did not end at its deadline");
  assert.match(reply.content, /^Exclusivity request cancelled after 5 minutes: /);
  assert.equal(await policy(), undefined);
  await hooks.get("execute.after")({
    tool: "edit",
    sessionID: "child",
    messageID: "m",
    id: "c1",
    status: "completed",
    result: { content: "ok" },
  });
  const second = await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Second attempt" });
  assert.match(second.content, /^Exclusive in this working tree/);
  assert.doesNotMatch(second.content, /already requested/);
  assert.doesNotMatch(second.content, /cancelled after 5 minutes/);
  assert.equal((await policy())?.phase, "exclusive");
});

test("coord_who reports a peer whose wait record has no usable start time without NaN", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("peer");
  const row = JSON.parse(await client.hget(project, "peer"));
  row.waiting = { kind: "paths", since: "not-a-time" };
  await client.hset(project, "peer", JSON.stringify(row));
  await client.call("HPEXPIRE", project, "600000", "FIELDS", "1", "peer");
  const reply = await invoke(tools, "coord_who", "parent");
  assert.match(reply.content, /peer \([A-Za-z0-9]{3,6}\) has waited 0s for /);
  assert.doesNotMatch(reply.content, /NaN/);
});

test("a waiting merge-turn request names the holder in progress, cancels with its status, and takes a released turn", async (t) => {
  const { tools, turn, client, project } = await fixture(t, { titles: { parent: "Reworking auth" } });
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_merge_turn", "parent", { reason: "Release 1.2" });
  const waitRow = async () => JSON.parse(await client.hget(project, "child")).waiting;
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const first = tools
    .get("coord_merge_turn")
    .execute(
      { reason: "Release 1.3", wait: true },
      { sessionID: "child", signal: ctl.signal, progress: async (update) => progress.push(update) },
    );
  first.catch(() => {});
  for (let i = 0; i < 200 && !(await waitRow()); i++) await delay(10);
  assert.equal((await waitRow())?.kind, "merge");
  for (let i = 0; i < 200 && !progress.length; i++) await delay(10);
  assert.equal(progress[0]?.title, "Waiting for session Reworking auth (parent). Stop the tool to cancel.");
  assert.match(
    (await invoke(tools, "coord_who", "parent")).content,
    /child \(child\) has waited \d+s for the project merge turn\./,
  );
  ctl.abort();
  assert.match(
    (await first).content,
    /^Merge turn request cancelled\. Last status: Merge turn held by Reworking auth \(parent\) for \d+s \(Release 1\.2\)\.$/,
  );
  for (let i = 0; i < 100 && (await waitRow()); i++) await delay(10);
  assert.equal(await waitRow(), undefined);
  const second = tools
    .get("coord_merge_turn")
    .execute(
      { reason: "Release 1.3", wait: true },
      { sessionID: "child", signal: new AbortController().signal, progress: async () => {} },
    );
  second.catch(() => {});
  for (let i = 0; i < 200 && (await waitRow())?.kind !== "merge"; i++) await delay(10);
  assert.equal((await waitRow())?.kind, "merge");
  assert.equal(
    (await invoke(tools, "coord_merge_turn", "parent", { release: true })).content,
    "Merge turn released.",
  );
  assert.match(
    (await second).content,
    /^Merge turn held by this session for \d+s \(Release 1\.3\)\. It blocks only other merge-turn requests; edits and builds in any working tree are not blocked\. Release it with coord_merge_turn release when the merge ends\.$/,
  );
  for (let i = 0; i < 100 && (await waitRow()); i++) await delay(10);
  assert.equal(await waitRow(), undefined);
});
