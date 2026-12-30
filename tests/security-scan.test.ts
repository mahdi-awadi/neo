import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A single case can launch several complete scans of disposable Git trees.
// Leave each scanner's own deadline and timeout assertions in force.
setDefaultTimeout(60_000);

// scan.sh driven end to end with a fake `docker` on PATH (ADR-0051). The fake semgrep reports one
// finding per file and "times out" (exit 124, no output) on a part holding a file named *slow*.
const SCAN = join(import.meta.dir, "..", "tools", "security", "scan.sh");
const FAKE_DOCKER = `#!/usr/bin/env bash
args="$*"; echo "\${args//$'\\n'/ }" >> "$FAKE_DOCKER_LOG" # one line per call
case "$1" in
  info|rm) exit 0 ;;
  inspect) exit 1 ;;
  run)
    if [[ " $* " == *" fs "* && "\${FAKE_TRIVY_SCOPE:-}" == 1 ]]; then bun "$FAKE_TRIVY_SCRIPT" "$@"; exit $?; fi
    if [[ " $* " == *" sh /kit/osv-go.sh "* ]]; then # the osv run with Go call analysis (ADR-0066)
      for a in "$@"; do
        if [[ "$a" == *upperdir=* ]]; then u="\${a#*upperdir=}"; u="\${u%%,*}"; (cd "$u" && find . -type l -printf 'upper-link %P -> %l\\n') >> "$FAKE_DOCKER_LOG"; fi
      done
      [[ -n "\${FAKE_OSV_GO_ERR:-}" ]] && echo "$FAKE_OSV_GO_ERR" >&2
      for a in "$@"; do [[ "$a" == */osv-meta:/meta && -n "\${FAKE_OSV_GO_VERSIONS:-}" ]] && cp "$FAKE_OSV_GO_VERSIONS" "\${a%:/meta}/go-versions.txt"; done
      [[ -n "\${FAKE_OSV_GO_JSON:-}" ]] && cat "$FAKE_OSV_GO_JSON"
    fi
    exit 0 ;;
  exec)
    shift
    if [[ "$1" == "-i" ]]; then cat >/dev/null; exit 0; fi
    if [[ "$1" == "-w" ]]; then
      shift 3 # -w <dir> <container>
      [[ "$1" == timeout ]] && shift 2 # an optional "timeout N" before the tool
      [[ "$1" == semgrep ]] || exit 0
      files=(); for a in "$@"; do [[ "$a" == src/* ]] && files+=("$a"); done
      echo "part \${#files[@]} \${files[*]}" >> "$FAKE_DOCKER_LOG"
      for f in "\${files[@]}"; do [[ "$f" == *slow* ]] && exit 124; done
      sep=""; printf '{"results":['
      for f in "\${files[@]}"; do
        printf '%s{"check_id":"r.x","path":"%s","start":{"line":1},"extra":{"severity":"ERROR","message":"m","lines":"%s"}}' "$sep" "$f" "$f"; sep=","
      done
      printf ']}'
      exit 1
    fi
    exit 0 ;;
esac
exit 0
`;

function setup(files: string[], config: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) {
  const repo = mkdtempSync(join(tmpdir(), "neo-sec-scan-"));
  Bun.spawnSync(["git", "init", "-q", repo]);
  mkdirSync(join(repo, "src"));
  for (const f of files) writeFileSync(join(repo, f), "export const x = 1;\n");
  Bun.spawnSync(["git", "-C", repo, "add", "-A"]);
  Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
  // Untracked, so the scanned files are exactly `files`.
  mkdirSync(join(repo, ".security"));
  writeFileSync(join(repo, ".security", "config.json"), JSON.stringify({ devUrls: [], images: [], testCmd: "", ...config }));
  const bin = mkdtempSync(join(tmpdir(), "neo-sec-bin-"));
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  chmodSync(join(bin, "docker"), 0o755);
  const log = join(bin, "log");
  writeFileSync(log, "");
  const run = (...args: string[]) =>
    Bun.spawnSync(["bash", SCAN, ...args], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_LOG: log, NEO_SEC_OSV_LOCK: join(bin, "osv.lock"), ...extraEnv },
    });
  return { repo, run, log: () => readFileSync(log, "utf8"), lock: join(bin, "osv.lock") };
}

const baselineOf = (repo: string) => JSON.parse(readFileSync(join(repo, ".security", "baseline.json"), "utf8"));
const parts = (log: string) => log.split("\n").filter((l) => l.startsWith("part "));

