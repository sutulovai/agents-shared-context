import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Redis } from "ioredis";
import plugin, { blockOn } from "../dist/index.js";
import { locate } from "../dist/resources.js";
import { change } from "../dist/store.js";

async function fixture(t, options = {}, existingDirectory) {
  const directory = existingDirectory ?? (await mkdtemp(path.join(os.tmpdir(), "asc-child-")));
  if (!existingDirectory) execFileSync("git", ["init", "--quiet", directory]);
  let feed;
  const events = new ReadableStream({
    start(controller) {
      feed = controller;
    },
  });
  const upstreamPort = Number(new URL(process.env.REDIS_URL ?? "redis://127.0.0.1:6379").port || 6379);
  let online = true;
  let dropStage = false;
  let holdOperation;
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    if (!online) return client.destroy();
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    let discardReply = false;
    client.on("error", () => client.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("data", (data) => {
      if (holdOperation && data.includes(Buffer.from(`\r\n${holdOperation.name}\r\n`))) {
        const held = holdOperation;
        holdOperation = undefined;
        held.seen();
        held.release.then(() => upstream.write(data));
        return;
      }
      if (dropStage && data.includes(Buffer.from("\r\nstage\r\n"))) {
        dropStage = false;
        discardReply = true;
        upstream.write(data);
      } else upstream.write(data);
    });
    upstream.on("data", (data) => {
      if (discardReply) client.destroy();
      else client.write(data);
    });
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
      get: async ({ sessionID }) => {
        if (clock[sessionID] === "unavailable") throw new Error("Host unavailable");
        return {
          id: sessionID,
          title: options.titles?.[sessionID] ?? sessionID,
          location: { directory },
          time: clock[sessionID] ?? { busy: Date.now() },
          ...(sessionID === "child" ? { parentID: "parent" } : {}),
        };
      },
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
    const event = {
      sessionID,
      tools: { patch: {}, read: {}, grep: {}, coord_who: {}, coord_wait: {}, coord_status: {} },
      system: [],
    };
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
    setOnline: (value) => {
      online = value;
      if (!value) for (const socket of sockets) socket.destroy();
    },
    dropStage: () => (dropStage = true),
    hold: (name) => {
      let seen;
      let release;
      const observed = new Promise((resolve) => (seen = resolve));
      const released = new Promise((resolve) => (release = resolve));
      holdOperation = { name, seen, release: released };
      return { observed, release };
    },
  };
}

const invoke = (tools, name, id, input = {}, signal = new AbortController().signal) =>
  tools.get(name).execute(input, { sessionID: id, signal });

test("active peers get rate-limited status reminders without seeing peer text in their prompts", async (t) => {
  const { tools, turn, client, project, setOnline } = await fixture(t);
  const reminder = /call coord_status/i;
  const system = async (id) => (await turn(id)).system.map((entry) => entry.text).join("\n");
  assert.doesNotMatch(await system("parent"), reminder);
  assert.match(await system("child"), reminder);
  assert.doesNotMatch(await system("child"), reminder);
  await assert.rejects(async () => invoke(tools, "coord_status", "child", { text: "   " }), /status text/i);
  await assert.rejects(
    async () => invoke(tools, "coord_status", "child", { text: "x".repeat(241) }),
    /status text/i,
  );
  assert.match(
    (await invoke(tools, "coord_status", "child", { text: "  Peer-only contract note  ", reference: "#42" }))
      .content,
    /status updated/i,
  );
  assert.doesNotMatch(await system("child"), reminder);
  assert.doesNotMatch(await system("parent"), /Peer-only contract note/);
  const discover = async () =>
    JSON.parse((await invoke(tools, "coord_who", "parent")).content).find((s) => s.id === "child");
  assert.equal((await discover()).reportedStatus.text, "Peer-only contract note");
  const row = JSON.parse(await client.hget(project, "child"));
  row.reportedStatus.updatedAt -= 600001;
  await client.hset(project, "child", JSON.stringify(row));
  await client.call("HPEXPIRE", project, "600000", "FIELDS", 1, "child");
  t.mock.method(Date, "now", () => row.reportedStatus.updatedAt + 1200002);
  assert.equal((await discover()).reportedStatus.stale, true);
  assert.match(await system("child"), reminder);
  assert.doesNotMatch(await system("child"), reminder);
  setOnline(false);
  const offline = await invoke(tools, "coord_status", "child", { text: "Offline" });
  assert.match(offline.content, /unavailable/i);
  assert.doesNotMatch(offline.content, /status updated/i);
});
test("a child runs without another join prompt but cannot take its parent's reservation", async (t) => {
  const { tools, hooks, turn, feed } = await fixture(t);
  await turn("parent");
  const held = await tools.get("coord_claim").execute({ paths: ["owned.txt"] }, { sessionID: "parent" });
  assert.match(held.content, /Reserved/);
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  assert.ok((await turn("child")).tools.patch);
  const edit = { action: "edit", sessionID: "child", resources: ["owned.txt"], effect: "ask" };
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "deny");
  assert.match(edit.message, /parent/);
  edit.effect = "ask";
  edit.resources = ["other.txt"];
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "ask", "Coordination must not promote an existing approval prompt to allow");
  const observer = await turn("observer");
  assert.ok(observer.tools.patch, "Default parallel admission leaves edit tools available");
  assert.ok(observer.tools.coord_who);
});

test("cancelling a draining veto preserves the in-flight edit; a later exclusive owner alone can reopen sharing", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  await turn("child");
  const shell = {
    tool: "shell",
    input: { command: "git status" },
    id: "call",
    messageID: "msg",
    sessionID: "child",
  };
  await hooks.get("evaluate")({
    action: "edit",
    sessionID: "child",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  });
  const ctl = new AbortController();
  const invoke = (name, id, input = {}, signal = new AbortController().signal) =>
    tools.get(name).execute(input, { sessionID: id, signal });
  const task = invoke("coord_exclusive", "parent", { mode: "work", reason: "Apply migration" }, ctl.signal);
  const who = async () => (await invoke("coord_who", "child")).content;
  for (let i = 0; i < 50 && !(await who()).includes('"phase":"pending"'); i++) await delay(10);
  assert.ok((await who()).includes('"phase":"pending"'));
  ctl.abort();
  await assert.rejects(task, { name: "AbortError" });
  assert.ok(JSON.parse(await who()).every((s) => !s.policy));
  await hooks.get("execute.after")({
    tool: "edit",
    sessionID: "child",
    messageID: "m",
    id: "c1",
    status: "completed",
    result: { content: "ok" },
  });
  assert.match(
    (await invoke("coord_exclusive", "parent", { mode: "work", reason: "Apply migration" })).content,
    /exclusive/,
  );
  await invoke("coord_share", "child");
  await assert.rejects(hooks.get("execute.before")(shell), /Read-only/);
  await invoke("coord_share", "parent");
  await hooks.get("execute.before")(shell);
});

