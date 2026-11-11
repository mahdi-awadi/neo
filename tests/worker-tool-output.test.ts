import { uncommittedIn } from "../src/engine/dispatch-report";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, readdirSync, unlinkSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { compactToolOutput, createWorkerToolOutputHook, DEFAULT_WORKER_TOOL_OUTPUT, parseWorkerToolOutputCfg, prepareTestCommand, writeToolOutputArtifact, createWorkspaceOutputArtifacts } from "../src/engine/worker-tool-output";

const cfg = { ...DEFAULT_WORKER_TOOL_OUTPUT, maxChars: 4000 };
const roots: string[] = [];
const root = () => { const p = mkdtempSync(join(tmpdir(), "neo-output-")); roots.push(p); return p; };
afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
const long = "HEAD diagnostic\n" + "🙂abcdef\n".repeat(3000) + "TAIL failure: 2 tests failed\n";
const event = (response: unknown, name = "Bash") => ({ hook_event_name: "PostToolUse" as const, session_id: "s", transcript_path: "unused", cwd: "/unused", tool_name: name, tool_input: {}, tool_response: response, tool_use_id: "../../bad\npath" });
const opts = { signal: new AbortController().signal };

describe("worker output configuration", () => {
  test("defaults, disable, validated bounds and directory", () => {
    expect(parseWorkerToolOutputCfg(undefined)).toEqual(DEFAULT_WORKER_TOOL_OUTPUT);
    expect(parseWorkerToolOutputCfg({ enabled: false }).enabled).toBe(false);
    for (const maxChars of [3999, 128001, NaN, 4000.5, "8000"]) expect(() => parseWorkerToolOutputCfg({ maxChars })).toThrow();
    for (const artifactDir of ["../outside", "a/../b", "bad\npath", "", "/tmp/../elsewhere"]) expect(() => parseWorkerToolOutputCfg({ artifactDir })).toThrow();
    expect(parseWorkerToolOutputCfg({ maxChars: 128000 }).maxChars).toBe(128000);
  });
});

describe("shape-preserving excerpts", () => {
  test("caps combined Bash text with head/tail and retains all status fields", () => {
    const response = { stdout: long, stderr: long, exitCode: 2, interrupted: false, truncated: false, error: true };
    const result = compactToolOutput("Bash", {}, response, cfg);
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    const output = result.output as typeof response;
    expect(output.stdout.length + output.stderr.length).toBeLessThanOrEqual(cfg.maxChars);
    expect(output.stdout).toContain("HEAD diagnostic");
    expect(output.stderr).toContain("TAIL failure");
    expect({ ...output, stdout: "", stderr: "" }).toEqual({ ...response, stdout: "", stderr: "" });
    expect(JSON.parse(result.original)).toEqual(response);
    expect(output.stdout + output.stderr).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  });
  test("preserves MCP images, block order, metadata and errors", () => {
    const image = { type: "image", data: "abc", mimeType: "image/png" };
    const response = { content: [{ type: "text", text: long, annotations: { priority: 1 } }, image, { type: "text", text: "last diagnostic" }], isError: true, _meta: { trace: 1 } };
    const result = compactToolOutput("mcp__example__run", {}, response, cfg);
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    const output = result.output as typeof response;
    expect(output.content[1]).toBe(image);
    expect(output.content[2]).toEqual(response.content[2]);
    expect(output.isError).toBe(true);
    expect(output._meta).toEqual(response._meta);
    expect(output.content[0]).toMatchObject({ annotations: { priority: 1 } });
  });
  test("many MCP text blocks share a single readable artifact marker", async () => {
    const hook = createWorkerToolOutputHook(cfg, { cwd: artifactRepo() });
    const response = { content: Array.from({ length: 100 }, () => ({ type: "text", text: long })), isError: true };
    const result = await hook(event(response, "mcp__example__run"), "id", opts) as any;
    const output = result.hookSpecificOutput.updatedToolOutput;
    expect(output.content).toHaveLength(100);
    expect(output.content.reduce((n: number, b: any) => n + b.text.length, 0)).toBeLessThanOrEqual(cfg.maxChars);
    expect(output.content[0].text).toContain("Full output:");
    expect(output.isError).toBe(true);
  });
  test("unknown shapes, tools, short results and background receipts pass through", () => {
    for (const [tool, response] of [["Read", { stdout: long }], ["TaskOutput", { stdout: long }], ["Bash", { unknown: long }], ["Bash", { stdout: "short" }], ["Bash", { stdout: long, backgroundTaskId: "task1" }], ["Bash", { stdout: long, task_id: "task1" }]] as const) {
      expect(compactToolOutput(tool, {}, response, cfg)).toEqual({ changed: false });
    }
    expect(compactToolOutput("Bash", {}, { stdout: long }, { ...cfg, enabled: false })).toEqual({ changed: false });
  });
});