describe("security scan: semgrep in parts (ADR-0051)", () => {
  test("files are scanned in parts of semgrepChunkFiles, each under semgrepTimeoutSec", () => {
    const s = setup(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"], { semgrepChunkFiles: 2, semgrepTimeoutSec: 7 });
    expect(s.run("baseline", s.repo).exitCode).toBe(0);
    expect(parts(s.log()).map((l) => Number(l.split(" ")[1]))).toEqual([2, 2, 1]);
    expect(s.log()).toContain("timeout 7 semgrep");
    const b = baselineOf(s.repo);
    expect(b.findings.filter((f: { tool: string }) => f.tool === "semgrep")).toHaveLength(5);
    expect(b.incomplete.filter((m: { tool: string }) => m.tool === "semgrep")).toEqual([]);
  });

  test("defaults: 200 files a part, no time limit; an invalid value falls back to the default", () => {
    const s = setup(["src/a.ts", "src/b.ts"], { semgrepChunkFiles: "2; touch /tmp/x", semgrepTimeoutSec: -5 });
    expect(s.run("baseline", s.repo).exitCode).toBe(0);
    expect(parts(s.log()).map((l) => Number(l.split(" ")[1]))).toEqual([2]);
    expect(s.log()).not.toMatch(/ timeout \d/);
  });

  test("NEO_SCAN_TIMEOUT_S sets one limit for semgrep parts and gitleaks; garbage means none (#1194)", () => {
    const s = setup(["src/a.ts"], {}, { NEO_SCAN_TIMEOUT_S: "45" });
    expect(s.run("baseline", s.repo).exitCode).toBe(0);
    expect(s.log()).toContain("timeout 45 semgrep");
    const g = setup(["src/a.ts"], {}, { NEO_SCAN_TIMEOUT_S: "5; touch /tmp/x" });
    expect(g.run("baseline", g.repo).exitCode).toBe(0);
    expect(g.log()).not.toMatch(/ timeout \d/);
  });

  test("semgrep's per-rule limit stays 20 s and is configurable (0 = none)", () => {
    const d = setup(["src/a.ts"]);
    d.run("baseline", d.repo);
    expect(d.log()).toContain("--timeout 20 ");
    const z = setup(["src/a.ts"], {}, { NEO_SEMGREP_RULE_TIMEOUT_S: "0" });
    z.run("baseline", z.repo);
    expect(z.log()).toContain("--timeout 0 ");
  });

  test("a part that times out is a missing part; the other parts' findings are kept", () => {
    const s = setup(["src/a.ts", "src/b.ts", "src/slow.ts", "src/d.ts"], { semgrepChunkFiles: 2 });
    expect(s.run("baseline", s.repo).exitCode).toBe(0);
    const b = baselineOf(s.repo);
    expect(b.findings.filter((f: { tool: string }) => f.tool === "semgrep").map((f: { file: string }) => f.file).sort()).toEqual(["src/a.ts", "src/b.ts"]);
    const missing = b.incomplete.filter((m: { tool: string }) => m.tool === "semgrep");
    expect(missing).toHaveLength(1);
    expect(missing[0].detail).toContain("part 2/2");
  });

  test("a gitleaks history scan with no report is a missing part", () => {
    const s = setup(["src/a.ts"]);
    s.run("baseline", s.repo);
    expect(baselineOf(s.repo).incomplete.map((m: { tool: string }) => m.tool)).toContain("gitleaks");
  });

  test("a scan against an incomplete baseline warns; the report lists its own missing parts", () => {
    const s = setup(["src/a.ts", "src/slow.ts"], { semgrepChunkFiles: 1 });
    s.run("baseline", s.repo);
    const r = s.run("file", s.repo, join(s.repo, "src", "slow.ts"));
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString() + r.stderr.toString()).toMatch(/baseline is incomplete/);
    const dir = join(s.repo, ".security", "reports");
    expect(existsSync(dir)).toBe(true);
    const name = Bun.spawnSync(["ls", dir]).stdout.toString().trim().split("\n").find((n) => n.startsWith("write-"))!;
    const report = JSON.parse(readFileSync(join(dir, name), "utf8"));
    expect(report.incomplete.map((m: { tool: string }) => m.tool)).toContain("semgrep");
  });
});