test("a reloaded session abandons its recorded in-flight calls and is granted exclusivity", async (t) => {
  const a = await fixture(t);
  await a.turn("parent");
  await a.hooks.get("evaluate")({
    action: "edit",
    sessionID: "parent",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m1", id: "c1" },
  });
  a.setOnline(false);
  await a.cleanup();
  const row = JSON.parse(await a.client.hget(a.project, "parent"));
  assert.ok(Object.keys(row.pending).length, "stage must be recorded while offline");
  const b = await fixture(t, {}, a.directory);
  await b.turn("parent");
  const after = JSON.parse(await b.client.hget(b.project, "parent"));
  assert.notEqual(after.token, row.token);
  assert.deepEqual(after.pending, {});
  assert.match(
    (await invoke(b.tools, "coord_exclusive", "parent", { mode: "work", reason: "After reload" })).content,
    /^Project exclusive/,
  );
});

test("coord_who names the session whose in-flight work holds a pending lock", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  await turn("child");
  await hooks.get("evaluate")({
    action: "edit",
    sessionID: "child",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const task = invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Rework" }, ctl.signal);
  task.catch(() => {});
  const who = async () => (await invoke(tools, "coord_who", "child")).content;
  const named = async () => (await who()).includes("Exclusivity is pending");
  for (let i = 0; i < 100 && !(await named()); i++) await delay(10);
  assert.ok(await named(), "coord_who must name the session holding the pending lock");
  assert.match(await who(), /Exclusivity is pending: child \(child\) still has unfinished tracked work\./);
  ctl.abort();
  await assert.rejects(task, { name: "AbortError" });
});

test("a session's own live call keeps draining its own exclusivity until it settles", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  await hooks.get("evaluate")({
    action: "edit",
    sessionID: "parent",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  });
  const task = invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Rework" });
  task.catch(() => {});
  const who = async () => (await invoke(tools, "coord_who", "parent")).content;
  const selfNamed = async () => (await who()).includes("Exclusivity is pending: parent (parent)");
  for (let i = 0; i < 100 && !(await selfNamed()); i++) await delay(10);
  assert.ok(await selfNamed(), "The session's own in-flight work must name itself as the blocker");
  await hooks.get("execute.after")({
    tool: "edit",
    sessionID: "parent",
    messageID: "m",
    id: "c1",
    status: "completed",
    result: { content: "ok" },
  });
  assert.match((await task).content, /^Project exclusive/);
});

test("slash wait blocks on a claimless peer and reports progress", async (t) => {
  const { tools, commands, turn, feed, clock } = await fixture(t);
  await turn("parent");
  await commands.get("coord-wait").execute({ sessionID: "newcomer", delivery: "append" });
  await turn("newcomer");
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const waiting = tools.get("coord_wait").execute(
    {},
    {
      sessionID: "newcomer",
      signal: ctl.signal,
      progress: async (update) => progress.push(update),
    },
  );
  let settled = false;
  waiting.finally(() => (settled = true)).catch(() => {});
  await delay(200);
  assert.equal(settled, false, "A peer without claims still blocks project wait");
  assert.ok(progress.length, "A blocked wait publishes progress");
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  assert.match((await waiting).content, /Available/);
  await turn("another");
  assert.ok((await turn("newcomer")).tools.patch, "Completed command must not gate unrelated turns");
});

test("coord_wait in a parallel session waits until the blocking claim is released", async (t) => {
  const { tools, hooks, turn, feed, clock, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await tools.get("coord_claim").execute({ paths: ["owned.txt"] }, { sessionID: "parent" });
  const ctl = new AbortController();
  const waiting = tools
    .get("coord_wait")
    .execute({ paths: ["owned.txt"] }, { sessionID: "child", signal: ctl.signal });
  t.after(() => ctl.abort());
  let settled = false;
  waiting.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let i = 0; i < 25 && !settled; i++) await delay(20);
  assert.equal(settled, false, "coord_wait returned while another session still held the file");
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  assert.match((await waiting).content, /not a reservation; re-read and claim files before editing/);
  const child = (await change(client, project, "who", { id: "x", token: "t", label: "x" })).sessions;
  assert.ok(
    child.some((s) => s.id === "child"),
    "Cancelling-free wait must not end membership",
  );
});

test("slash wait keeps newcomers waiting rather than activating them", async (t) => {
  const { tools, commands, turn, client, project } = await fixture(t);
  await turn("parent");
  for (const id of ["first", "second"]) {
    await commands.get("coord-wait").execute({ sessionID: id, delivery: "append" });
    await turn(id);
  }
  const records = await client.hgetall(project);
  assert.equal(JSON.parse(records.first).state, "waiting");
  assert.equal(JSON.parse(records.second).state, "waiting");
  const ctl = new AbortController();
  const calls = ["first", "second"].map((id) =>
    tools.get("coord_wait").execute({}, { sessionID: id, signal: ctl.signal, progress: async () => {} }),
  );
  await delay(100);
  ctl.abort();
  await Promise.all(calls.map((call) => assert.rejects(call, { name: "AbortError" })));
});

test("an idle command without a tool call does not gate the next turn", async (t) => {
  const { commands, turn, feed, clock } = await fixture(t);
  await turn("parent");
  await commands.get("coord-wait").execute({ sessionID: "newcomer", delivery: "append" });
  clock.newcomer = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "newcomer" } }, handled }),
  );
  clock.newcomer = { busy: Date.now() };
  assert.ok((await turn("newcomer")).tools.patch);
});

test("cancelling an old project wait after switching to parallel preserves resumed work", async (t) => {
  const { tools, commands, turn, hooks, client, project } = await fixture(t);
  await turn("parent");
  await commands.get("coord-wait").execute({ sessionID: "newcomer", delivery: "append" });
  await turn("newcomer");
  const ctl = new AbortController();
  const waiting = tools.get("coord_wait").execute(
    {},
    {
      sessionID: "newcomer",
      signal: ctl.signal,
      progress: async () => {},
    },
  );
  await delay(100);
  await commands.get("coord-parallel").execute({ sessionID: "newcomer", delivery: "append" });
  await turn("newcomer");
  assert.match((await invoke(tools, "coord_claim", "newcomer", { paths: ["mine.txt"] })).content, /Reserved/);
  const shell = {
    tool: "shell",
    input: { command: "git status" },
    id: "call",
    messageID: "msg",
    sessionID: "newcomer",
  };
  await hooks.get("execute.before")(shell);
  const before = JSON.parse(await client.hget(project, "newcomer"));
  ctl.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  const after = JSON.parse(await client.hget(project, "newcomer"));
  assert.equal(after.token, before.token);
  assert.deepEqual(after.paths, before.paths);
  assert.deepEqual(after.pending, before.pending);
});

test("cancelling a superseded wait does not clear a newer wait", async (t) => {
  const { tools, commands, turn } = await fixture(t);
  await turn("parent");
  const old = new AbortController();
  const current = new AbortController();
  t.after(() => current.abort());
  await commands.get("coord-wait").execute({ sessionID: "newcomer", delivery: "append" });
  await turn("newcomer");
  const first = tools.get("coord_wait").execute(
    {},
    {
      sessionID: "newcomer",
      signal: old.signal,
      progress: async () => {},
    },
  );
  await delay(100);
  await commands.get("coord-wait").execute({ sessionID: "newcomer", delivery: "append" });
  const second = tools.get("coord_wait").execute(
    {},
    {
      sessionID: "newcomer",
      signal: current.signal,
      progress: async () => {},
    },
  );
  await delay(100);
  old.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.ok(!(await turn("newcomer")).tools.patch, "Newer wait must still gate edits");
  current.abort();
  await assert.rejects(second, { name: "AbortError" });
});