describe("durable artifacts and SDK hook", () => {
  test("awaits complete private unique artifacts and returns bounded actual model replacement", async () => {
    const cwd = artifactRepo();
    const hook = createWorkerToolOutputHook(cfg, { cwd });
    const response = { stdout: long, stderr: "failure", exitCode: 9, interrupted: true };
    for (let i = 0; i < 2; i++) {
      const result = await hook(event(response), "../../bad", opts);
      expect("async" in result).toBe(false);
      const specific = (result as any).hookSpecificOutput;
      expect(specific.hookEventName).toBe("PostToolUse");
      const output = specific.updatedToolOutput;
      expect(output.exitCode).toBe(9);
      expect(output.interrupted).toBe(true);
      expect(output.stdout.length + output.stderr.length).toBeLessThanOrEqual(cfg.maxChars);
      const match = /Full output: (.+) \(sha256: ([a-f0-9]{64})\)/.exec(output.stdout);
      expect(match).not.toBeNull();
      const path = match![1]!;
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(response);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(join(cwd, cfg.artifactDir))).toHaveLength(2);
  });
  test("write faults preserve original output by declining replacement", async () => {
    const hook = createWorkerToolOutputHook(cfg, { cwd: root(), writeArtifact: async () => { throw new Error("disk fault"); } });
    expect(await hook(event({ stdout: long, exitCode: 1 }), "id", opts)).toEqual({});
  });
  test("symlink directories and traversal never write outside the root", async () => {
    const cwd = root(); const outside = root();
    symlinkSync(outside, join(cwd, "linked"));
    await expect(writeToolOutputArtifact(join(cwd, "linked"), "evidence")).rejects.toThrow();
    expect(readdirSync(outside)).toEqual([]);
    await expect(writeToolOutputArtifact(join(cwd, "x", "..", "linked"), "evidence")).rejects.toThrow();
  });
  test("Read hook never creates recursive artifacts", async () => {
    const cwd = root();
    const hook = createWorkerToolOutputHook(cfg, { cwd });
    expect(await hook(event({ stdout: long }, "Read"), "id", opts)).toEqual({});
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("native Bun reporter composition", () => {
  test("inserts only native flag and preserves shell bytes and markers", () => {
    const command = "NEO_TOOL_USE_ID=abc bun test 'test file.ts' 2>&1 | tee result; status=$?; exit $status";
    expect(prepareTestCommand(command, cfg)).toBe(command); // a downstream consumer keeps the original reporter
    expect(prepareTestCommand("cd /tmp && bun test > out", cfg)).toBe("cd /tmp && bun test --only-failures > out");
    expect(prepareTestCommand("env FOO=1 bun test a.ts", cfg)).toBe("env FOO=1 bun test --only-failures a.ts");
    expect(prepareTestCommand("bun test --only-failures", cfg)).toBe("bun test --only-failures");
    expect(prepareTestCommand("bun test", { ...cfg, testSuccessLines: true })).toBe("bun test");
  });
  test("native reporter preserves real success and failure exit codes", () => {
    const cwd = root();
    for (const succeeds of [true, false]) {
      writeFileSync(join(cwd, "reporter.test.ts"), `import {test, expect} from "bun:test"; test("probe",()=>expect(${succeeds}).toBe(true));`);
      const command = "bun test reporter.test.ts";
      const before = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" });
      const after = spawnSync("bash", ["-c", prepareTestCommand(command, cfg)], { cwd, encoding: "utf8" });
      expect(after.status).toBe(before.status);
      expect(after.status).toBe(succeeds ? 0 : 1);
      expect(after.stderr).toContain(succeeds ? "1 pass" : "1 fail");
    }
  });
  test("does not rewrite data, other runtimes, nested code, heredocs or ambiguous shell", () => {
    for (const command of ["echo 'bun test'", 'printf "%s" "bun test"', "npm test", "bun run test", "bash -c 'bun test'", "cat <<EOF\nbun test\nEOF", "$(echo bun) test", "bun test $(echo --only-failures)", "bun test # comment", "'bun' test", "bun 'test'", "function bun() { echo test; }; bun test", "bun test\\\nfoo", "bun test --only-failures=false"]) {
      expect(prepareTestCommand(command, cfg)).toBe(command);
    }
  });
});

describe("review regressions", () => {
  test("one artifact pointer survives when a different field loses only a few characters", async () => {
    const hook = createWorkerToolOutputHook(cfg, { cwd: artifactRepo() });
    const response = { stdout: "A".repeat(2000), stderr: "B".repeat(2001), exitCode: 1 };
    const result = await hook(event(response), "id", opts) as any;
    const output = result.hookSpecificOutput.updatedToolOutput;
    const text = output.stdout + output.stderr;
    expect(text.length).toBeLessThanOrEqual(cfg.maxChars);
    expect(text.match(/Full output:/g)).toHaveLength(1);
    const path = /Full output: (.+) \(sha256:/.exec(text)![1]!;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(response);
    expect(output.exitCode).toBe(1);
  });
  test("Bash image data is not textual output", () => {
    expect(compactToolOutput("Bash", {}, { stdout: long, stderr: "", isImage: true, interrupted: false }, cfg)).toEqual({ changed: false });
  });
  test("known artifact reads and ambiguous shell artifact reads do not create another artifact", async () => {
    const cwd = root();
    const hook = createWorkerToolOutputHook(cfg, { cwd });
    for (const [tool, tool_input] of [["Bash", { command: `cat ${cfg.artifactDir}/existing.json` }], ["Bash", { command: 'cat "$artifact"' }], ["mcp__filesystem__read_file", { path: join(cwd, cfg.artifactDir, "existing.json") }]] as const) {
      const tool_response = tool === "Bash" ? { stdout: long } : { content: [{ type: "text", text: long }] };
      expect(await hook({ ...event(tool_response, tool), tool_input }, "id", opts)).toEqual({});
    }
    expect(readdirSync(cwd)).toEqual([]);
  });
  test("Bun reporter leaves output consumers and their exit semantics unchanged", () => {
    for (const command of ["bun test 2>&1 | grep -Fq '(pass)'", "bun test | tee result", "bun test |& sed -n 1p"]) expect(prepareTestCommand(command, cfg)).toBe(command);
  });
  test("an existing shared artifact directory is not silently treated as private", async () => {
    const cwd = root(); const artifactRoot = join(cwd, "shared");
    mkdirSync(artifactRoot, { mode: 0o755 });
    await expect(writeToolOutputArtifact(artifactRoot, "evidence")).rejects.toThrow();
    expect(readdirSync(artifactRoot)).toEqual([]);
  });
});


test("absolute artifact configuration also recognizes relative recovery reads", async () => {
  const cwd = root();
  const hook = createWorkerToolOutputHook({ ...cfg, artifactDir: join(cwd, "artifacts") }, { cwd });
  for (const [tool, tool_input] of [["Bash", { command: "cat artifacts/existing.json" }], ["mcp__filesystem__read_file", { path: "artifacts/existing.json" }]] as const) {
    const tool_response = tool === "Bash" ? { stdout: long } : { content: [{ type: "text", text: long }] };
    expect(await hook({ ...event(tool_response, tool), tool_input }, "id", opts)).toEqual({});
  }
  expect(readdirSync(cwd)).toEqual([]);
});

test("artifact roots outside the worker folder decline replacement without writing", async () => {
  const cwd = root(); const outside = root();
  let writes = 0;
  const hook = createWorkerToolOutputHook({ ...cfg, artifactDir: outside }, { cwd, writeArtifact: async () => { writes++; return { path: join(outside, "full.json"), sha256: "a".repeat(64) }; } });
  expect(await hook(event({ stdout: long }), "id", opts)).toEqual({});
  expect(writes).toBe(0);
  expect(readdirSync(outside)).toEqual([]);
});

test("native file-backed receipts retain their existing full-output reference", () => {
  for (const reference of [{ rawOutputPath: "/tmp/native.json" }, { persistedOutputPath: "/tmp/native.txt", persistedOutputSize: 90000 }]) {
    expect(compactToolOutput("Bash", {}, { stdout: long, stderr: "", interrupted: false, ...reference }, cfg)).toEqual({ changed: false });
  }
});

function gitFixture(folder: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`fixture git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
function artifactRepo(): string {
  const folder = root();
  gitFixture(folder, "init", "-q");
  gitFixture(folder, "config", "user.name", "fixture");
  gitFixture(folder, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(folder, "source.ts"), "before\n");
  gitFixture(folder, "add", "source.ts");
  gitFixture(folder, "commit", "-qm", "fixture");
  return folder;
}

describe("artifact Git privacy", () => {
  test("direct writer keeps checkpoints clean and git add -A cannot stage private output", async () => {
    const cwd = artifactRepo();
    await writeToolOutputArtifact(join(cwd, cfg.artifactDir), "private fixture output");
    expect(uncommittedIn(cwd)).toEqual([]);
    gitFixture(cwd, "add", "-A");
    expect(gitFixture(cwd, "diff", "--cached", "--name-only")).toBe("");
    writeFileSync(join(cwd, "source.ts"), "real source change\n");
    expect(uncommittedIn(cwd)).toEqual(["source.ts"]);
    gitFixture(cwd, "add", "-A");
    expect(gitFixture(cwd, "diff", "--cached", "--name-only")).toBe("source.ts");
    expect(existsSync(join(cwd, ".gitignore"))).toBe(false);
  });
  test("worktrees use the common local exclude and escape an exact literal artifact root", async () => {
    const main = artifactRepo(); const worktree = join(root(), "worktree");
    gitFixture(main, "worktree", "add", "-qb", "artifact-fixture", worktree);
    await writeToolOutputArtifact(join(worktree, "output[1]"), "private fixture output");
    expect(readFileSync(join(main, ".git/info/exclude"), "utf8")).toContain("/output\\[1\\]/");
    expect(uncommittedIn(worktree)).toEqual([]);
    mkdirSync(join(worktree, "output1"));
    writeFileSync(join(worktree, "output1", "source.ts"), "real source\n");
    expect(uncommittedIn(worktree)).toEqual(["output1/source.ts"]);
    gitFixture(worktree, "add", "-A");
    expect(gitFixture(worktree, "diff", "--cached", "--name-only")).toBe("output1/source.ts");
  });
  test("unsafe or ineffective local excludes keep original output and create no artifact", async () => {
    for (const mode of ["symlink-file", "symlink-parent", "negated-ignore"] as const) {
      const cwd = artifactRepo(); const outside = root();
      const victim = join(outside, "exclude"); writeFileSync(victim, "keep\n");
      if (mode === "symlink-file") {
        rmSync(join(cwd, ".git/info/exclude")); symlinkSync(victim, join(cwd, ".git/info/exclude"));
      } else if (mode === "symlink-parent") {
        rmSync(join(cwd, ".git/info"), { recursive: true }); symlinkSync(outside, join(cwd, ".git/info"));
      } else writeFileSync(join(cwd, ".gitignore"), "!.neo/\n!.neo/**\n");
      const hook = createWorkerToolOutputHook(cfg, { cwd });
      expect(await hook(event({ stdout: long }), "id", opts)).toEqual({});
      expect(existsSync(join(cwd, ".neo"))).toBe(false);
      expect(readFileSync(victim, "utf8")).toBe("keep\n");
    }
  });
  test("the project root and existing source directories are never broadly excluded", async () => {
    const cwd = artifactRepo();
    const before = readFileSync(join(cwd, ".git/info/exclude"), "utf8");
    const hook = createWorkerToolOutputHook({ ...cfg, artifactDir: "." }, { cwd });
    expect(await hook(event({ stdout: long }), "id", opts)).toEqual({});
    expect(readFileSync(join(cwd, ".git/info/exclude"), "utf8")).toBe(before);
    await expect(writeToolOutputArtifact(cwd, "private fixture output")).rejects.toThrow();
    mkdirSync(join(cwd, "source"), { mode: 0o700 });
    writeFileSync(join(cwd, "source", "real.ts"), "real source\n");
    await expect(writeToolOutputArtifact(join(cwd, "source"), "private fixture output")).rejects.toThrow();
    expect(readFileSync(join(cwd, ".git/info/exclude"), "utf8")).toBe(before);
    expect(uncommittedIn(cwd)).toEqual(["source/real.ts"]);
  });
});


test("incomplete ancestor Git metadata declines output replacement without creating artifacts", async () => {
  const parent = root(); const cwd = join(parent, "worker");
  mkdirSync(join(parent, ".git")); mkdirSync(cwd, { mode: 0o700 });
  const hook = createWorkerToolOutputHook(cfg, { cwd });
  expect(await hook(event({ stdout: long }), "id", opts)).toEqual({});
  expect(readdirSync(cwd)).toEqual([]);
  expect(readdirSync(join(parent, ".git"))).toEqual([]);
});


test("concurrent processes retain distinct local excludes and keep both artifact roots private", async () => {
  const cwd = artifactRepo(); const control = root();
  const modulePath = resolve("src/engine/git-local-exclude.ts");
  const artifactModule = resolve("src/engine/worker-tool-output.ts");
  const childCode = `
    import {existsSync,writeFileSync} from "node:fs";
    import {join} from "node:path";
    import {ensureLocalExclude,nodeLocalExcludeIo} from ${JSON.stringify(modulePath)};
    import {writeToolOutputArtifact} from ${JSON.stringify(artifactModule)};
    const [folder,control,name]=process.argv.slice(1);
    const wait=(file)=>{const until=Date.now()+8000;while(!existsSync(file)){if(Date.now()>until)throw new Error("fixture barrier timeout");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}};
    const io={...nodeLocalExcludeIo,fs:{...nodeLocalExcludeIo.fs,read(path){const text=nodeLocalExcludeIo.fs.read(path);writeFileSync(join(control,name+"-ready"),"");wait(join(control,"release"));return text;}}};
    const result=ensureLocalExclude(folder,"/"+name+"/",io);
    if(result)throw new Error(result.error);
    writeFileSync(join(control,name+"-appended"),"");
    wait(join(control,"artifacts"));
    await writeToolOutputArtifact(join(folder,name),"private fixture "+name);
  `;
  const names = ["artifact-a", "artifact-b"];
  const children = names.map((name) => {
    const child = spawn(process.execPath, ["--no-env-file", "-e", childCode, cwd, control, name], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = ""; child.stderr.on("data", (chunk) => { stderr += chunk; });
    return new Promise<{ code: number | null; stderr: string }>((done) => child.on("close", (code) => done({ code, stderr })));
  });
  const waitFor = async (suffix: string) => {
    const until = Date.now() + 8000;
    while (!names.every((name) => existsSync(join(control, name + suffix)))) {
      if (Date.now() > until) throw new Error("fixture processes did not reach barrier");
      await new Promise((done) => setTimeout(done, 5));
    }
  };
  let results: Array<{ code: number | null; stderr: string }> = [];
  try {
    await waitFor("-ready");
    writeFileSync(join(control, "release"), "");
    await waitFor("-appended");
    const content = readFileSync(join(cwd, ".git/info/exclude"), "utf8");
    expect(content).toContain("/artifact-a/\n");
    expect(content).toContain("/artifact-b/\n");
  } finally {
    writeFileSync(join(control, "release"), "");
    writeFileSync(join(control, "artifacts"), "");
    results = await Promise.all(children);
  }
  for (const result of results) { expect(result.stderr).toBe(""); expect(result.code).toBe(0); }
  expect(uncommittedIn(cwd)).toEqual([]);
  gitFixture(cwd, "add", "-A");
  expect(gitFixture(cwd, "diff", "--cached", "--name-only")).toBe("");
}, 15000);


describe("sealed workspace output registry", () => {
  function registry() {
    const parent = root(); const cwd = join(parent, "session"); mkdirSync(cwd, { mode: 0o700 });
    return { parent, cwd, artifacts: createWorkspaceOutputArtifacts(cwd, cfg) };
  }
  test("only registered launch-local handles provide capped read-only original pages", async () => {
    const a = registry(), b = registry();
    const original = "🙂x".repeat(5000);
    const receipt = await a.artifacts.write(original);
    expect(receipt.reference).toMatch(/^neo-output:[a-f0-9-]{36}$/);
    expect(receipt.path.startsWith(a.parent + "/tool-results/")).toBe(true);
    expect(readdirSync(a.cwd)).toEqual([]);
    for (const ref of [receipt.reference!, receipt.path, "../secret", "neo-output:00000000-0000-0000-0000-000000000000"]) {
      expect(await b.artifacts.read(ref, { offset: 0, limit: 100 })).toEqual({ ok: false, reason: "unknown_ref" });
    }
    const page = await a.artifacts.read(receipt.reference!, { offset: 0, limit: 100000 });
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.text.length).toBeLessThanOrEqual(cfg.maxChars);
    expect(page.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(await a.artifacts.read(receipt.reference!, { offset: 1, limit: 100 })).toEqual({ ok: false, reason: "invalid_range" });
    expect(await a.artifacts.read(receipt.reference!, { offset: -1, limit: 100 })).toEqual({ ok: false, reason: "invalid_range" });
  });
  test("corruption symlinks and hardlink aliases never clear the registered hash", async () => {
    for (const mutate of ["corrupt", "symlink", "hardlink"] as const) {
      const { parent, artifacts } = registry();
      const receipt = await artifacts.write("known original");
      if (mutate === "corrupt") writeFileSync(receipt.path, "other original"); // same byte count
      if (mutate === "symlink") {
        const target = join(parent, "synthetic-target"); writeFileSync(target, "known original");
        unlinkSync(receipt.path); symlinkSync(target, receipt.path);
      }
      if (mutate === "hardlink") linkSync(receipt.path, join(parent, "synthetic-alias"));
      expect(await artifacts.read(receipt.reference!, { offset: 0, limit: 100 })).toEqual({ ok: false, reason: "unavailable" });
    }
  });
});

test('large capture image MCP result preserves exact bytes and never writes a text artifact',async()=>{
 // A valid 1px PNG with a large ancillary tEXt chunk before IEND.
 const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz8AAAAASUVORK5CYII=','base64');
 const body=Buffer.concat([Buffer.from('tEXtComment\0'),Buffer.alloc(12000,65)]);let crc=0xffffffff;
 for(const byte of body){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
 const length=Buffer.alloc(4),checksum=Buffer.alloc(4);length.writeUInt32BE(body.length-4);checksum.writeUInt32BE((crc^0xffffffff)>>>0);
 const png=Buffer.concat([pixel.subarray(0,-12),length,body,checksum,pixel.subarray(-12)]);
 const response={content:[{type:'image',mimeType:'image/png',data:png.toString('base64')}]};let writes=0;
 const hook=createWorkerToolOutputHook(cfg,{cwd:root(),writeArtifact:async()=>{writes++;throw Error('image must not become text');}});
 expect(response.content[0]!.data.length).toBeGreaterThan(cfg.maxChars*3);
 expect(await hook(event(response,'mcp__neo_workspace__workspace_capture'),'capture-id',opts)).toEqual({});
 expect(Buffer.from(response.content[0]!.data,'base64')).toEqual(png);expect(writes).toBe(0);
});