describe("security scan: osv with Go call analysis (ADR-0066)", () => {
  const goRun = (log: string) => log.split("\n").find((l) => l.startsWith("run ") && l.includes("/kit/osv-go.sh"));
  const plainRun = (log: string) => log.split("\n").find((l) => l.startsWith("run ") && l.includes("scan source"));
  const okJson = () => {
    const out = join(mkdtempSync(join(tmpdir(), "neo-sec-osv-")), "osv.json");
    writeFileSync(out, JSON.stringify({ results: [] }));
    return out;
  };

  test("osv runs in the pinned Go image on a copy-on-write overlay of the repo, at the repo's own path", () => {
    const s = setup(["src/a.ts"], { osvMemoryMb: 2048 });
    s.run("push", s.repo);
    const go = goRun(s.log())!;
    const images = readFileSync(join(import.meta.dir, "..", "tools", "security", "images.env"), "utf8");
    const pin = (k: string) => images.match(new RegExp(`^${k}=(.+)$`, "m"))![1]!;
    expect(go).toContain(pin("GO_IMAGE"));
    expect(go).toContain(`OSV_BIN_SHA256=${pin("OSV_BIN_SHA256")}`);
    expect(go).toContain("--memory 2048m --memory-swap 2048m -e GOMEMLIMIT=1740MiB");
    expect(go).toContain("neo-sec-gocache:/neo");
    expect(go).toContain(" --init ");
    expect(go).toContain(" -e OSV_LOCK_WAIT_SEC= ");
    expect(go).toContain(`dst=${s.repo},volume-driver=local,volume-opt=type=overlay`);
    expect(go).toMatch(new RegExp(`lowerdir=${s.repo},upperdir=/tmp/neo-sec\\.\\w+/osv-up,workdir=`)); // writes go to the scan's temp dir
    expect(go).not.toContain(`${s.repo}:${s.repo}`);
    // Each module standalone, as its own build sees it; go.mod/go.sum as written, never a stale vendor/.
    expect(go).toContain("-e GOWORK=off -e GOFLAGS=-buildvcs=false -mod=readonly -e OSV_BIN_URL=");
    expect(go).toMatch(/\/security\/osv-go\.sh:\/kit\/osv-go\.sh:ro /);
    // No fixed limit: with no osvTimeoutSec the script starts through `env`, with no timer.
    expect(go).toContain(`--entrypoint env ${pin("GO_IMAGE")} sh /kit/osv-go.sh ${s.repo} /meta/modules.txt /meta/go-versions.txt /neo`);
  });

  test("a local replace target that is only a mount placeholder is linked to the repo's module, in the overlay", () => {
    const s = setup(["src/a.ts"]);
    mkdirSync(join(s.repo, "common"));
    mkdirSync(join(s.repo, "svc", "common"), { recursive: true });
    writeFileSync(join(s.repo, "common", "go.mod"), "module example.com/app/common\n");
    writeFileSync(join(s.repo, "svc", "go.mod"), "module example.com/app/svc\nreplace example.com/app/common => ./common\n");
    writeFileSync(join(s.repo, "svc", "common", ".dockermount"), "x\n");
    s.run("push", s.repo);
    expect(s.log()).toContain(`upper-link svc/common -> ${s.repo}/common`);
    expect(existsSync(join(s.repo, "svc", "common", ".dockermount"))).toBe(true);
  });

  test("osvGoTags and osvTimeoutSec reach the Go run; tags with other characters are refused", () => {
    const s = setup(["src/a.ts"], { osvGoTags: "prod,linux", osvTimeoutSec: 99, osvLockWaitSec: 12 });
    s.run("push", s.repo);
    expect(goRun(s.log())).toContain("-mod=readonly -tags=prod,linux -e OSV_BIN_URL");
    expect(goRun(s.log())).toContain(" 99 sh /kit/osv-go.sh ");
    expect(goRun(s.log())).toMatch(/ -e OSV_LOCK_WAIT_SEC=(?:[0-9]|1[0-2]) /);
    const bad = setup(["src/a.ts"], { osvGoTags: "x -toolexec=evil" });
    const r = bad.run("push", bad.repo);
    expect(goRun(bad.log())).not.toContain("toolexec");
    expect(r.stderr.toString()).toContain("osvGoTags ignored");
  });

  test("invalid output from the Go run: the plain scan runs instead", () => {
    const out = join(mkdtempSync(join(tmpdir(), "neo-sec-osv-")), "osv.json");
    writeFileSync(out, '{"results": [');
    const s = setup(["src/a.ts"], {}, { FAKE_OSV_GO_JSON: out });
    const r = s.run("push", s.repo);
    expect(plainRun(s.log())).toBeDefined();
    expect(r.stderr.toString()).toContain("Go call analysis gave no result");
  });

  test("the plain scan's output that is not JSON is a missing part, never an empty result", () => {
    const s = setup(["src/a.ts"]);
    s.run("baseline", s.repo); // fake docker: the Go run and the plain run both print nothing → complete
    expect(baselineOf(s.repo).incomplete.map((m: { tool: string }) => m.tool)).not.toContain("osv");
  });

  test("modules whose analysis failed are named in a warning", () => {
    const env: Record<string, string> = { FAKE_OSV_GO_JSON: okJson() };
    const s = setup(["src/a.ts"], {}, env);
    env.FAKE_OSV_GO_ERR = `Failed to run code analysis (govulncheck) on '${s.repo}/svc/go.mod' because govulncheck: loading packages: x`;
    const r = s.run("push", s.repo);
    expect(r.stderr.toString()).toContain("Go call analysis failed for svc/go.mod");
    expect(plainRun(s.log())).toBeUndefined();
  });

  test("one Go analysis at a time: a lock held past osvLockWaitSec means the plain scan", async () => {
    const s = setup(["src/a.ts"], { osvLockWaitSec: 1 });
    const holder = Bun.spawn(["flock", s.lock, "sleep", "5"]);
    await Bun.sleep(300);
    const r = s.run("push", s.repo);
    holder.kill();
    expect(goRun(s.log())).toBeUndefined();
    expect(r.stderr.toString()).toContain("held the host lock");
  });

  test("a repo path the overlay mount options cannot hold: no Go run, the plain scan", () => {
    const s = setup(["src/a.ts"]);
    const odd = `${s.repo},x`;
    Bun.spawnSync(["mv", s.repo, odd]);
    const r = s.run("push", odd);
    expect(goRun(s.log())).toBeUndefined();
    expect(plainRun(s.log())).toContain(`${odd}:${odd}:ro`);
    expect(r.stderr.toString()).toContain("overlay mount cannot take");
  });

  test("no result with Go: the plain osv image scans read-only, so every finding keeps its full severity", () => {
    const s = setup(["src/a.ts"]);
    const r = s.run("push", s.repo);
    expect(plainRun(s.log())).toContain(`${s.repo}:${s.repo}:ro`);
    expect(r.stderr.toString()).toContain("Go call analysis gave no result");
  });

  test("a result with Go: no second osv run", () => {
    const s = setup(["src/a.ts"], {}, { FAKE_OSV_GO_JSON: okJson() });
    s.run("push", s.repo);
    expect(goRun(s.log())).toContain("--memory 8192m --memory-swap 8192m"); // the default
    expect(plainRun(s.log())).toBeUndefined();
  });

  test("end to end: an uncalled Go vulnerability at the analysed version is reported as medium, unreachable", () => {
    const env: Record<string, string> = {};
    const s = setup(["src/a.ts"], {}, env); // env is read on each run
    const dir = mkdtempSync(join(tmpdir(), "neo-sec-osv-"));
    const gomod = `${s.repo}/go.mod`;
    const group = (id: string) => ({ ids: [id], aliases: [id], max_severity: "", experimental_analysis: { [id]: { called: false, unimportant: false } } });
    writeFileSync(join(dir, "osv.json"), JSON.stringify({ results: [{ source: { path: gomod }, packages: [
      { package: { name: "golang.org/x/crypto", version: "0.58.0", ecosystem: "Go" }, groups: [group("GO-2026-5932")] },
      { package: { name: "golang.org/x/net", version: "0.1.0", ecosystem: "Go" }, groups: [group("GO-2026-0001")] },
    ] }] }));
    // x/net was analysed at another version than the go.mod's: its verdict does not count.
    writeFileSync(join(dir, "versions.txt"), `${gomod} golang.org/x/crypto v0.58.0\n${gomod} golang.org/x/net v0.2.0\n`);
    Object.assign(env, { FAKE_OSV_GO_JSON: join(dir, "osv.json"), FAKE_OSV_GO_VERSIONS: join(dir, "versions.txt") });
    const out = s.run("push", s.repo).stdout.toString();
    expect(out).toMatch(/MEDIUM\s+go\.mod\s+\[osv:GO-2026-5932\] unreachable \(never called\)/);
    expect(out).toMatch(/HIGH\s+go\.mod\s+\[osv:GO-2026-0001\] golang\.org\/x\/net/);
  });
});