test("cancelling slash wait preserves an active session's claims", async (t) => {
  const { tools, commands, turn, clock, feed, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "child", { paths: ["mine.txt"] });
  await commands.get("coord-wait").execute({ sessionID: "child", delivery: "append" });
  await turn("child");
  const ctl = new AbortController();
  const waiting = tools.get("coord_wait").execute(
    {},
    {
      sessionID: "child",
      signal: ctl.signal,
      progress: async () => {},
    },
  );
  await delay(100);
  ctl.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  const sessions = (await change(client, project, "who", { id: "x", token: "t", label: "x" })).sessions;
  assert.ok(sessions.find((s) => s.id === "child")?.paths.some((p) => p.startsWith("file:mine.txt@")));
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  const observer = { id: "observer", token: "t", label: "Observer" };
  await change(client, project, "parallel", observer);
  const probe = await change(client, project, "project-probe", observer);
  assert.equal(probe.status, "waiting", "the cancelled waiter must block other sessions again");
  assert.equal(probe.owner, "child");
});

test("two established project waiters make progress without losing their claims", async (t) => {
  const { tools, commands, turn, feed, clock, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["parent.txt"] });
  await invoke(tools, "coord_claim", "child", { paths: ["child.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const start = async (id) => {
    await commands.get("coord-wait").execute({ sessionID: id, delivery: "append" });
    return tools
      .get("coord_wait")
      .execute({}, { sessionID: id, signal: ctl.signal, progress: async (v) => progress.push(v) });
  };
  const first = start("parent");
  first.catch(() => {});
  for (let i = 0; i < 100 && !progress.length; i++) await delay(10);
  assert.ok(progress.length, "First waiter must see the active peer");
  const second = start("child");
  second.catch(() => {});
  const winner = await Promise.race([
    first.then(() => "parent"),
    second.then(() => "child"),
    delay(2500, "timeout"),
  ]);
  assert.notEqual(winner, "timeout", "Established waiters must not deadlock each other");
  const completed = winner === "parent" ? first : second;
  assert.equal((await completed).content, "Available: no participant is blocking this project wait. Resume work.");
  const records = (await change(client, project, "who", { id: "x", token: "t", label: "x" })).sessions;
  assert.ok(records.find((p) => p.id === "parent").paths.some((p) => p.startsWith("file:parent.txt@")));
  assert.ok(records.find((p) => p.id === "child").paths.some((p) => p.startsWith("file:child.txt@")));
  clock[winner] = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: winner } }, handled }),
  );
  const remaining = winner === "parent" ? second : first;
  assert.match((await remaining).content, /Available/);
});

test("wait progress changes only when its blocker changes", async (t) => {
  const { tools, commands, turn, feed, clock } = await fixture(t);
  await turn("parent");
  await turn("other");
  await turn("child");
  await commands.get("coord-wait").execute({ sessionID: "child", delivery: "append" });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const waiting = tools
    .get("coord_wait")
    .execute({}, { sessionID: "child", signal: ctl.signal, progress: async (value) => progress.push(value) });
  waiting.catch(() => {});
  await delay(1700);
  assert.equal(progress.length, 1, JSON.stringify(progress));
  const blocker = progress[0].title.includes("parent") ? "parent" : "other";
  clock[blocker] = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: blocker } }, handled }),
  );
  await delay(1600);
  assert.equal(progress.length, 2, JSON.stringify(progress));
  assert.notEqual(progress[0].title, progress[1].title);
  ctl.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

test("cancelling coord_wait keeps an established parallel session and its claims", async (t) => {
  const { tools, hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await tools.get("coord_claim").execute({ paths: ["owned.txt"] }, { sessionID: "parent" });
  await tools.get("coord_claim").execute({ paths: ["mine.txt"] }, { sessionID: "child" });
  const ctl = new AbortController();
  const waiting = tools.get("coord_wait").execute({}, { sessionID: "child", signal: ctl.signal });
  await delay(100);
  ctl.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  const after = (await change(client, project, "who", { id: "x", token: "t", label: "x" })).sessions;
  assert.deepEqual(
    after.find((s) => s.id === "child")?.paths.map((p) => p.slice(0, p.lastIndexOf("@"))),
    ["file:mine.txt"],
  );
});

test("a shell command that may write files carries the coordination notice once per session", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  const shell = async (command) => {
    hooks.get("execute.before")({
      tool: "shell",
      input: { command },
      id: command,
      messageID: "m",
      sessionID: "parent",
    });
    const event = {
      tool: "shell",
      input: { command },
      id: command,
      messageID: "m",
      sessionID: "parent",
      status: "completed",
      result: { content: "ok" },
    };
    await hooks.get("execute.after")(event);
    return event.result.content;
  };
  assert.doesNotMatch(await shell("ls -la"), /not coordinated/);
  assert.match(await shell("echo x >> out.txt"), /Shell writes are not coordinated/);
  assert.doesNotMatch(await shell("echo y > other.txt"), /not coordinated/, "The notice must not repeat");
});

