import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constants, getPriority, tmpdir } from "node:os";
import { makeIndexer, stdioCodebaseMemoryClient, type CodebaseMemoryClient, type CmProject, type IndexStore } from "../src/engine/codebase-memory";
import { codebaseMemoryLine } from "../src/engine/dispatch";

/** A fake codebase-memory: `index` adds the folder under a path-derived name, like the real binary. */
function mockClient(initial: CmProject[], opts: { failList?: boolean; failIndex?: boolean; indexMs?: number } = {}) {
  const projects = [...initial];
  const calls = { list: 0, index: [] as string[] };
  const client: CodebaseMemoryClient = {
    async listProjects() {
      calls.list++;
      if (opts.failList) throw new Error("list boom");
      return [...projects];
    },
    async indexRepository(p) {
      calls.index.push(p);
      if (opts.indexMs) await new Promise((r) => setTimeout(r, opts.indexMs));
      if (opts.failIndex) throw new Error("index boom");
      if (!projects.some((x) => x.root_path === p)) projects.push({ name: p.replace(/^\//, "").replace(/\//g, "-"), root_path: p });
    },
  };
  return { client, calls, projects };
}

function memStore(): IndexStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: (f) => data.get(f), set: (f, v) => void data.set(f, v) };
}

const dir = () => mkdtempSync(join(tmpdir(), "cm-"));

test("an indexed folder at the same HEAD: no index, and the exact project name comes back", async () => {
  const d = dir();
  const { client, calls } = mockClient([{ name: "home-x", root_path: d }]);
  const store = memStore();
  store.set(d, "sha1");
  const ix = makeIndexer(client, { store, fingerprint: () => "sha1" });
  let fired = 0;
  expect(await ix.ensureIndexed(d, () => void fired++)).toEqual({ project: "home-x" });
  expect(calls.index).toEqual([]);
  expect(fired).toBe(0);
});

test("every dispatch checks again: an index lost after the first check is rebuilt (no forever cache)", async () => {
  const d = dir();
  const { client, calls, projects } = mockClient([{ name: "home-x", root_path: d }]);
  const store = memStore();
  store.set(d, "sha1");
  const ix = makeIndexer(client, { store, fingerprint: () => "sha1" });
  await ix.ensureIndexed(d);
  projects.splice(0); // the binary lost the DB (a crash mid-rebuild)
  let fired = 0;
  const r = await ix.ensureIndexed(d, () => void fired++);
  expect(calls.index).toEqual([d]);
  expect(fired).toBe(1);
  expect(r.project).toBeTruthy();
  expect(calls.list).toBe(3); // checked on each dispatch, and once more after indexing to read the name
});

test("a missing folder is indexed once, the name is read back, and its HEAD is recorded", async () => {
  const d = dir();
  const { client, calls } = mockClient([{ name: "other", root_path: "/somewhere/else" }]);
  const store = memStore();
  const ix = makeIndexer(client, { store, fingerprint: () => "abc" });
  let fired = 0;
  const r = await ix.ensureIndexed(d, () => void fired++);
  expect(calls.index).toEqual([d]);
  expect(fired).toBe(1);
  expect(r.project).toBe(d.replace(/^\//, "").replace(/\//g, "-"));
  expect(store.data.get(d)).toBe("abc");
});

test("a stale index (HEAD moved since the engine last indexed) is refreshed quietly", async () => {
  const d = dir();
  const { client, calls } = mockClient([{ name: "home-x", root_path: d }]);
  const store = memStore();
  store.set(d, "old");
  const ix = makeIndexer(client, { store, fingerprint: () => "new" });
  let fired = 0;
  expect(await ix.ensureIndexed(d, () => void fired++)).toEqual({ project: "home-x" });
  expect(calls.index).toEqual([d]);
  expect(fired).toBe(0); // a refresh is not a first index: no operator line
  expect(store.data.get(d)).toBe("new");
});

test("an indexed folder the engine has no record of is refreshed once, then recorded", async () => {
  const d = dir();
  const { client, calls } = mockClient([{ name: "home-x", root_path: d }]);
  const store = memStore();
  const ix = makeIndexer(client, { store, fingerprint: () => "h1" });
  await ix.ensureIndexed(d);
  await ix.ensureIndexed(d);
  expect(calls.index).toEqual([d]);
});

test("no freshness signal (not a git repo): indexed only when missing", async () => {
  const d = dir();
  const { client, calls } = mockClient([{ name: "home-x", root_path: d }]);
  const ix = makeIndexer(client, { store: memStore(), fingerprint: () => undefined });
  const index = await ix.ensureIndexed(d);
  expect(index).toEqual({ project: "home-x", unverified: true });
  expect(codebaseMemoryLine(index)).toContain("unverified");
  expect(codebaseMemoryLine(index).toLowerCase()).toContain("current source");
  expect(calls.index).toEqual([]);
});

test("different projects share one rebuild slot while a fresh lookup bypasses the backlog", async () => {
  const first = dir(), second = dir(), warm = dir();
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const {client, calls} = mockClient([{name:"warm", root_path:warm}]);
  const index = client.indexRepository;
  const starts: string[] = [];
  let active = 0, peak = 0, head = "before";
  client.indexRepository = async path => {
    starts.push(path);
    peak = Math.max(peak, ++active);
    try {
      if (path === first) { entered.resolve(); await gate.promise; }
      await index(path);
    } finally { active--; }
  };
  const store = memStore();
  store.set(warm,"current");
  const ix = makeIndexer(client, {store, waitMs:0, fingerprint:path => path === second ? head : "current"});
  const one = ix.ensureIndexed(first);
  await entered.promise;
  const two = ix.ensureIndexed(second), shared = ix.ensureIndexed(second + "/");
  try {
    expect(await ix.ensureIndexed(warm)).toEqual({project:"warm"});
    expect(starts).toEqual([first]);
    head = "revised";
  } finally { gate.resolve(); }
  const responses = await Promise.all([one,two,shared]);
  expect(responses[1]?.project).toBeTruthy();
  expect(responses[2]).toEqual(responses[1]!);
  expect(calls.index).toEqual([first,second]);
  expect(peak).toBe(1);
  expect(store.get(second)).toBe("revised");
});

test("a failed rebuild releases the next project which rechecks for an external index", async () => {
  const first = dir(), second = dir(), third = dir();
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const {client, projects} = mockClient([]);
  const index = client.indexRepository;
  const starts: string[] = [];
  client.indexRepository = async path => {
    starts.push(path);
    if (path === first) { entered.resolve(); await gate.promise; throw Error("index failed"); }
    await index(path);
  };
  const notices: string[] = [];
  const ix = makeIndexer(client, {fingerprint:() => undefined, waitMs:0});
  const one = ix.ensureIndexed(first);
  await entered.promise;
  const two = ix.ensureIndexed(second, () => { notices.push(second); });
  const three = ix.ensureIndexed(third, () => { notices.push(third); });
  await Bun.sleep(0);
  projects.push({name:"external", root_path:second});
  gate.resolve();
  expect(await one).toEqual({});
  expect(await two).toEqual({project:"external", unverified:true});
  expect((await three).project).toBeTruthy();
  expect(starts).toEqual([first,third]);
  expect(notices).toEqual([third]);
});

test("queued rebuilds respect the dispatch deadline and a lost first-index notice cannot hold the slot", async () => {
  const first = dir(), second = dir();
  const {client, calls} = mockClient([]);
  const stuck = Promise.withResolvers<void>();
  const store = memStore();
  const ix = makeIndexer(client, {store, fingerprint:() => "fresh", waitMs:30});
  try {
    expect(await ix.ensureIndexed(first, () => stuck.promise)).toEqual({});
    await ix.ensureIndexed(second);
    for (let i=0; i<30 && !store.get(second); i++) await Bun.sleep(10);
    expect(calls.index).toEqual([first,second]);
    expect(store.get(first)).toBe("fresh");
    expect(store.get(second)).toBe("fresh");
  } finally { stuck.resolve(); }
});

test("overlapping warm checks share only their in-flight list and still check each HEAD", async () => {
  const dirs = [dir(),dir(),dir()];
  const {client,calls} = mockClient(dirs.map((root_path,i)=>({name:"warm-"+i,root_path})));
  const store = memStore();
  for (const path of dirs) store.set(path,"old");
  const heads: string[] = [];
  const indexer = makeIndexer(client, {store, fingerprint:path=>{heads.push(path);return "old";}});
  const result = await Promise.all(dirs.map(path=>indexer.ensureIndexed(path)));
  expect(result.map(r=>r.project)).toEqual(["warm-0","warm-1","warm-2"]);
  expect(heads).toEqual(dirs);
  expect(calls.list).toBe(1);
  await indexer.ensureIndexed(dirs[1]!);
  expect(calls.list).toBe(2);
});

test("Linux lowers only the index subprocess priority and keeps interactive list reads unchanged", async () => {
  if (process.platform !== "linux") return;
  const root = dir();
  const executable = join(root,"sample-indexer");
  const sample = join(root,"priorities");
  try {
    writeFileSync(executable, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { getPriority } from "node:os";
for await (const line of console) {
  const request = JSON.parse(line);
  if (!request.id) continue;
  let result = {};
  if (request.method === "tools/call") {
    appendFileSync(import.meta.dir + "/priorities", request.params.name + " " + getPriority() + "\\n");
    result = { content:[{ text: JSON.stringify({projects:[]}) }] };
  }
  console.log(JSON.stringify({jsonrpc:"2.0",id:request.id,result}));
}
`, {mode:0o700});
    const client = stdioCodebaseMemoryClient(executable, {listTimeoutMs:10_000,indexTimeoutMs:10_000});
    const original = getPriority();
    await client.listProjects();
    await client.indexRepository(root);
    expect(getPriority()).toBe(original);
    const background = Math.min(constants.priority.PRIORITY_LOW, original + constants.priority.PRIORITY_BELOW_NORMAL);
    expect(readFileSync(sample,"utf8").trim().split("\n")).toEqual(["list_projects " + original, "index_repository " + background]);
  } finally { rmSync(root, {recursive:true,force:true}); }
},25_000);

// A cooperative MCP server can finish after TERM. A broken one can keep
// stdout open and send a stale success long after the rebuild should have ended.
// Each fixture has its own finite exit even when the parent does nothing.
function slowServer(root: string) {
  const executable = join(root, "slow-indexer");
  writeFileSync(executable, `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const mark = (s) => writeFileSync(import.meta.dir + "/" + s, String(process.pid));
const reply = id => console.log(JSON.stringify({ jsonrpc:"2.0", id, result:{ content:[{ text:'{"projects":[]}' }] } }));
setTimeout(() => process.exit(1), 9000);
for await (const line of console) {
  const request = JSON.parse(line);
  if (request.id === 1) reply(1);
  if (request.id === 2) {
    const mode = request.params.arguments.repo_path;
    const finish = () => { mark("replied"); reply(2); setTimeout(() => process.exit(0), 30); };
    let signalled = false;
    process.on("SIGTERM", () => {
      if (signalled) return;
      signalled = true;
      mark("stopping");
      if (mode === "cooperative") finish();
      else setTimeout(finish, 3400);
    });
    mark("working");
    if (mode === "complete") reply(2);
    await new Promise(() => {});
  }
}
`, { mode:0o700 });
  // Exercise the real child and signals, but trigger each timeout only once
  // the server reaches the phase under test. Startup can exceed a second.
  const timers = new Map<number, () => void>();
  const client = stdioCodebaseMemoryClient(executable,
    { indexTimeoutMs:1_000, listTimeoutMs:1_000, killGraceMs:600 },
    (ms, fire) => {
      if (!ms) return;
      const backup = setTimeout(() => { timers.delete(ms); fire(); }, 9_000);
      backup.unref();
      timers.set(ms, () => { clearTimeout(backup); fire(); });
      return backup;
    });
  async function advance(ms: number, marker: "working" | "stopping") {
    const path = join(root, marker);
    for (let i=0; i<500 && !existsSync(path); ++i) await Bun.sleep(10);
    expect(existsSync(path)).toBe(true);
    const fire = timers.get(ms);
    expect(fire).toBeDefined();
    timers.delete(ms);
    fire!();
  }
  return { client, advance };
}

async function expectServerGone(root: string) {
  const pid = readFileSync(join(root, "working"), "utf8");
  const alive = () => existsSync("/proc/" + pid);
  for (let i=0; i<150 && alive(); ++i) await Bun.sleep(10);
  expect(alive()).toBe(false);
  expect(readFileSync(join(root, "stopping"), "utf8")).toBe(pid);
}

test("a repository finishing on the first stop request can still confirm its index", async () => {
  if (process.platform !== "linux") return;
  const root = dir();
  try {
    const { client, advance } = slowServer(root);
    const result = client.indexRepository("cooperative");
    await advance(1_000, "working");
    await result;
    await expectServerGone(root);
    expect(readFileSync(join(root, "stopping"), "utf8")).toBe(readFileSync(join(root, "replied"), "utf8"));
  } finally { rmSync(root, {recursive:true, force:true}); }
}, 15_000);

test("a rebuild ignoring TERM cannot occupy the shared slot forever or save a late success", async () => {
  if (process.platform !== "linux") return;
  const root = dir();
  const next = dir();
  try {
    const { client, advance } = slowServer(root), store = memStore();
    const started = Promise.withResolvers<void>();
    const notices: string[] = [];
    const indexer = makeIndexer({
      async listProjects() { return [{name:"slow",root_path:root},{name:"next",root_path:next}]; },
      async indexRepository(path) {
        if (path === root) {
          started.resolve();
          await client.indexRepository(path);
        }
      },
    }, {waitMs:0, store, fingerprint:() => "fresh", log:m => notices.push(m)});
    store.set(root, "previous");
    const a = indexer.ensureIndexed(root);
    await started.promise;
    const b = indexer.ensureIndexed(next);
    await advance(1_000, "working");
    await advance(2_000, "stopping");
    await Promise.all([a, b]);
    await expectServerGone(root);
    expect(store.get(next)).toBe("fresh");
    expect(store.get(root)).not.toBe("previous");
    expect(notices.some(m => m.includes("timed out"))).toBe(true);
    expect(existsSync(join(root, "replied"))).toBe(false);
  } finally {
    rmSync(root, {recursive:true, force:true});
    rmSync(next, {recursive:true, force:true});
  }
}, 15_000);

test("an unresponsive list call cannot supply projects after its deadline", async () => {
  if (process.platform !== "linux") return;
  const root = dir();
  try {
    const { client, advance } = slowServer(root);
    const result = client.listProjects().catch((e: unknown) => e);
    await advance(1_000, "working");
    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message:"timed out after 1000ms" });
    await advance(600, "stopping");
    await expectServerGone(root);
    expect(existsSync(join(root, "replied"))).toBe(false);
  } finally { rmSync(root, {recursive:true, force:true}); }
}, 15_000);

test("a successful one-shot server ignoring the close request is still reaped", async () => {
  if (process.platform !== "linux") return;
  const root = dir();
  try {
    const { client, advance } = slowServer(root);
    await client.indexRepository("complete");
    await advance(600, "stopping");
    await expectServerGone(root);
    expect(existsSync(join(root, "replied"))).toBe(false);
  } finally { rmSync(root, {recursive:true, force:true}); }
}, 15_000);

test("two dispatches to one folder at once share one index run", async () => {
  const d = dir();
  const { client, calls } = mockClient([], { indexMs: 20 });
  const ix = makeIndexer(client, { store: memStore(), fingerprint: () => "h" });
  const [a, b] = await Promise.all([ix.ensureIndexed(d), ix.ensureIndexed(d)]);
  expect(calls.index).toEqual([d]);
  expect(a.project).toBeTruthy();
  expect(b.project).toBe(a.project);
});

test("listProjects failure: resolves with no project (never throws), and the next dispatch tries again", async () => {
  const d = dir();
  const { client, calls } = mockClient([], { failList: true });
  const ix = makeIndexer(client, { store: memStore(), fingerprint: () => "h" });
  expect(await ix.ensureIndexed(d)).toEqual({});
  await ix.ensureIndexed(d);
  expect(calls.list).toBe(2);
  expect(calls.index).toEqual([]);
});

test("indexRepository failure: resolves with no project, records nothing, retries next time", async () => {
  const d = dir();
  const { client, calls } = mockClient([], { failIndex: true });
  const store = memStore();
  const ix = makeIndexer(client, { store, fingerprint: () => "h" });
  expect(await ix.ensureIndexed(d)).toEqual({});
  await ix.ensureIndexed(d);
  expect(calls.index).toEqual([d, d]);
  expect(store.data.size).toBe(0);
});

test("a failed refresh downgrades the existing index and invalidates its old confirmation", async () => {
  const d = dir();
  const { client } = mockClient([{ name: "home-x", root_path: d }], { failIndex: true });
  const store = memStore();
  store.set(d, "old");
  const ix = makeIndexer(client, { store, fingerprint: () => "new" });
  const index = await ix.ensureIndexed(d);
  expect(index).toEqual({ project: "home-x", unverified: true });
  expect(codebaseMemoryLine(index)).toContain("unverified");
  expect(store.get(d)).not.toBe("old");
});

test("matching is trailing-slash insensitive", async () => {
  const d = dir();
  const { client, calls } = mockClient([{ name: "p", root_path: d + "/" }]);
  const ix = makeIndexer(client, { store: memStore(), fingerprint: () => undefined });
  expect(await ix.ensureIndexed(d)).toEqual({ project: "p", unverified: true });
  expect(calls.index).toEqual([]);
});

test("a hung index never holds a dispatch: ensureIndexed gives up waiting after waitMs, the index goes on, one run is shared", async () => {
  const d = dir();
  const { client, calls } = mockClient([], { indexMs: 300 });
  const ix = makeIndexer(client, { store: memStore(), fingerprint: () => "sha1", waitMs: 40 });
  const t0 = Date.now();
  expect(await ix.ensureIndexed(d)).toEqual({});
  expect(Date.now() - t0).toBeLessThan(250);
  expect(await ix.ensureIndexed(d)).toEqual({}); // the same run, not a second index
  expect(calls.index).toHaveLength(1);
  await new Promise((r) => setTimeout(r, 400));
  expect((await ix.ensureIndexed(d)).project).toBeDefined(); // finished in the background: the next dispatch gets it
});

test("a hung first-index notice (a stuck chat send) never holds a dispatch either", async () => {
  const d = dir();
  const { client } = mockClient([]);
  const ix = makeIndexer(client, { store: memStore(), fingerprint: () => "sha1", waitMs: 40 });
  const t0 = Date.now();
  expect(await ix.ensureIndexed(d, () => new Promise<void>(() => {}))).toEqual({});
  expect(Date.now() - t0).toBeLessThan(250);
});

test("a pending asynchronous HEAD check shares the dispatch timeout and never stores a promise", async () => {
  const path = dir();
  const { client, calls } = mockClient([{ name: "indexed", root_path: path }]);
  const store = memStore();
  store.set(path, "current");
  const head = Promise.withResolvers<string>();
  const indexer = makeIndexer(client, { store, fingerprint: () => head.promise, waitMs: 30 });
  expect(await indexer.ensureIndexed(path)).toEqual({});
  head.resolve("current");
  expect(await indexer.ensureIndexed(path)).toEqual({ project: "indexed" });
  expect(calls.index).toEqual([]);
  expect(store.get(path)).toBe("current");
});

test("the normal launch budget never waits for a slow rebuild, which stays shared", async () => {
  const d = dir();
  const gate = Promise.withResolvers<void>();
  const {client, calls} = mockClient([]);
  const index = client.indexRepository;
  client.indexRepository = async path => { await gate.promise; return index(path); };
  const ix = makeIndexer(client, {store: memStore(), fingerprint: () => "new"});
  try {
    const result = await Promise.race([
      Promise.all([ix.ensureIndexed(d), ix.ensureIndexed(d)]),
      Bun.sleep(750).then(() => "still waiting"),
    ]);
    expect(result).toEqual([{}, {}]);
  } finally { gate.resolve(); }
  expect((await ix.ensureIndexed(d)).project).toBeDefined();
  expect(calls.index).toEqual([d]);
});

test("an index built across a HEAD change is only navigation until a stable rebuild", async () => {
  const d = dir();
  const {client, calls} = mockClient([{name:"sample", root_path:d}]);
  let head = "before";
  const build = client.indexRepository;
  client.indexRepository = async path => {
    await build(path);
    head = "after";
  };
  const store = memStore();
  const indexer = makeIndexer(client, {store, fingerprint:() => head, waitMs:0});
  expect(await indexer.ensureIndexed(d)).toEqual({project:"sample", unverified:true});
  expect(store.get(d)).toBeUndefined();
  expect(await indexer.ensureIndexed(d)).toEqual({project:"sample"});
  expect(store.get(d)).toBe("after");
  expect(calls.index).toEqual([d,d]);
});