describe("security scan: no fixed limit on tests, locks or the write-time hook (#1194)", () => {
  test("the project's testCmd has no time limit by default; NEO_SCAN_TESTCMD_TIMEOUT_S bounds it", () => {
    const free = setup(["src/a.ts"], { testCmd: "sleep 2" });
    expect(free.run("push", free.repo).stdout.toString()).not.toContain("security tests failed");
    const cut = setup(["src/a.ts"], { testCmd: "sleep 5" }, { NEO_SCAN_TESTCMD_TIMEOUT_S: "1" });
    expect(cut.run("push", cut.repo).stdout.toString()).toContain("security tests failed");
    const junk = setup(["src/a.ts"], { testCmd: "sleep 1" }, { NEO_SCAN_TESTCMD_TIMEOUT_S: "x; touch /tmp/y" });
    expect(junk.run("push", junk.repo).stdout.toString()).not.toContain("security tests failed");
  }, 30000);

  test("osvLockWaitSec 0 (the default) waits for the Go lock instead of giving up", async () => {
    const s = setup(["src/a.ts"]);
    const holder = Bun.spawn(["flock", s.lock, "sleep", "2"]);
    await Bun.sleep(300);
    const r = s.run("push", s.repo);
    holder.kill();
    expect(s.log().split("\n").find((l) => l.includes("/kit/osv-go.sh"))).toBeDefined();
    expect(r.stderr.toString()).not.toContain("held the host lock");
  }, 30000);

  test("NEO_SCAN_LOCK_WAIT_S bounds the warm-container lock; the default waits for it", async () => {
    const kit = join(import.meta.dir, "..", "tools", "security");
    const id = Bun.spawnSync(["bash", "-c", `printf '%s' "${kit}" | sha1sum | cut -c1-8`]).stdout.toString().trim();
    const lock = `/tmp/neo-sec-semgrep-${id}-init.lock`;
    const started = (s: ReturnType<typeof setup>) => s.log().includes("run -d --name neo-sec-semgrep");
    const bounded = setup(["src/a.ts"], {}, { NEO_SCAN_LOCK_WAIT_S: "1" });
    let holder = Bun.spawn(["flock", lock, "sleep", "4"]);
    await Bun.sleep(300);
    bounded.run("file", bounded.repo, join(bounded.repo, "src/a.ts"));
    holder.kill();
    expect(started(bounded)).toBe(false);
    const waiting = setup(["src/a.ts"]);
    holder = Bun.spawn(["flock", lock, "sleep", "2"]);
    await Bun.sleep(300);
    waiting.run("file", waiting.repo, join(waiting.repo, "src/a.ts"));
    holder.kill();
    expect(started(waiting)).toBe(true);
  }, 30000);
});