test("an edit touching a path outside the checkout carries the outside-checkout notice", async (t) => {
  const { hooks, turn } = await fixture(t);
  await turn("parent");
  const edit = {
    action: "edit",
    sessionID: "parent",
    resources: ["mine.txt", "../outside.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  };
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "ask", "An outside path must not refuse the whole edit");
  const event = {
    tool: "edit",
    sessionID: "parent",
    messageID: "m",
    id: "c1",
    status: "completed",
    result: { content: "ok" },
  };
  await hooks.get("execute.after")(event);
  assert.match(String(event.result.content), /Some paths are outside this checkout and not coordinated\./);
});

test("an edit containing an invalid path is denied instead of proceeding uncoordinated", async (t) => {
  const { hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  const edit = {
    action: "edit",
    sessionID: "parent",
    resources: ["bad\npath.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  };
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "deny");
  assert.match(edit.message, /Invalid path/);
  const mixed = {
    action: "edit",
    sessionID: "parent",
    resources: ["fine.txt", "bad\npath.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  };
  await hooks.get("evaluate")(mixed);
  assert.equal(mixed.effect, "deny");
  assert.match(mixed.message, /Invalid path/);
  const outside = {
    action: "edit",
    sessionID: "parent",
    resources: ["../outside.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  };
  await hooks.get("evaluate")(outside);
  assert.equal(outside.effect, "ask");
  assert.deepEqual(JSON.parse(await client.hget(project, "parent")).pending, {});
});

test("a veto that Redis no longer holds does not block its own owner", async (t) => {
  const { tools, hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  assert.match(
    (await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Rework" })).content,
    /exclusive/,
  );
  await client.del(project);
  const edit = { action: "edit", sessionID: "parent", resources: ["x.txt"], effect: "ask" };
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "ask", `Owner was denied after lease loss: ${edit.message}`);
  await turn("parent");
  assert.ok((await invoke(tools, "coord_who", "parent")).content.length > 2);
  assert.match(
    (await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Again" })).content,
    /exclusive/,
  );
});

test("a lost veto can be requested again without an intervening edit", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "First" });
  await client.del(project);
  assert.match(
    (await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Again" })).content,
    /exclusive/,
  );
});

test("a duplicate exclusive request during admission cannot replace the first", async (t) => {
  const { tools, turn, hold } = await fixture(t);
  await turn("parent");
  const gate = hold("parallel");
  const first = invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "First" });
  await gate.observed;
  const second = invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Second" });
  await delay(50);
  gate.release();
  assert.match((await second).content, /already requested/);
  assert.match((await first).content, /^Project exclusive/);
});

test("a refused restage does not discard an earlier stage of the same call", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "child", { paths: ["held.txt"] });
  const edit = {
    action: "edit",
    sessionID: "parent",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "edit" },
  };
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "ask");
  const refused = { ...edit, resources: ["held.txt"] };
  await hooks.get("evaluate")(refused);
  assert.equal(refused.effect, "deny");
  await hooks.get("execute.after")({
    tool: "edit",
    sessionID: "parent",
    messageID: "m",
    id: "edit",
    status: "completed",
    result: { content: "ok" },
  });
  const reply = await invoke(
    tools,
    "coord_exclusive",
    "child",
    { mode: "work", reason: "Next" },
    AbortSignal.timeout(1500),
  );
  assert.match(reply.content, /^Project exclusive/);
  const parent = JSON.parse((await invoke(tools, "coord_who", "child")).content).find((s) => s.id === "parent");
  assert.ok(parent.paths.some((p) => p.startsWith("file:mine.txt")));
});

test("a protected build cannot start after its grant is lost", async (t) => {
  const { tools, hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  await client.del(project);
  const shell = {
    tool: "shell",
    input: { command: "npm test" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  };
  await assert.rejects(hooks.get("execute.before")(shell), /protection|grant/i);
});

test("a lost stable grant survives an intervening ordinary edit until the build is refused", async (t) => {
  const { tools, hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  await client.del(project);
  const edit = { action: "edit", sessionID: "parent", resources: ["x.txt"], effect: "ask" };
  await hooks.get("evaluate")(edit);
  assert.equal(edit.effect, "ask");
  const shell = {
    tool: "shell",
    input: { command: "npm test" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  };
  await assert.rejects(hooks.get("execute.before")(shell), /protection|grant/i);
  await hooks.get("execute.before")({ ...shell, id: "ordinary" });
});

test("explicit sharing cancels a lost stable-build expectation", async (t) => {
  const { tools, hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  await client.del(project);
  await hooks.get("evaluate")({ action: "edit", sessionID: "parent", resources: ["x.txt"], effect: "ask" });
  await invoke(tools, "coord_share", "parent");
  await hooks.get("execute.before")({
    tool: "shell",
    input: { command: "npm test" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  });
});

test("an ambiguous protected restage abandons an existing call without an after callback", async (t) => {
  const { tools, hooks, turn, client, project, dropStage } = await fixture(t);
  await turn("parent");
  await turn("child");
  const shell = {
    tool: "shell",
    input: { command: "git status" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  };
  await hooks.get("execute.before")(shell);
  await client.del(project);
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["kept.txt"] });
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  dropStage();
  await assert.rejects(
    hooks.get("execute.before")({ ...shell, input: { command: "npm test" } }),
    /protection|grant/i,
  );
  await delay(2300);
  await invoke(tools, "coord_share", "parent");
  const reply = await invoke(
    tools,
    "coord_exclusive",
    "child",
    { mode: "work", reason: "Next" },
    AbortSignal.timeout(1500),
  );
  assert.match(reply.content, /^Project exclusive/);
  const parent = JSON.parse((await invoke(tools, "coord_who", "child")).content).find((s) => s.id === "parent");
  assert.ok(parent.paths.some((p) => p.startsWith("file:kept.txt")));
});

test("an unverifiable protected build stops while an ordinary build fails open", async (t) => {
  const { tools, hooks, turn, setOnline } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  setOnline(false);
  const shell = {
    tool: "shell",
    input: { command: "npm test" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  };
  await assert.rejects(hooks.get("execute.before")(shell), /protection|grant/i);
  await hooks.get("execute.before")({ ...shell, sessionID: "child" });
});

test("a lost protected stage reply is abandoned without an after callback", async (t) => {
  const { tools, hooks, turn, dropStage } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  dropStage();
  const shell = {
    tool: "shell",
    input: { command: "npm test" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  };
  await assert.rejects(hooks.get("execute.before")(shell), /protection|grant/i);
  await delay(2300);
  await invoke(tools, "coord_share", "parent");
  const reply = await invoke(
    tools,
    "coord_exclusive",
    "child",
    { mode: "work", reason: "Next" },
    AbortSignal.timeout(1500),
  );
  assert.match(reply.content, /^Project exclusive/);
});

test("a session without a Redis record can request exclusivity in an empty project", async (t) => {
  const { tools } = await fixture(t);
  const reply = await invoke(tools, "coord_exclusive", "solo", { mode: "work", reason: "Start here" });
  assert.match(reply.content, /^Project exclusive for this session\./);
});

test("a conflict names the owning session's title and a short id", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("holder-a1b2c3");
  await turn("child");
  await invoke(tools, "coord_claim", "holder-a1b2c3", { paths: ["held.txt"] });
  const reply = await invoke(tools, "coord_claim", "child", { paths: ["held.txt"] });
  assert.match(reply.content, /^Conflict: held\.txt is held by holder-a1b2c3 \(a1b2c3\)\.$/);
});

test("a claim on a directory is refused with the reason", async (t) => {
  const { tools, turn, directory } = await fixture(t);
  await mkdir(path.join(directory, "src"));
  await turn("parent");
  await assert.rejects(
    invoke(tools, "coord_claim", "parent", { paths: ["src"] }),
    /Claim individual files; a directory is not reserved: src/,
  );
});

test("a finished call that Redis never acknowledged does not block later exclusivity", async (t) => {
  const { tools, hooks, turn, setOnline } = await fixture(t);
  await turn("parent");
  await turn("child");
  const shell = { tool: "shell", input: { command: "sleep 1" }, id: "call", messageID: "msg", sessionID: "child" };
  await hooks.get("execute.before")(shell);
  setOnline(false);
  await hooks.get("execute.after")({ ...shell, status: "completed", result: { content: "" } });
  setOnline(true);
  await delay(2300);
  await turn("child");
  const reply = await invoke(
    tools,
    "coord_exclusive",
    "parent",
    { mode: "work", reason: "After the blip" },
    AbortSignal.timeout(1500),
  );
  assert.match(reply.content, /^Project exclusive for this session\./);
  assert.ok(JSON.parse((await invoke(tools, "coord_who", "parent")).content).some((s) => s.id === "child"));
});

test("an applied stage with a lost reply is settled without ending its session", async (t) => {
  const { tools, hooks, turn, dropStage } = await fixture(t);
  await turn("parent");
  await turn("child");
  const shell = { tool: "shell", input: { command: "sleep 1" }, id: "call", messageID: "msg", sessionID: "child" };
  dropStage();
  await hooks.get("execute.before")(shell);
  await hooks.get("execute.after")({ ...shell, status: "completed", result: { content: "" } });
  await delay(2300);
  await turn("child");
  const reply = await invoke(
    tools,
    "coord_exclusive",
    "parent",
    { mode: "work", reason: "After the blip" },
    AbortSignal.timeout(1500),
  );
  assert.match(reply.content, /^Project exclusive for this session\./);
  assert.ok(JSON.parse((await invoke(tools, "coord_who", "parent")).content).some((s) => s.id === "child"));
});

test("a finished stable build tells its session that source protection ended", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  await invoke(tools, "coord_exclusive", "parent", { mode: "stable-build", reason: "Verify" });
  const shell = {
    tool: "shell",
    input: { command: "./gradlew test" },
    id: "build",
    messageID: "m",
    sessionID: "parent",
  };
  await hooks.get("execute.before")(shell);
  const event = { ...shell, status: "completed", result: { content: "ok" } };
  await hooks.get("execute.after")(event);
  assert.match(event.result.content, /protection ended/i);
  assert.doesNotMatch((await invoke(tools, "coord_who", "parent")).content, /"policy"/);
});

test("the shell notice survives a failed write command", async (t) => {
  const { tools, hooks, turn } = await fixture(t);
  await turn("parent");
  const shell = async (command, status = "completed") => {
    await hooks.get("execute.before")({
      tool: "shell",
      input: { command },
      id: command + status,
      messageID: "m",
      sessionID: "parent",
    });
    const event = {
      tool: "shell",
      input: { command },
      id: command + status,
      messageID: "m",
      sessionID: "parent",
      status,
      result: { content: "nope" },
    };
    await hooks.get("execute.after")(event);
    return event.result.content;
  };
  await shell("echo x >> missing-dir/out.txt", "error");
  assert.match(await shell("echo y >> out.txt"), /Shell writes are not coordinated/);
});

test("the heartbeat ends an idle session, and plugin cleanup removes every member", async (t) => {
  const { feed, clock, client, project, cleanup, turn } = await fixture(t, { leaseSeconds: 10 });
  await turn("parent");
  await turn("peer");
  const who = async () => (await change(client, project, "who", { id: "x", token: "t", label: "x" })).sessions;
  assert.equal((await who()).length, 2);
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  assert.deepEqual(
    (await who()).map((s) => s.id),
    ["peer"],
    "Idle session kept its membership",
  );
  await cleanup();
  assert.deepEqual(await who(), [], "Plugin unload left members behind");
});

test("a heartbeat that cannot renew the lease warns the session with a recovery hint", async (t) => {
  const { turn, instructions, client, project } = await fixture(t, { leaseSeconds: 10 });
  await turn("parent");
  await client.hdel(project, "parent");
  const lost = () => instructions.find((e) => e.action === "put" && /Previous lease lost/.test(e.value ?? ""));
  for (let i = 0; i < 50 && !lost(); i++) await delay(100);
  assert.ok(lost(), JSON.stringify(instructions));
  assert.match(lost().value, /Recheck resources before continuing\./);
  assert.equal(lost().sessionID, "parent");
});

test("the experimental.idle hook releases the session's membership", async (t) => {
  const { hooks, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("peer");
  await hooks.get("experimental.idle")({ sessionID: "parent" });
  const sessions = (await change(client, project, "who", { id: "x", token: "t", label: "x" })).sessions;
  assert.deepEqual(
    sessions.map((s) => s.id),
    ["peer"],
  );
});

test("repeated identical coord_who answers gain waiting guidance and a changed answer resets it", async (t) => {
  const { tools, turn, feed, clock } = await fixture(t);
  const who = async () => (await invoke(tools, "coord_who", "parent")).content;
  for (let i = 0; i < 5; i++)
    assert.equal(await who(), "No other session is active in this project.", "An empty project gains no guidance");
  await turn("peer");
  assert.doesNotMatch(await who(), /will not change by itself/);
  assert.doesNotMatch(await who(), /will not change by itself/);
  assert.match(
    await who(),
    /^Unchanged since the previous coord_who call\. This answer will not change by itself: call coord_claim with wait: true/,
    "The third identical answer is the unchanged line with the guidance",
  );
  await invoke(tools, "coord_claim", "peer", { paths: ["other.txt"] });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  assert.doesNotMatch(await who(), /will not change by itself/, "A changed answer resets the streak");
  await tick();
  assert.doesNotMatch(
    await who(),
    /will not change by itself/,
    "The ticking lease countdown keeps the count below three",
  );
  await tick();
  assert.match(
    await who(),
    /^Unchanged since the previous coord_who call\./,
    "Identical participants behind a ticking lease countdown reach the unchanged line",
  );
  assert.doesNotMatch(
    (await invoke(tools, "coord_who", "peer")).content,
    /will not change by itself/,
    "Another session polls on its own count",
  );
  assert.match(await who(), /will not change by itself/, "A peer poll leaves this session's streak alone");
  clock.peer = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "peer" } }, handled }),
  );
  assert.doesNotMatch(await who(), /will not change by itself/);
  assert.doesNotMatch(await who(), /will not change by itself/);
  assert.equal(
    await who(),
    "No other session is active in this project.",
    "An emptied project gains no guidance again",
  );
});

test("coord_who returns the whole list again once a peer's claim changes", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  await turn("peer");
  const who = async () => (await invoke(tools, "coord_who", "parent")).content;
  await who();
  await who();
  await who();
  await invoke(tools, "coord_claim", "peer", { paths: ["other.txt"] });
  const listed = JSON.parse(await who()).map((s) => s.paths);
  assert.deepEqual(
    listed.map((paths) => paths.map((p) => p.split("@")[0].replace(/^file:/, ""))),
    [["other.txt"]],
  );
});

test("coord_who lists other sessions only and says so when none is recorded", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  assert.equal(
    (await invoke(tools, "coord_who", "parent")).content,
    "No other session is active in this project.",
  );
  await turn("peer");
  const listed = JSON.parse((await invoke(tools, "coord_who", "parent")).content);
  assert.deepEqual(
    listed.map((s) => s.id),
    ["peer"],
  );
});