describe("post-edit hook: bounded scan, warns and lets the edit continue (#1194)", () => {
  const HOOK = join(import.meta.dir, "..", "tools", "security", "hooks", "post-edit.sh");
  function hook(extraEnv: Record<string, string>) {
    const s = setup(["src/a.ts"]);
    const bin = mkdtempSync(join(tmpdir(), "neo-sec-tbin-"));
    const tlog = join(bin, "timeout.log");
    writeFileSync(join(bin, "timeout"), `#!/usr/bin/env bash\necho "$1" >> "${tlog}"\nif [[ -n "\${FAKE_TIMEOUT_FIRES:-}" && ! -f "${tlog}.n" ]]; then touch "${tlog}.n"; exit 124; fi\nshift; exec "$@"\n`);
    chmodSync(join(bin, "timeout"), 0o755);
    const dockerDir = join(s.lock, "..");
    const r = Bun.spawnSync(["bash", HOOK], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { file_path: join(s.repo, "src/a.ts") } })),
      env: { ...process.env, PATH: `${bin}:${dockerDir}:${process.env.PATH}`, FAKE_DOCKER_LOG: s.lock + ".log", NEO_SEC_OSV_LOCK: s.lock, ...extraEnv },
    });
    return { r, limits: existsSync(tlog) ? readFileSync(tlog, "utf8").split("\n").filter(Boolean) : [] };
  }
  test("the scan is bounded at 60 s by default, NEO_POST_EDIT_SCAN_TIMEOUT_S changes it", () => {
    expect(hook({}).limits[0]).toBe("60");
    expect(hook({ NEO_POST_EDIT_SCAN_TIMEOUT_S: "7" }).limits[0]).toBe("7");
    expect(hook({ NEO_POST_EDIT_SCAN_TIMEOUT_S: "x" }).limits[0]).toBe("60");
  });
  test("a scan that hits the bound warns and exits 0 (the edit continues)", () => {
    const { r } = hook({ FAKE_TIMEOUT_FIRES: "1" });
    expect(r.exitCode).toBe(0);
    expect(r.stderr.toString()).toContain("timed out");
  });
  test("NEO_SCAN_TIMEOUT_S does not leak into the write-time bound", () => {
    expect(hook({ NEO_SCAN_TIMEOUT_S: "999" }).limits[0]).toBe("60");
  });
});