test("coord_who marks a session that stopped renewing its lease", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("peer");
  await client.call("HPEXPIRE", project, String(600000 * 0.5), "FIELDS", 1, "peer");
  const content = (await invoke(tools, "coord_who", "parent")).content;
  const [list, sentence] = content.split("\n");
  assert.deepEqual(
    JSON.parse(list).map((s) => s.id),
    ["peer"],
    "The list stays parseable ahead of the sentence",
  );
  assert.match(sentence, /peer.*may have been stopped.*stops counting in \d+s\./);
  await client.call("HPERSIST", project, "FIELDS", 1, "peer");
  assert.match(
    (await invoke(tools, "coord_who", "parent")).content,
    /\npeer has not renewed its lease, so its session may have been stopped; its row has no expiry\./,
  );
});

test("a top-level newcomer joins an active project in parallel by default", async (t) => {
  const { tools, turn, directory } = await fixture(t);
  await turn("parent");
  await turn("peer");
  const held = await invoke(tools, "coord_claim", "parent", { paths: ["owned.txt"] });
  assert.match(held.content, /Reserved/);
  const disjoint = await invoke(tools, "coord_claim", "peer", { paths: ["other.txt"] });
  assert.match(disjoint.content, /Reserved/, "Default admission asked instead of joining in parallel");
  const conflict = await invoke(tools, "coord_claim", "peer", { paths: ["owned.txt"] });
  assert.match(conflict.content, /Conflict/);
  await rm(directory, { recursive: true, force: true });
});

test("a waiting claim stays pending on a held path and reserves after release", async (t) => {
  const { tools, turn, feed, clock } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["owned.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const pending = tools
    .get("coord_claim")
    .execute(
      { paths: ["owned.txt"], wait: true },
      { sessionID: "child", signal: ctl.signal, progress: async (update) => progress.push(update) },
    );
  let settled = false;
  pending.then(
    () => (settled = true),
    () => (settled = true),
  );
  await delay(200);
  assert.equal(settled, false, "A waiting claim must stay pending while another session holds the file");
  assert.ok(progress.length, "A blocked claim must publish progress");
  assert.match(progress[0].title, /parent/);
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  assert.match((await pending).content, /Reserved owned\.txt/);
});

test("two waiting claims race for one path and Redis decides exactly one winner", async (t) => {
  const { tools, turn, feed, clock } = await fixture(t);
  await turn("parent");
  await turn("first");
  await turn("second");
  await invoke(tools, "coord_claim", "parent", { paths: ["contested.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const start = (id) =>
    tools
      .get("coord_claim")
      .execute(
        { paths: ["contested.txt"], wait: true },
        { sessionID: id, signal: ctl.signal, progress: async () => {} },
      );
  const first = start("first");
  const second = start("second");
  first.catch(() => {});
  second.catch(() => {});
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  const winner = await Promise.race([first.then(() => "first"), second.then(() => "second")]);
  const winning = winner === "first" ? first : second;
  const losing = winner === "first" ? second : first;
  assert.match((await winning).content, /Reserved/, "Exactly one racing claim must win the path");
  let settled = false;
  losing.then(
    () => (settled = true),
    () => (settled = true),
  );
  await delay(200);
  assert.equal(settled, false, "The losing claim keeps waiting instead of surfacing an error");
  ctl.abort();
  assert.doesNotMatch((await losing).content, /Reserved/);
});

test("a waiting claim reserves the path once the holder's lease expires", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const pending = tools
    .get("coord_claim")
    .execute({ paths: ["held.txt"], wait: true }, { sessionID: "child", signal: ctl.signal });
  await delay(100);
  await client.hdel(project, "parent");
  assert.match((await pending).content, /Reserved held\.txt/);
});

test("an immediate claim on a held path still returns the same conflict at once", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const reply = await invoke(tools, "coord_claim", "child", { paths: ["held.txt"] });
  assert.match(reply.content, /^Conflict: held\.txt is held by parent \(parent\)\.$/);
});

test("cancelling a waiting claim resolves and reserves nothing", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const ctl = new AbortController();
  const pending = tools
    .get("coord_claim")
    .execute({ paths: ["held.txt"], wait: true }, { sessionID: "child", signal: ctl.signal });
  await delay(100);
  ctl.abort();
  const result = await pending;
  assert.match(result.content, /cancel/i);
  assert.match(result.content, /held\.txt is held by parent/);
  const record = JSON.parse(await client.hget(project, "child"));
  assert.deepEqual(Object.keys(record.paths), [], "A cancelled waiting claim must hold no paths");
});

test("a Redis outage during a waiting claim returns the unavailability message and reserves nothing", async (t) => {
  const { tools, turn, client, project, setOnline } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const pending = tools
    .get("coord_claim")
    .execute({ paths: ["held.txt"], wait: true }, { sessionID: "child", signal: ctl.signal });
  await delay(100);
  setOnline(false);
  assert.match((await pending).content, /unavailable/i);
  const record = JSON.parse(await client.hget(project, "child"));
  assert.deepEqual(Object.keys(record.paths), [], "An outage mid-wait must reserve nothing");
});

test("blockOn gives up after maxMs and returns the cancellation result", { timeout: 5000 }, async (t) => {
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const run = (maxMs, steps) =>
    blockOn(
      { closed: false },
      ctl.signal,
      {},
      {
        maxMs,
        cancelled: (blocked) => `cancelled:${blocked}`,
        recover: async () => "recover",
        aborted: async () => "aborted",
        step: async () => {
          steps.push(1);
          return { retry: { blocked: "held by parent", blocker: "parent" } };
        },
      },
    );
  const immediate = [];
  assert.equal(await run(0, immediate), "cancelled:undefined");
  assert.deepEqual(immediate, []);
  const steps = [];
  assert.equal(await run(30, steps), "cancelled:held by parent");
  assert.deepEqual(steps, [1]);
});

test("wait progress names the blocker by its title and its short ID", async (t) => {
  const { tools, turn } = await fixture(t, { titles: { parent: "Reworking auth" } });
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const pending = tools
    .get("coord_claim")
    .execute(
      { paths: ["held.txt"], wait: true },
      { sessionID: "child", signal: ctl.signal, progress: async (update) => progress.push(update) },
    );
  for (let i = 0; i < 100 && !progress.length; i++) await delay(10);
  ctl.abort();
  await pending.catch(() => {});
  assert.match(progress[0].title, /^Waiting for session Reworking auth \(parent\)/);
});

test("a waiting claim reports a veto through progress and reserves nothing until it ends", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  assert.match(
    (await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Rework" })).content,
    /exclusive/,
  );
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const progress = [];
  const pending = tools
    .get("coord_claim")
    .execute(
      { paths: ["held.txt"], wait: true },
      { sessionID: "child", signal: ctl.signal, progress: async (update) => progress.push(update) },
    );
  let settled = false;
  pending.then(
    () => (settled = true),
    () => (settled = true),
  );
  await delay(200);
  assert.equal(settled, false, "A waiting claim must stay pending while a veto holds");
  assert.ok(progress.length, "A waiting claim must report the read-only state through progress");
  assert.match(progress[0].title, /parent/);
  assert.match(progress[0].title, /\(read-only\)/, "The progress must distinguish a veto from a file conflict");
  const record = JSON.parse(await client.hget(project, "child"));
  assert.deepEqual(Object.keys(record.paths), [], "A waiting claim must reserve nothing while the veto stands");
  await invoke(tools, "coord_share", "parent");
  assert.match((await pending).content, /Reserved held\.txt/);
});

test("a wait:true claim stays pending on a waiting reply until admission", async (t) => {
  const { tools, turn, feed, clock } = await fixture(t, { join: "ask" });
  await turn("parent");
  await turn("peer");
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const pending = tools
    .get("coord_claim")
    .execute(
      { paths: ["mine.txt"], wait: true },
      { sessionID: "peer", signal: ctl.signal, progress: async () => {} },
    );
  let settled = false;
  pending.then(
    () => (settled = true),
    () => (settled = true),
  );
  await delay(300);
  assert.equal(settled, false, "An unadmitted session's waiting claim must stay pending instead of returning");
  clock.parent = { busy: 1, idle: 2 };
  await new Promise((handled) =>
    feed.enqueue({ event: { type: "session.idle", data: { sessionID: "parent" } }, handled }),
  );
  assert.match((await pending).content, /Reserved mine\.txt/);
});

test("execute.after survives a failed member lookup and pending work still settles", async (t) => {
  const { hooks, tools, turn, client, project, directory } = await fixture(t);
  await turn("parent");
  await hooks.get("evaluate")({
    action: "edit",
    sessionID: "parent",
    resources: ["mine.txt"],
    effect: "ask",
    source: { type: "tool", messageID: "m", id: "c1" },
  });
  await rm(directory, { recursive: true, force: true });
  const rejected = hooks
    .get("evaluate")({ action: "edit", sessionID: "ghost", resources: ["x.txt"], effect: "ask" })
    .catch(() => {});
  const after = hooks.get("execute.after")({
    tool: "edit",
    sessionID: "ghost",
    messageID: "m2",
    id: "c2",
    status: "completed",
    result: { content: "ok" },
  });
  await after;
  await rejected;
  await mkdir(directory);
  execFileSync("git", ["init", "--quiet", directory]);
  await hooks.get("execute.after")({
    tool: "edit",
    sessionID: "parent",
    messageID: "m",
    id: "c1",
    status: "completed",
    result: { content: "ok" },
  });
  assert.match(
    (await invoke(tools, "coord_exclusive", "child", { mode: "work", reason: "Next" }, AbortSignal.timeout(1500)))
      .content,
    /^Project exclusive/,
    "A member rejection must not leave the earlier stage blocking exclusivity",
  );
  assert.deepEqual(JSON.parse(await client.hget(project, "parent")).pending, {});
});

test("an oversized path is a validation error, not a raw failure or an outage", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  await assert.rejects(
    invoke(tools, "coord_claim", "parent", { paths: ["x".repeat(5000)] }),
    /Invalid input: each coordinated path must be at most 4096 bytes\./,
  );
  assert.match((await invoke(tools, "coord_claim", "parent", { paths: ["fine.txt"] })).content, /Reserved/);
});