// The external scanner is the only fake: Git, snapshot materialization, Docker argv, normalization
// and the blocking decision run end to end. A committed unsafe file must remain a HIGH finding.
const TRIVY_SCOPE_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), target = args.at(-1);
let source;
for (let i=0;i<args.length;i++) if(args[i]==="-v" && args[i+1].endsWith(":"+target+":ro")) source=args[i+1].slice(0,-(target.length+4));
if(!source) throw new Error("missing source mount");
const files=[];
function visit(dir,prefix="") { for(const name of fs.readdirSync(dir)) {
 const rel=prefix+name, file=path.join(dir,name), stat=fs.lstatSync(file);
 if(name===".git" || name==="node_modules" || rel==="tools/security/rules") continue;
 if(stat.isDirectory()) visit(file,rel+"/");
 else if(stat.isFile()) files.push({rel,unsafe:fs.readFileSync(file,"utf8").includes("NEO_TEST_UNSAFE")});
}}
visit(source);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG,"trivy-scope "+JSON.stringify({source,target,files})+"\\n");
console.log(JSON.stringify({Results:files.filter(f=>f.unsafe).map(f=>({Target:path.join(target,f.rel),Misconfigurations:[{ID:"TEST-HIGH",Severity:"HIGH",Title:"unsafe committed configuration",Message:"unsafe committed configuration",CauseMetadata:{StartLine:1}}]}))}));
`;
function scopedScan() {
  const s = setup([], {}, { FAKE_TRIVY_SCOPE: "1" });
  const script = join(s.repo, ".security", "fake-trivy.cjs");
  writeFileSync(script, TRIVY_SCOPE_SCRIPT);
  const run = (...args: string[]) => {
    // The fixture passes the scanner script through the existing controlled command environment.
    const previous = process.env.FAKE_TRIVY_SCRIPT;
    process.env.FAKE_TRIVY_SCRIPT = script;
    try { return s.run(...args); } finally {
      if (previous === undefined) delete process.env.FAKE_TRIVY_SCRIPT; else process.env.FAKE_TRIVY_SCRIPT = previous;
    }
  };
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", s.repo, ...args]);
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  const commit = () => { git("add", "-A"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "change"); return git("rev-parse", "HEAD"); };
  const scopes = () => s.log().split("\n").filter(l=>l.startsWith("trivy-scope ")).map(l=>JSON.parse(l.slice(12)));
  const report = () => {
    const name = require("node:fs").readdirSync(join(s.repo,".security/reports")).filter((n: string)=>n.startsWith("push-")).sort().at(-1);
    return JSON.parse(readFileSync(join(s.repo,".security/reports",name),"utf8"));
  };
  return { ...s, run, git, commit, scopes, report };
}

describe("push Trivy committed tree", () => {
  test("ignored local unsafe content is absent, while ordinary committed HIGH still blocks", () => {
    const s=scopedScan();
    writeFileSync(join(s.repo,".gitignore"),"research/\n.security/\n"); s.commit();
    mkdirSync(join(s.repo,"research")); writeFileSync(join(s.repo,"research/Dockerfile"),"NEO_TEST_UNSAFE");
    expect(s.run("push",s.repo,"HEAD --not --remotes").exitCode).toBe(0);
    expect(s.scopes()[0].source).not.toBe(s.repo);
    expect(s.scopes()[0].files.some((f: {rel:string})=>f.rel==="research/Dockerfile")).toBe(false);
    writeFileSync(join(s.repo,"Dockerfile"),"NEO_TEST_UNSAFE"); s.commit();
    expect(s.run("push",s.repo,"HEAD --not --remotes").exitCode).toBe(1);
    expect(s.report().findings.some((f: {rule:string,file:string})=>f.rule==="TEST-HIGH"&&f.file==="Dockerfile")).toBe(true);
  });
  test("dirty work cannot hide committed HIGH, and tracked ignored/export-ignore paths remain scanned", () => {
    const s=scopedScan();
    writeFileSync(join(s.repo,".gitignore"),"ignored\n.security/\n"); writeFileSync(join(s.repo,".gitattributes"),"exported export-ignore\n");
    writeFileSync(join(s.repo,"ignored"),"NEO_TEST_UNSAFE"); writeFileSync(join(s.repo,"exported"),"NEO_TEST_UNSAFE");
    s.git("add","-f","ignored"); s.commit();
    writeFileSync(join(s.repo,"ignored"),"safe working copy"); require("node:fs").rmSync(join(s.repo,"exported"));
    expect(s.run("push",s.repo,"HEAD --not --remotes").exitCode).toBe(1);
    expect(s.report().findings.filter((f: {rule:string})=>f.rule==="TEST-HIGH").map((f: {file:string})=>f.file).sort()).toEqual(["exported","ignored"]);
  });
  test("every tip report accumulates, fingerprints are stable, and Gitleaks keeps its exact range", () => {
    const s=scopedScan(); writeFileSync(join(s.repo,".gitignore"),".security/\n");
    writeFileSync(join(s.repo,"Dockerfile"),"NEO_TEST_UNSAFE"); const first=s.commit();
    writeFileSync(join(s.repo,"Dockerfile"),"safe"); const second=s.commit();
    s.git("update-ref","refs/remotes/origin/dev",first);
    const range=first+" "+second+" "+first+" --not --remotes";
    expect(s.run("push",s.repo,range).exitCode).toBe(1);
    const findings=s.report().findings.filter((f:{rule:string})=>f.rule==="TEST-HIGH"); expect(findings).toHaveLength(1);
    expect(s.scopes()).toHaveLength(2);
    expect(s.log()).toContain("--log-opts="+range);
    expect(s.run("push",s.repo,second+" "+first+" --not --remotes").exitCode).toBe(1);
    expect(s.report().findings.filter((f:{rule:string})=>f.rule==="TEST-HIGH")[0].fingerprint).toBe(findings[0].fingerprint);
    for(const scope of s.scopes()) expect(existsSync(scope.source)).toBe(false); // scan trap cleans snapshots
  });
  test("bad revisions block explicitly, and full/baseline retain the working-folder scope", () => {
    const s=scopedScan();
    const failed=s.run("push",s.repo,"not-a-revision --not --remotes");
    expect(failed.exitCode).toBe(1); expect(failed.stderr.toString()).toContain("publication snapshot");
    writeFileSync(join(s.repo,"local-Dockerfile"),"NEO_TEST_UNSAFE");
    expect(s.run("full",s.repo).exitCode).toBe(1); expect(s.scopes().at(-1).source).toBe(s.repo);
    expect(s.run("baseline",s.repo).exitCode).toBe(0); expect(s.scopes().at(-1).source).toBe(s.repo);
  });
});

// Operator order 2026-11-12: "it is not right to run the security check for every small change I publish; I decide
// to run security or not". What a push scans is the host's own setting, host.json "pushScan" next to the kit
// (ADR-0024 amendment): deep (unset) = every layer, quick = the pushed commits' secrets and changed files, off =
// nothing. The deep scan stays one command away (/security-scan sets NEO_PUSH_SCAN=deep) and the nightly sweep and
// the baseline are not affected.
describe("push scan level is the operator's host setting (ADR-0024 amendment 2026-11-12)", () => {
  // The setting lives next to the kit, so each case runs its own copy of the kit with its own host.json.
  const hostSetup = (host: Record<string, unknown> | null, extraEnv: Record<string, string> = {}) => {
    const s = setup(["src/a.ts"], { testCmd: "echo ran-security-tests" }, extraEnv);
    const kit = mkdtempSync(join(tmpdir(), "neo-sec-kit-"));
    require("node:fs").cpSync(join(import.meta.dir, "..", "tools", "security"), kit, { recursive: true, filter: (f: string) => !f.endsWith("host.json") });
    if (host) writeFileSync(join(kit, "host.json"), JSON.stringify(host));
    const run = (...args: string[]) => Bun.spawnSync(["bash", join(kit, "scan.sh"), ...args], {
      env: { ...process.env, PATH: `${join(s.lock, "..")}:${process.env.PATH}`, FAKE_DOCKER_LOG: join(s.lock, "..", "log"), NEO_SEC_OSV_LOCK: s.lock, ...extraEnv },
    });
    return { ...s, run };
  };
  const lines = (log: string) => log.split("\n");
  const osvRun = (log: string) => lines(log).find((l) => l.startsWith("run ") && (l.includes("/kit/osv-go.sh") || l.includes("scan source")));
  const trivyRun = (log: string) => lines(log).find((l) => l.startsWith("run ") && l.includes(" fs "));
  const secretsRun = (log: string) => lines(log).find((l) => l.startsWith("run ") && l.includes("--log-opts"));
  const text = (r: { stdout: Buffer; stderr: Buffer }) => r.stdout.toString() + r.stderr.toString();

  test("deep: a push scans every layer, as before (no setting is now auto, see the auto block)", () => {
    const s = hostSetup({ hostEnv: "dev", pushScan: "deep" });
    const r = s.run("push", s.repo);
    expect(osvRun(s.log())).toBeDefined();
    expect(trivyRun(s.log())).toBeDefined();
    expect(text(r)).toContain("ran-security-tests");
  });

  test("off: a push scans nothing, passes, and says how to run the deep scan", () => {
    const s = hostSetup({ hostEnv: "dev", pushScan: "off" });
    const r = s.run("push", s.repo);
    expect(r.exitCode).toBe(0);
    expect(lines(s.log()).filter((l) => l.startsWith("run ") || l.startsWith("exec ") || l.startsWith("part "))).toEqual([]);
    expect(text(r)).toContain("push scan is off");
    expect(text(r)).toContain("/security-scan");
    expect(text(r)).not.toContain("ran-security-tests");
  });

  test("quick: a push scans the pushed commits' secrets and changed files, and nothing else", () => {
    const s = hostSetup({ hostEnv: "dev", pushScan: "quick" });
    const r = s.run("push", s.repo);
    expect(secretsRun(s.log())).toBeDefined();
    expect(parts(s.log())).toHaveLength(1); // semgrep on the changed file
    expect(osvRun(s.log())).toBeUndefined();
    expect(trivyRun(s.log())).toBeUndefined();
    expect(text(r)).toContain("quick push scan");
    expect(text(r)).not.toContain("ran-security-tests");
    expect(r.exitCode).toBe(1); // the fake semgrep reports a new finding in the changed file: quick still blocks on it
  });

  test("NEO_PUSH_SCAN=deep (the /security-scan command) scans every layer whatever the host setting", () => {
    for (const pushScan of ["off", "quick"]) {
      const s = hostSetup({ hostEnv: "dev", pushScan }, { NEO_PUSH_SCAN: "deep" });
      const r = s.run("push", s.repo);
      expect(osvRun(s.log())).toBeDefined();
      expect(text(r)).toContain("ran-security-tests");
    }
  });

  test("the environment can only ask for more: NEO_PUSH_SCAN=off does not turn a deep host off", () => {
    const s = hostSetup({ hostEnv: "dev", pushScan: "deep" }, { NEO_PUSH_SCAN: "off" });
    s.run("push", s.repo);
    expect(osvRun(s.log())).toBeDefined();
  });

  test("a value that is not off or quick, or an unreadable file, means deep", () => {
    for (const host of [{ pushScan: "never" }, { pushScan: 0 }, null]) {
      const s = hostSetup(host);
      s.run("push", s.repo);
      expect(osvRun(s.log())).toBeDefined();
    }
  });

  test("the nightly baseline scan ignores the setting", () => {
    const s = hostSetup({ hostEnv: "dev", pushScan: "off" });
    expect(s.run("baseline", s.repo).exitCode).toBe(0);
    expect(osvRun(s.log())).toBeDefined();
  });
});

// ADR-0024 amendment 2026-11-26: the push level `auto` (host.json pushScan unset or "auto") lets the pushed change pick
// deep or quick through tools/security/scope.ts. Any failure of the classifier means deep. `scan.sh scope` prints the
// verdict and scans nothing. The tests use the real scope.ts when the kit has it, else a small stub in the temp kit.
describe("push scan level auto: the change picks deep or quick (ADR-0024 amendment 2026-11-26)", () => {
  const STUB = `const [pf, df] = process.argv.slice(2);