test("a join refusal says when the blocking session may have been stopped", async (t) => {
  const { tools, turn, client, project } = await fixture(t, { join: "ask" });
  await turn("parent");
  await turn("peer");
  await client.call("HPEXPIRE", project, "300000", "FIELDS", "1", "parent");
  const blocked = await invoke(tools, "coord_claim", "peer", { paths: ["mine.txt"] });
  assert.match(
    blocked.content,
    /^Another session is active: parent\. parent has not renewed its lease, so its session may have been stopped; it stops counting in \d+s\. Join it/,
  );
});

test("an instance that lost its row stops renewing and warns once", async (t) => {
  const first = await fixture(t, { leaseSeconds: 10 });
  await first.turn("parent");
  await invoke(first.tools, "coord_claim", "parent", { paths: ["one.txt"] });
  const second = await fixture(t, { leaseSeconds: 10 }, first.directory);
  await second.turn("parent");
  assert.match((await invoke(second.tools, "coord_claim", "parent", { paths: ["two.txt"] })).content, /Reserved/);
  const token = JSON.parse(await first.client.hget(first.project, "parent")).token;
  const warnings = () => first.instructions.filter((e) => e.action === "put").length;
  for (let i = 0; i < 60 && warnings() === 0; i++) await delay(50);
  assert.equal(warnings(), 1, "the stale instance is told that it lost the row");
  await delay(2500);
  assert.equal(warnings(), 1, "later heartbeats must not repeat the warning");
  assert.equal(
    JSON.parse(await first.client.hget(first.project, "parent")).token,
    token,
    "the stale instance must not touch the row again",
  );
});

test("waiting and occupied messages name the blocker and the remaining lease", async (t) => {
  const { tools, turn, client, project } = await fixture(t, { join: "ask" });
  await turn("parent");
  await turn("peer");
  const blocked = await invoke(tools, "coord_claim", "peer", { paths: ["mine.txt"] });
  assert.match(blocked.content, /Another session is active: parent\./);
  await client.hset(
    project,
    "zombie",
    JSON.stringify({
      token: "old",
      state: "active",
      label: "zombie",
      kept: {},
      pending: {},
      paths: [],
      policy: { request: "q", mode: "work", reason: "Old instance", phase: "exclusive" },
    }),
  );
  await client.call("HPEXPIRE", project, "300", "FIELDS", "1", "zombie");
  const before = (await client.call("HPTTL", project, "FIELDS", "1", "zombie"))[0];
  const event = await turn("zombie");
  const message = event.system.map((entry) => entry.text).join("\n");
  const remaining = Number(/(\d+)s of lease remaining/.exec(message)?.[1]);
  const expected = Math.ceil(before / 1000);
  assert.ok(remaining >= expected - 2 && remaining <= expected, message);
});

test("an exclusivity holder re-requesting exclusivity is refused as a duplicate", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  assert.match(
    (await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "First" })).content,
    /exclusive/,
  );
  assert.match(
    (await invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Again" })).content,
    /already requested/,
  );
});

test("coord_release hands kept files back and says how many", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["one.txt", "two.txt"] });
  const kept = async () =>
    JSON.parse((await invoke(tools, "coord_who", "child")).content)
      .find((s) => s.id === "parent")
      .paths.map((f) => f.slice(5, f.lastIndexOf("@")));
  const reply = await invoke(tools, "coord_release", "parent", { paths: ["one.txt"] });
  assert.match(reply.content, /^Released 1 path\(s\)\. None of them is reserved for this session now\.$/);
  assert.deepEqual(await kept(), ["two.txt"]);
  assert.match((await invoke(tools, "coord_release", "parent")).content, /^Released 1 path/);
  assert.deepEqual(await kept(), []);
});

test("a blocked claim records its wait, coord_who shows it, and the grant removes it", async (t) => {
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
  assert.equal((await waitRow())?.kind, "paths");
  assert.match((await invoke(tools, "coord_who", "parent")).content, /has waited \d+s for .*held\.txt/);
  await invoke(tools, "coord_who", "parent");
  assert.match(
    (await invoke(tools, "coord_who", "parent")).content,
    /^Unchanged since the previous coord_who call\./,
    "a growing wait age must not reset the unchanged-answer counter",
  );
  await invoke(tools, "coord_release", "parent");
  assert.match((await task).content, /Reserved/);
  assert.equal(await waitRow(), undefined);
});

test("a cancelled file wait leaves no wait record", async (t) => {
  const { tools, turn, client, project } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  const waitRow = async () => JSON.parse(await client.hget(project, "child")).waiting;
  const ctl = new AbortController();
  const waiting = invoke(tools, "coord_wait", "child", { paths: ["held.txt"] }, ctl.signal);
  waiting.catch(() => {});
  for (let i = 0; i < 200 && (await waitRow())?.kind !== "paths"; i++) await delay(10);
  assert.equal((await waitRow())?.kind, "paths");
  ctl.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  for (let i = 0; i < 100 && (await waitRow()); i++) await delay(10);
  assert.equal(await waitRow(), undefined);
});

test("a cancelled exclusivity request leaves no wait record", async (t) => {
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
  const waitRow = async () => JSON.parse(await client.hget(project, "parent")).waiting;
  const ctl = new AbortController();
  const veto = invoke(tools, "coord_exclusive", "parent", { mode: "work", reason: "Rework" }, ctl.signal);
  veto.catch(() => {});
  for (let i = 0; i < 200 && (await waitRow())?.kind !== "exclusive"; i++) await delay(10);
  assert.equal((await waitRow())?.kind, "exclusive");
  ctl.abort();
  await assert.rejects(veto, { name: "AbortError" });
  for (let i = 0; i < 100 && (await waitRow()); i++) await delay(10);
  assert.equal(await waitRow(), undefined);
});

test("a pending exclusivity request ends at its deadline and withdraws", async (t) => {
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
  t.mock.method(Date, "now", () => real + 300001);
  const reply = await Promise.race([task, delay(5000, null)]);
  assert.ok(reply, "The pending request did not end at its deadline");
  assert.match(
    reply.content,
    /^Exclusivity request cancelled after 5 minutes: .*\([A-Za-z0-9]{3,6}\) still has work in flight\.$/,
  );
  assert.match(reply.content, /child/i);
  assert.equal(await policy(), undefined);
  await turn("observer");
  assert.match((await invoke(tools, "coord_claim", "observer", { paths: ["free.txt"] })).content, /Reserved/);
});

test("a session whose own row is held by an older instance is not boxed into coord_who", async (t) => {
  const { turn, client, project } = await fixture(t);
  await turn("parent");
  await client.hset(
    project,
    "zombie",
    JSON.stringify({
      token: "old",
      state: "active",
      label: "zombie",
      kept: {},
      pending: {},
      paths: [],
      policy: { request: "q", mode: "work", reason: "Old instance", phase: "exclusive" },
    }),
  );
  await client.call("HPEXPIRE", project, "300", "FIELDS", "1", "zombie");
  const event = await turn("zombie");
  assert.ok(event.tools.read && event.tools.grep, "reading stays available");
  assert.ok(event.tools.coord_wait, "coord_wait stays available");
  assert.ok(event.tools.coord_who);
  assert.equal(event.tools.patch, undefined, "writing stays blocked");
  const text = event.system.map((entry) => entry.text).join("\n");
  assert.match(text, /lease remaining/);
  assert.doesNotMatch(text, /coord_wait waits/, "coord_wait cannot wait for an occupied row");
});

test("a blocker the host reports as ended is swept before the refusal reaches the model", async (t) => {
  const { tools, turn, client, project, clock } = await fixture(t);
  await turn("parent");
  const ghost = {
    token: "ghost-token",
    label: "Ghost",
    state: "active",
    paths: [],
    kept: {},
    pending: {},
  };
  const plant = async (row) => {
    await client.hset(project, "ghost", JSON.stringify(row));
    await client.call("HPEXPIRE", project, "600000", "FIELDS", "1", "ghost");
  };
  await invoke(tools, "coord_claim", "parent", { paths: ["other.txt"] });
  const held = JSON.parse(await client.hget(project, "parent")).paths[0].replace("other.txt", "shared.txt");
  await plant({ ...ghost, paths: [held], kept: { [held]: true }, keptOrder: [held] });
  const busy = await invoke(tools, "coord_claim", "parent", { paths: ["shared.txt"] });
  assert.match(
    busy.content,
    /^Conflict: shared\.txt is held by Ghost \([A-Za-z0-9]{3,6}\)\.$/,
    "a live blocker still refuses",
  );
  assert.ok(await client.hget(project, "ghost"), "a live blocker keeps its row");
  clock.ghost = { busy: 1, idle: 2 };
  const claimed = await invoke(tools, "coord_claim", "parent", { paths: ["shared.txt"] });
  assert.match(claimed.content, /Reserved/);
  assert.equal(await client.hget(project, "ghost"), null, "the ended blocker's row was swept");
});

test("coord_who does not list a peer the host reports as ended and says so", async (t) => {
  const { tools, turn, client, project, clock } = await fixture(t);
  await turn("parent");
  await turn("peer");
  clock.peer = { busy: 1, idle: 2 };
  const first = await invoke(tools, "coord_who", "parent");
  assert.match(first.content, /Ended, no longer counted: peer \([A-Za-z0-9]{3,6}\)\.$/);
  assert.equal(await client.hget(project, "peer"), null);
  await turn("peer");
  clock.parent = { busy: 1, idle: 2 };
  const second = await invoke(tools, "coord_who", "peer");
  assert.match(
    second.content,
    /^No other session is active in this project\. Ended, no longer counted: parent \([A-Za-z0-9]{3,6}\)\.$/,
  );
  assert.equal(await client.hget(project, "parent"), null);
});

test("coord_who goes quiet after quick repeated answers and returns after the pause", async (t) => {
  const { tools, turn } = await fixture(t);
  await turn("parent");
  await turn("child");
  await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  await invoke(tools, "coord_who", "child");
  await invoke(tools, "coord_who", "child");
  assert.match((await invoke(tools, "coord_who", "child")).content, /Unchanged since/);
  const paused = await turn("child");
  assert.equal(paused.tools.coord_who, undefined, "the tool is withdrawn while the answer cannot change");
  assert.match(
    paused.system.map((entry) => entry.text).join("\n"),
    /coord_who is paused for \d+s: its answer has not changed\. Call coord_claim with wait: true, or continue the task\./,
  );
  assert.match(
    (await invoke(tools, "coord_who", "child")).content,
    /^Unchanged since the previous coord_who call\./,
    "a direct call while paused gets the short line, not the listing",
  );
  await invoke(tools, "coord_release", "parent");
  const real = Date.now();
  t.mock.method(Date, "now", () => real + 61000);
  assert.ok((await turn("child")).tools.coord_who, "the tool returns once the pause is over");
  assert.doesNotMatch((await invoke(tools, "coord_who", "child")).content, /Unchanged/);
});

test("a blocker stays when the host cannot say whether it has ended", async (t) => {
  const { tools, turn, client, project, clock } = await fixture(t);
  await turn("parent");
  await turn("peer");
  await invoke(tools, "coord_claim", "peer", { paths: ["held.txt"] });
  clock.peer = "unavailable";
  const reply = await invoke(tools, "coord_claim", "parent", { paths: ["held.txt"] });
  assert.match(reply.content, /^Conflict: held\.txt is held by peer \([A-Za-z0-9]{3,6}\)\.$/);
  assert.ok(await client.hget(project, "peer"), "nothing is removed on a host failure");
  assert.match((await invoke(tools, "coord_who", "parent")).content, /"id":"peer"/);
  assert.ok(await client.hget(project, "peer"));
});