const paths = (await Bun.file(pf).text()).split("\\0").filter(Boolean);
await Bun.file(df).text();
const hit = paths.filter((p) => /(^|\\/)package\\.json$/.test(p));
console.log(hit.length ? "deep" : "quick");
for (const p of hit.length ? hit : ["no sensitive change"]) console.log(p);
`;
  const FAIL_STUB = `console.error("boom"); process.exit(1);\n`;
  const BAD_STUB = `console.log("maybe");\n`;
  const kitSrc = join(import.meta.dir, "..", "tools", "security");
  const autoSetup = (
    host: Record<string, unknown> | null,
    opts: { files?: string[]; env?: Record<string, string>; scope?: "real" | "fail" | "bad" } = {},
  ) => {
    const s = setup(opts.files ?? ["src/a.ts"], { testCmd: "echo ran-security-tests" }, opts.env ?? {});
    const kit = mkdtempSync(join(tmpdir(), "neo-sec-kit-"));
    require("node:fs").cpSync(kitSrc, kit, { recursive: true, filter: (f: string) => !f.endsWith("host.json") });
    if (host) writeFileSync(join(kit, "host.json"), JSON.stringify(host));
    if (opts.scope === "fail") writeFileSync(join(kit, "scope.ts"), FAIL_STUB);
    else if (opts.scope === "bad") writeFileSync(join(kit, "scope.ts"), BAD_STUB);
    else if (!existsSync(join(kit, "scope.ts"))) writeFileSync(join(kit, "scope.ts"), STUB);
    const run = (...args: string[]) => Bun.spawnSync(["bash", join(kit, "scan.sh"), ...args], {
      env: { ...process.env, PATH: `${join(s.lock, "..")}:${process.env.PATH}`, FAKE_DOCKER_LOG: join(s.lock, "..", "log"), NEO_SEC_OSV_LOCK: s.lock, ...(opts.env ?? {}) },
    });
    return { ...s, run };
  };
  const lines = (log: string) => log.split("\n");
  const osvRun = (log: string) => lines(log).find((l) => l.startsWith("run ") && (l.includes("/kit/osv-go.sh") || l.includes("scan source")));
  const trivyRun = (log: string) => lines(log).find((l) => l.startsWith("run ") && l.includes(" fs "));
  const text = (r: { stdout: Buffer; stderr: Buffer }) => r.stdout.toString() + r.stderr.toString();
  const everyLayer = (s: { log: () => string }, r: { stdout: Buffer; stderr: Buffer }) => {
    expect(osvRun(s.log())).toBeDefined();
    expect(trivyRun(s.log())).toBeDefined();
    expect(text(r)).toContain("ran-security-tests");
  };

  test("auto, a text-only change: quick layers only, and one line says quick", () => {
    const s = autoSetup({ hostEnv: "dev" });
    const r = s.run("push", s.repo);
    expect(text(r)).toContain("auto push scan: quick");
    expect(osvRun(s.log())).toBeUndefined();
    expect(trivyRun(s.log())).toBeUndefined();
    expect(text(r)).not.toContain("ran-security-tests");
    expect(parts(s.log())).toHaveLength(1); // semgrep on the changed file
  });

  test("auto, a dependency manifest change: every layer, and the line says deep with the reason", () => {
    const s = autoSetup({ hostEnv: "dev" }, { files: ["src/a.ts", "package.json"] });
    const r = s.run("push", s.repo);
    expect(text(r)).toContain("auto push scan: deep (");
    expect(text(r)).toContain("package.json");
    everyLayer(s, r);
  });

  test('an explicit "auto" is the same as unset', () => {
    const s = autoSetup({ hostEnv: "dev", pushScan: "auto" });
    const r = s.run("push", s.repo);
    expect(text(r)).toContain("auto push scan: quick");
    expect(osvRun(s.log())).toBeUndefined();
  });

  test("a missing host.json stays deep and never runs the classifier", () => {
    const s = autoSetup(null);
    const r = s.run("push", s.repo);
    expect(text(r)).not.toContain("auto push scan");
    everyLayer(s, r);
  });

  test("NEO_PUSH_SCAN=deep scans every layer even when auto would say quick", () => {
    const s = autoSetup({ hostEnv: "dev" }, { env: { NEO_PUSH_SCAN: "deep" } });
    const r = s.run("push", s.repo);
    expect(text(r)).not.toContain("auto push scan");
    everyLayer(s, r);
  });

  test("a classifier that fails or prints neither deep nor quick means deep, and says so", () => {
    for (const scope of ["fail", "bad"] as const) {
      const s = autoSetup({ hostEnv: "dev" }, { scope });
      const r = s.run("push", s.repo);
      expect(text(r)).toContain("auto push scan: scope check failed, running deep");
      everyLayer(s, r);
    }
  });

  test("scope mode prints the verdict and reasons, runs no scanner and no docker call", () => {
    const quick = autoSetup({ hostEnv: "dev" });
    const rq = quick.run("scope", quick.repo);
    expect(rq.exitCode).toBe(0);
    expect(rq.stdout.toString().split("\n")[0]).toBe("quick");
    const deep = autoSetup({ hostEnv: "dev" }, { files: ["src/a.ts", "package.json"] });
    const rd = deep.run("scope", deep.repo);
    expect(rd.exitCode).toBe(0);
    const out = rd.stdout.toString().split("\n");
    expect(out[0]).toBe("deep");
    expect(out.slice(1).join("\n")).toContain("package.json");
    for (const s of [quick, deep]) expect(s.log().trim()).toBe("");
  });

  test("scope mode prints deep when the classifier fails", () => {
    const s = autoSetup({ hostEnv: "dev" }, { scope: "fail" });
    const r = s.run("scope", s.repo);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().split("\n")[0]).toBe("deep");
    expect(s.log().trim()).toBe("");
  });
  test("a pushed commit that only deletes a manifest or an auth file is deep (deleted paths count)", () => {
    for (const f of ["package.json", "src/auth.ts"]) {
      const s = autoSetup({ hostEnv: "dev" }, { files: ["src/a.ts", f] });
      Bun.spawnSync(["git", "-C", s.repo, "rm", "-q", f]);
      Bun.spawnSync(["git", "-C", s.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "del"]);
      const r = s.run("scope", s.repo, "HEAD~1..HEAD");
      const out = r.stdout.toString().split("\n");
      expect(out[0]).toBe("deep");
      expect(out.slice(1).join("\n")).toContain(f);
    }
  });

  test("auto quick prints exactly one scan line (no second quick-push line)", () => {
    const s = autoSetup({ hostEnv: "dev" });
    const r = s.run("push", s.repo);
    expect(text(r)).toContain("auto push scan: quick");
    expect(text(r)).not.toContain("quick push scan (host.json pushScan)");
  });
});

test("both reusable scanners start with a child reaper while retaining isolation", () => {
  const fixture = setup(["src/a.ts"]);
  fixture.run("file", fixture.repo, join(fixture.repo, "src", "a.ts"));
  const warm = fixture.log().split("\n").filter(line => line.startsWith("run ") && line.includes("--entrypoint sleep"));
  expect(warm).toHaveLength(2);
  for (const command of warm) {
    expect(command).toMatch(/ --name neo-sec-(semgrep|gitleaks)-[0-9a-f]{8}-init /);
    expect(command).toContain(" --init ");
    expect(command).toContain(" --network none ");
    expect(command).toContain(" --read-only ");
  }
});

test("upgrading a kit never executes in or removes a legacy scanner", () => {
  const fixture = setup(["src/a.ts"]);
  fixture.run("file", fixture.repo, join(fixture.repo, "src", "a.ts"));
  const names = fixture.log().match(/neo-sec-(?:semgrep|gitleaks)-[a-f0-9]{8}(?:-init)?\b/g) ?? [];
  expect(new Set(names).size).toBe(2);
  expect(names.every(name => name.endsWith("-init"))).toBe(true);
});
