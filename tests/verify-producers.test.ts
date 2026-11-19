// verify-producers.ts (W1 T15, ADR-0085): the evidence producers, run through the real verify() on real temp git
// repos, with a fake `run`, fake `review`, fake `securityScan` and a temp evidence store.
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { AcceptanceItem } from "../src/engine/acceptance";
import type { ReviewInput, ReviewResult, SecuritySignals } from "../src/engine/review";
import type { RunCommandResult } from "../src/engine/run-command";
import type { Claim, Verification, WorkKind } from "../src/engine/verdict";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps, type VerifyGit, type VerifyInput, type ProducerCtx } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { createEvidenceStore } from "../src/engine/verify-hub";
import { fileKind } from "../src/engine/file-kind";
import type { VerifyFiles, CaptureFile } from "../src/engine/verify-files";
import { workerFixable } from "../src/engine/verify-finish";
import { testerGate, type AppRequestRecord, type TesterInput, type TesterItemResult, type TesterResult } from "../src/engine/tester";
import { makeProducers, type HeldOutSuite, type ProducerDeps } from "../src/engine/verify-producers";
import { realPolicyGit, resolvePolicy, type Frozen } from "../src/engine/verify-policy";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpg-body")]);

interface Repo { dir: string; base: string; head: string }
function mkRepo(policy: Record<string, unknown>, change?: (dir: string) => void): Repo {
  const dir = tmp("neo-prod-") + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({
    version: 1, checks: [{ name: "unit", run: ["unit-test"] }], paths: { tests: ["tests/**"], docs: ["docs/**", "**/*.md"] }, ...policy,
  }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  (change ?? ((d) => writeFileSync(join(d, "src.ts"), "export const x = 1;\n")))(dir);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

interface Call { argv: string[]; cwd: string; seen?: boolean }
interface Rig {
  cfg: VerifyCfg; deps: VerifyDeps; calls: Call[]; rows: Verification[]; reviewCalls: ReviewInput[];
  scanCalls: Array<{ worktree: string; files: string[] }>; storeDir: string; heldRoot: string;
}
interface RigOpts {
  failCmds?: string[]; review?: (i: ReviewInput) => ReviewResult; scan?: SecuritySignals | "throw";
  suite?: HeldOutSuite; git?: Partial<VerifyGit>; cfg?: Partial<VerifyCfg>; noStore?: boolean; seeWhen?: (c: Call) => boolean;
  /** ADR-0115: more producer deps (tester, startApp, sizeRules, testerGate). */
  extra?: Partial<ProducerDeps>;
}
function rig(o: RigOpts = {}): Rig {
  const heldRoot = tmp("neo-held-");
  const storeDir = tmp("neo-store-");
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("neo-wt-"), heldOut: { root: heldRoot }, ...o.cfg };
  const calls: Call[] = [];
  const rows: Verification[] = [];
  const reviewCalls: ReviewInput[] = [];
  const scanCalls: Rig["scanCalls"] = [];
  const git: VerifyGit = { ...realVerifyGit(cfg), ...o.git };
  const run: VerifyDeps["run"] = async (argv, opts) => {
    const call: Call = { argv, cwd: opts.cwd };
    if (o.seeWhen) call.seen = o.seeWhen(call);
    calls.push(call);
    const r: RunCommandResult = { exit: (o.failCmds ?? []).includes(argv.join(" ")) ? 1 : 0, stdout: "out", stderr: (o.failCmds ?? []).includes(argv.join(" ")) ? "boom error" : "", timedOut: false, truncated: false, durationMs: 1 };
    return r;
  };
  const deps: VerifyDeps = {
    cfg, run, git,
    policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    heldOutAvailable: () => o.suite !== undefined,
    producers: makeProducers({
      git,
      ...(o.noStore ? {} : {
        evidenceStore: {
          put(orderId: string, file: string) {
            const dir = join(storeDir, orderId);
            mkdirSync(dir, { recursive: true });
            const to = join(dir, basename(file));
            copyFileSync(file, to);
            return { ref: to, sha256: createHash("sha256").update(Buffer.from(Bun.file(file).size + "")).digest("hex") };
          },
        },
      }),
      ...(o.suite ? { heldOut: () => o.suite } : {}),
      ...(o.review ? { review: async (i: ReviewInput) => { reviewCalls.push(i); return o.review!(i); } } : {}),
      ...(o.scan ? { securityScan: async (worktree: string, files: string[]) => { scanCalls.push({ worktree, files }); if (o.scan === "throw") throw new Error("scan broke"); return o.scan as SecuritySignals; } } : {}),
      ...(o.extra ?? {}),
    }),
    record: (v) => { rows.push(v); return rows.length; },
    slot: createVerifySlots(1), now: Date.now,
  };
  return { cfg, deps, calls, rows, reviewCalls, scanCalls, storeDir, heldRoot };
}

function frozenAt(r: Repo, cfg: VerifyCfg): Frozen {
  const p = resolvePolicy(r.dir, r.base, realPolicyGit, cfg);
  if (p.kind !== "ok") throw new Error(JSON.stringify(p));
  return { kind: "frozen", hash: p.hash, policy: p.policy };
}
function input(r: Repo, g: Rig, over: Partial<VerifyInput> & { workKind?: WorkKind } = {}): VerifyInput {
  return {
    orderId: "ord-12345678", project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "chore", size: "quick",
    brief: "do it", baseSha: r.base, frozen: frozenAt(r, g.cfg), acceptance: [], trigger: "settle", ...over,
  };
}
const claim = (over: Partial<Claim> = {}): Claim => ({ status: "ready", summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [], ...over });
const okReview: ReviewResult = { called: true, deficiencies: [], costUsd: 0 };

afterEach(() => clearVerifyCache());

describe("acceptance (AC 1.9.2)", () => {
  const items: AcceptanceItem[] = [
    { id: "a1", text: "t1", kind: "required-auto", check: ["accept-one"] },
    { id: "a2", text: "t2", kind: "required-auto", check: ["accept-two"] },
    { id: "a3", text: "human", kind: "required-human" },
  ];
  test("a passing auto check is an engine pass; a failing one fails the verification and earns none", async () => {
    const r = mkRepo({ checks: [{ name: "unit", run: ["unit-test"] }, { name: "accept-one", run: ["accept-one"] }, { name: "accept-two", run: ["accept-two"] }] });
    const g = rig({ failCmds: ["accept-two"] });
    const v = (await verify(input(r, g, { acceptance: items }), g.deps)) as Verification & { acceptancePasses?: string[] };
    expect(v.required).toContain("acceptance");
    expect(v.result).toBe("fail");
    expect(v.acceptancePasses).toEqual(["a1"]);
    expect(v.evidence.filter((e) => e.kind === "acceptance").map((e) => [e.name, e.ok])).toEqual([["a1", true], ["a2", false]]);
    expect(g.calls.map((c) => c.argv.join(" "))).toContain("accept-two");
  });
  test("all auto items pass -> pass with every id", async () => {
    const r = mkRepo({});
    const g = rig();
    const v = (await verify(input(r, g, { acceptance: items }), g.deps)) as Verification & { acceptancePasses?: string[] };
    expect(v.result).toBe("pass");
    expect(v.acceptancePasses).toEqual(["a1", "a2"]);
  });
});

describe("migration (AC 1.5.4)", () => {
  const withGroup = { groups: { migration: [{ name: "mig", run: ["mig-check"] }] } };
  test("no claim.migration.compat -> blocked", async () => {
    const r = mkRepo(withGroup);
    const g = rig({ review: () => okReview });
    const v = await verify(input(r, g, { workKind: "migration", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("migration");
    expect(v.reason).toContain("compat");
    expect(g.reviewCalls).toHaveLength(0);
  });
  test("no migration group -> blocked", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => okReview });
    const v = await verify(input(r, g, { workKind: "migration", size: "standard", claim: claim({ migration: { compat: "backward", reason: "additive" } }) }), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("migration checks not declared");
  });
  test("compat plus group -> runs the group and passes; the claim is worker evidence", async () => {
    const r = mkRepo(withGroup);
    const g = rig({ review: () => okReview });
    const v = await verify(input(r, g, { workKind: "migration", size: "standard", claim: claim({ migration: { compat: "forward_only", reason: "drops a column" } }) }), g.deps);
    expect(v.result).toBe("pass");
    expect(g.calls.map((c) => c.argv.join(" "))).toContain("mig-check");
    const compat = v.evidence.find((e) => e.kind === "migration" && e.source === "worker");
    expect(compat?.note).toContain("forward_only");
    expect(v.evidence.find((e) => e.name === "mig" && e.source === "engine")?.ok).toBe(true);
  });
  test("a failing migration command fails", async () => {
    const r = mkRepo(withGroup);
    const g = rig({ failCmds: ["mig-check"], review: () => okReview });
    const v = await verify(input(r, g, { workKind: "migration", size: "standard", claim: claim({ migration: { compat: "backward", reason: "x" } }) }), g.deps);
    expect(v.result).toBe("fail");
  });
});

describe("contract (AC 1.5.5)", () => {
  test("no contract group -> blocked", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => okReview });
    const v = await verify(input(r, g, { workKind: "contract", size: "standard" }), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("contract checks not declared");
  });
  test("group declared -> exit codes decide", async () => {
    const r = mkRepo({ groups: { contract: [{ name: "pact", run: ["pact-verify"] }] } });
    const ok = rig({ review: () => okReview });
    expect((await verify(input(r, ok, { workKind: "contract", size: "standard" }), ok.deps)).result).toBe("pass");
    clearVerifyCache();
    const bad = rig({ failCmds: ["pact-verify"], review: () => okReview });
    const v = await verify(input(r, bad, { workKind: "contract", size: "standard" }), bad.deps);
    expect(v.result).toBe("fail");
    expect(bad.reviewCalls).toHaveLength(0);
  });
});

describe("captures (AC 1.5.3, 1.5.7)", () => {
  interface Cap { screen: string; phase: "before" | "after"; locale: string; dir: "rtl" | "ltr"; file: string; consoleErrors: number; failedRequests: number; new?: boolean }
  const cap = (screen: string, phase: "before" | "after", locale: string, over: Partial<Cap> = {}): Cap => ({
    screen, phase, locale, dir: locale === "ar" ? "rtl" : "ltr", file: `${screen}-${phase}-${locale}.png`, consoleErrors: 0, failedRequests: 0, ...over,
  });
  const full = (screen = "home"): Cap[] => [cap(screen, "before", "ar"), cap(screen, "before", "en"), cap(screen, "after", "ar"), cap(screen, "after", "en")];
  /** Writes the inbox in the run folder and returns its path. */
  function inbox(r: Repo, caps: Cap[], files: Record<string, Buffer> = {}): string {
    const dir = join(r.dir, ".neo/evidence", "ord-1234");
    mkdirSync(dir, { recursive: true });
    for (const c of caps) writeFileSync(join(dir, c.file), files[c.file] ?? PNG);
    writeFileSync(join(dir, "captures.json"), JSON.stringify({ captures: caps }));
    return dir;
  }
  const ui = (r: Repo, g: Rig, evidenceInbox?: string) => input(r, g, { workKind: "ui", size: "quick", ...(evidenceInbox ? { evidenceInbox } : {}) });
  const policy = { paths: { tests: ["tests/**"], docs: ["docs/**"], ui: ["src/**"] }, ui: { locales: ["ar", "en"] } };

  function privateCapture(o: { manifest?: string; capture?: CaptureFile; maxBytes?: number; failStore?: boolean } = {}) {
    const root = tmp("neo-private-capture-");
    if (o.failStore) writeFileSync(join(root, "unusable"), "not a directory");
    const concrete = createEvidenceStore(() => o.failStore ? join(root, "unusable") : root);
    const caps = [cap("home", "after", "ar", { new: true }), cap("home", "after", "en", { new: true })];
    const forbidden = (): never => { throw new Error("unexpected canonical operation"); };
    let removed = false;
    let pathPuts = 0;
    const files: VerifyFiles = {
      restoreFrozenFiles: forbidden, writeContract: forbidden, overlayHeldOut: forbidden,
      removeJunit: forbidden, readJunit: forbidden, existingFiles: forbidden, captureFingerprint: forbidden,
      captureManifest: () => ({ text: o.manifest ?? JSON.stringify({ captures: caps }) }),
      captureFile: (_inbox, name) => o.capture ?? {
        bytes: name.endsWith("ar.png") ? PNG : JPG,
        sha256: createHash("sha256").update(name.endsWith("ar.png") ? PNG : JPG).digest("hex"),
        // An inaccessible private path must never be opened by the concrete store.
        canonicalPath: "/private-worker/capture-that-does-not-exist.png",
      },
      removeInbox: () => { removed = true; },
    };
    const producer = makeProducers({ files, git: realVerifyGit(DEFAULT_VERIFY_CFG), evidenceStore: {
      put: () => { pathPuts++; throw new Error("path put must never be called"); },
      putBytes: concrete.putBytes,
    } }).captures!;
    const ctx: ProducerCtx = {
      input: { orderId: "ord-private", project: "private", folder: "/private-worker", repoFolder: "/private-worker",
        workKind: "ui", size: "quick", brief: "capture", frozen: { kind: "none", why: "invalid", detail: "private capture unit context" },
        acceptance: [], trigger: "settle", evidenceInbox: "/private-worker/inbox" },
      cfg: { ...DEFAULT_VERIFY_CFG, ...(o.maxBytes === undefined ? {} : { captures: { ...DEFAULT_VERIFY_CFG.captures, maxBytes: o.maxBytes } }) },
      head: "head", baseSha: "base", touched: [], diff: "", findings: [], evidence: [],
      exec: forbidden, execOut: forbidden, prepare: forbidden, registerWorktree: forbidden, release: forbidden,
    };
    return { root, producer, ctx, removed: () => removed, pathPuts: () => pathPuts };
  }

  test("private captures persist through the REAL byte store without opening private paths", async () => {
    const g = privateCapture();
    const out = await g.producer(g.ctx);
    expect(out.blocked).toBeUndefined();
    expect(out.unavailable).toBeUndefined();
    expect(out.evidence).toHaveLength(2);
    for (const [i, bytes, ext, mime] of [[0, PNG, "png", "image/png"], [1, JPG, "jpg", "image/jpeg"]] as const) {
      const ev = out.evidence[i]!;
      const sha = createHash("sha256").update(bytes).digest("hex");
      expect(ev.sha256).toBe(sha);
      expect(ev.ref).toBe(join(g.root, "ord-private", `${sha}.${ext}`));
      expect(readFileSync(ev.ref!)).toEqual(bytes);
      expect(fileKind(ev.ref!, readFileSync(ev.ref!)).mime).toBe(mime);
    }
    expect(g.pathPuts()).toBe(0);
    expect(g.removed()).toBe(false);
    await out.cleanup!();
    expect(g.removed()).toBe(true);
  });

  test("private captures keep malformed, missing, oversize, image, and snapshot hash checks", async () => {
    for (const options of [
      { manifest: "{bad json" },
      { capture: { problem: "missing capture" } },
      { maxBytes: 1 },
      { capture: { bytes: Buffer.from("not an image"), sha256: "wrong" } },
    ]) {
      const g = privateCapture(options);
      const out = await g.producer(g.ctx);
      expect(out.blocked).toStartWith("missing evidence: captures");
      expect(readdirSync(g.root)).toEqual([]);
      expect(g.pathPuts()).toBe(0);
    }
    const badHash = privateCapture({ capture: { bytes: PNG, sha256: "wrong" } });
    expect((await badHash.producer(badHash.ctx)).unavailable).toContain("snapshot hash mismatch");
    const failed = privateCapture({ failStore: true });
    expect((await failed.producer(failed.ctx)).unavailable).toContain("cannot store capture");
    expect(readdirSync(failed.root)).toEqual(["unusable"]);
    expect(readFileSync(join(failed.root, "unusable"), "utf8")).toBe("not a directory");
  });

  test("complete valid captures pass: copied to the store with sha256, inbox deleted", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const dir = inbox(r, full());
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("pass");
    const caps = v.evidence.filter((e) => e.kind === "capture");
    expect(caps).toHaveLength(4);
    expect(caps.every((e) => e.source === "worker" && e.ok && e.ref && /^[0-9a-f]{64}$/.test(e.sha256 ?? ""))).toBe(true);
    expect(readdirSync(join(g.storeDir, "ord-12345678")).sort()).toHaveLength(4);
    expect(existsSync(dir)).toBe(false);
  });
  test("finding 5: a blocked result is not replayed once the inbox is fixed (same head, same order)", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const a = await verify(ui(r, g), g.deps);
    expect(a.result).toBe("blocked");
    const dir = inbox(r, full());
    const b = await verify(ui(r, g, dir), g.deps);
    expect(b.result).toBe("pass");
  });
  test("finding 5: the inbox survives a verification that did not pass overall", async () => {
    const r = mkRepo(policy);
    const g = rig({ failCmds: ["unit-test"] });
    const dir = inbox(r, full());
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("fail");
    expect(existsSync(dir)).toBe(true);
  });
  test("a JPEG is accepted", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const caps = full().map((c) => ({ ...c, file: c.file.replace(".png", ".jpg") }));
    const dir = inbox(r, caps, Object.fromEntries(caps.map((c) => [c.file, JPG])));
    expect((await verify(ui(r, g, dir), g.deps)).result).toBe("pass");
  });
  test("no inbox or no manifest -> blocked", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const a = await verify(ui(r, g), g.deps);
    expect(a.result).toBe("blocked");
    expect(a.reason).toStartWith("missing evidence: captures");
    clearVerifyCache();
    const empty = join(r.dir, ".neo/evidence/ord-1234");
    mkdirSync(empty, { recursive: true });
    const b = await verify(ui(r, g, empty), g.deps);
    expect(b.result).toBe("blocked");
    expect(b.reason).toStartWith("missing evidence: captures");
  });
  test("an invalid manifest -> blocked", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const dir = join(r.dir, ".neo/evidence/ord-1234");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "captures.json"), "{not json");
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("captures");
  });
  test("no ar after -> blocked", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const dir = inbox(r, full().filter((c) => !(c.phase === "after" && c.locale === "ar")));
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("home");
    expect(v.reason).toContain("ar");
  });
  test("no before (and not new) -> blocked; new:true needs none", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const afters = full().filter((c) => c.phase === "after");
    const dir = inbox(r, afters);
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("before");
    clearVerifyCache();
    const dir2 = inbox(r, afters.map((c) => ({ ...c, new: true })));
    expect((await verify(ui(r, g, dir2), g.deps)).result).toBe("pass");
  });
  test("an ar capture marked ltr -> blocked", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const dir = inbox(r, full().map((c) => (c.locale === "ar" ? { ...c, dir: "ltr" as const } : c)));
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("rtl");
  });
  test("a non-image file -> blocked and nothing is stored or deleted", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const caps = full();
    const dir = inbox(r, caps, { [caps[0]!.file]: Buffer.from("<html>not an image</html>") });
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain(caps[0]!.file);
    expect(existsSync(g.storeDir + "/ord-12345678")).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });
  test("an over-size file and too many files -> blocked", async () => {
    const r = mkRepo(policy);
    const small = rig({ cfg: { captures: { maxFiles: 24, maxBytes: 10 } } });
    const v = await verify(ui(r, small, inbox(r, full())), small.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("bytes");
    clearVerifyCache();
    const few = rig({ cfg: { captures: { maxFiles: 2, maxBytes: 10_485_760 } } });
    const w = await verify(ui(r, few, inbox(r, full())), few.deps);
    expect(w.result).toBe("blocked");
    expect(w.reason).toContain("at most 2");
  });
  test("a file path that leaves the inbox -> blocked", async () => {
    const r = mkRepo(policy);
    const g = rig();
    writeFileSync(join(r.dir, "outside.png"), PNG);
    const caps = full().map((c, i) => (i === 0 ? { ...c, file: "../../../outside.png" } : c));
    const dir = join(r.dir, ".neo/evidence/ord-1234");
    mkdirSync(dir, { recursive: true });
    for (const c of caps.slice(1)) writeFileSync(join(dir, c.file), PNG);
    writeFileSync(join(dir, "captures.json"), JSON.stringify({ captures: caps }));
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("outside");
  });
  test("more console errors after than before -> fail, naming the screen", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const caps = full().map((c) => (c.phase === "after" && c.locale === "en" ? { ...c, consoleErrors: 3 } : c));
    const v = await verify(ui(r, g, inbox(r, caps)), g.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("the change adds 3 console errors on home");
  });
  test("more failed requests after than before -> fail; equal or fewer pass", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const worse = full().map((c) => (c.phase === "after" && c.locale === "ar" ? { ...c, failedRequests: 2 } : c));
    const v = await verify(ui(r, g, inbox(r, worse)), g.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("the change adds 2 failed requests on home");
    clearVerifyCache();
    const same = full().map((c) => ({ ...c, consoleErrors: 2 }));
    expect((await verify(ui(r, g, inbox(r, same)), g.deps)).result).toBe("pass");
  });
  test("the default locales are ar and en when the policy lists none", async () => {
    const r = mkRepo({ paths: { tests: ["tests/**"], docs: [], ui: ["src/**"] } });
    const g = rig();
    const dir = inbox(r, full().filter((c) => c.locale === "en"));
    const v = await verify(ui(r, g, dir), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("ar");
  });
  test("whole-number counts only", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const v = await verify(ui(r, g, inbox(r, full().map((c) => ({ ...c, consoleErrors: -1 })))), g.deps);
    expect(v.result).toBe("blocked");
  });
});

describe("held-out (AC 1.10.1, 1.10.2, 1.10.4)", () => {
  const policy = { heldOut: true };
  const mkSuite = (): HeldOutSuite => {
    const overlay = tmp("neo-overlay-");
    writeFileSync(join(overlay, "suite.test.ts"), "// held-out\n");
    return { overlayDir: overlay, run: [["held-run", "one"], ["held-run", "two"]], timeoutMs: 5000 };
  };
  test("no suite -> no heldout evidence", async () => {
    const r = mkRepo(policy);
    const g = rig();
    const v = await verify(input(r, g), g.deps);
    expect(v.required).not.toContain("heldout");
    expect(v.evidence.some((e) => e.kind === "heldout")).toBe(false);
  });
  test("a policy without heldOut: true -> none even with a suite", async () => {
    const r = mkRepo({});
    const g = rig({ suite: mkSuite() });
    const v = await verify(input(r, g), g.deps);
    expect(v.evidence.some((e) => e.kind === "heldout")).toBe(false);
  });
  test("runs at base + code-only patch + overlay under <root>/.work; private; worktree removed", async () => {
    const r = mkRepo({ ...policy, checks: [{ name: "unit", run: ["unit-test"] }] }, (d) => {
      mkdirSync(join(d, "tests"), { recursive: true });
      writeFileSync(join(d, "tests/own.test.ts"), "// worker test\n");
      writeFileSync(join(d, "src.ts"), "export const x = 1;\n");
    });
    const g = rig({
      suite: mkSuite(),
      seeWhen: (c) => c.argv[0] === "held-run" && existsSync(join(c.cwd, "src.ts")) && existsSync(join(c.cwd, "suite.test.ts")) && !existsSync(join(c.cwd, "tests/own.test.ts")),
    });
    const creations:unknown[]=[];const add=g.deps.git.worktreeAdd;
    g.deps.git.worktreeAdd=(...args)=>{creations.push(args[4]);return add(...args);};
    const v = await verify(input(r, g), g.deps);
    expect(creations[0]).toEqual({purpose:'verification-public',reviewedOrderId:input(r,g).orderId});
    expect(creations.slice(1).every((m:any)=>m?.purpose==='held-out')).toBe(true);
    expect(creations.length).toBeGreaterThan(1);
    expect(v.result).toBe("pass");
    expect(v.required).toContain("heldout");
    const held = g.calls.filter((c) => c.argv[0] === "held-run");
    expect(held).toHaveLength(2);
    for (const c of held) {
      expect(c.cwd.startsWith(join(g.heldRoot, ".work"))).toBe(true);
      expect(c.seen).toBe(true);
    }
    const ev = v.evidence.filter((e) => e.kind === "heldout");
    expect(ev).toHaveLength(2);
    expect(ev.every((e) => e.private === true && e.source === "engine")).toBe(true);
    expect(existsSync(held[0]!.cwd)).toBe(false);
    expect(sh(r.dir, "worktree", "list").split("\n")).toHaveLength(1);
  });
  test("finding 4: the code-only patch applies for a MODIFIED file (full context)", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const r = mkRepo(policy, (d) => writeFileSync(join(d, "a.txt"), lines));
    const base = r.head; // the long file is at the base
    writeFileSync(join(r.dir, "a.txt"), lines.replace("line 15", "line 15 changed"));
    sh(r.dir, "commit", "-qam", "modify");
    const rr = { dir: r.dir, base, head: sh(r.dir, "rev-parse", "HEAD") };
    const g = rig({
      suite: mkSuite(),
      seeWhen: (c) => c.argv[0] === "held-run" && readFileSync(join(c.cwd, "a.txt"), "utf8").includes("line 15 changed"),
    });
    const v = await verify(input(rr, g), g.deps);
    expect(v.reason).not.toContain("does not apply");
    expect(v.result).toBe("pass");
    expect(g.calls.filter((c) => c.argv[0] === "held-run").every((c) => c.seen)).toBe(true);
  });
  test("a failing suite -> fail; the follow-up says only how many", async () => {
    const r = mkRepo(policy);
    const g = rig({ suite: mkSuite(), failCmds: ["held-run two"] });
    const v = await verify(input(r, g), g.deps);
    expect(v.result).toBe("fail");
    const { failureBrief } = await import("../src/engine/verify");
    const brief = failureBrief(v, { n: 1, of: 2 });
    expect(brief).toContain("1 private check failed");
    expect(brief).not.toContain("held-run");
    expect(brief).not.toContain("boom");
  });
  test("a code-only patch that does not apply -> unavailable, never pass", async () => {
    const r = mkRepo(policy);
    const g = rig({ suite: mkSuite(), git: { apply: () => false } });
    const v = await verify(input(r, g), g.deps);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("held-out");
    expect(g.calls.some((c) => c.argv[0] === "held-run")).toBe(false);
    expect(sh(r.dir, "worktree", "list").split("\n")).toHaveLength(1);
  });
  test("a second worktree that cannot be made -> unavailable", async () => {
    const r = mkRepo(policy);
    const g = rig({ suite: mkSuite() });
    let n = 0;
    const real = g.deps.git.worktreeAdd;
    g.deps.git.worktreeAdd = (...a) => (++n === 2 ? { error: "no space" } : real(...a));
    const v = await verify(input(r, g), g.deps);
    expect(v.result).toBe("unavailable");
  });
});

describe("review (AC 1.8.5, 1.8.6, 1.8.7, 1.8.9)", () => {
  test("deficiencies -> fail with the count; the list is on the evidence", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => ({ called: true, costUsd: 0, deficiencies: [{ severity: "major", file: "src.ts", line: 1, text: "untested" }, { severity: "blocker", text: "unsafe" }] }) });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("review: 2 deficiencies");
    const ev = v.evidence.find((e) => e.kind === "review");
    expect(ev?.ok).toBe(false);
    expect(ev?.excerpt).toContain("untested");
    expect(ev?.excerpt).toContain("src.ts:1");
  });
  test("a clean review passes and its tokens are on the verification", async () => {
    const r = mkRepo({});
    const tokens = { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 } as unknown as NonNullable<Verification["tokens"]>;
    const g = rig({ review: () => ({ called: true, deficiencies: [], costUsd: 0, tokens }) });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("pass");
    expect(v.tokens).toEqual(tokens);
    expect(g.reviewCalls).toHaveLength(1);
  });
  test("finding 5: a review that did not run is unavailable, not a worker task", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => ({ called: false, deficiencies: [], costUsd: 0 }) });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("review");
  });
  test("a review run error -> unavailable", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => ({ called: false, deficiencies: [], costUsd: 0, error: "budget reserve" }) });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("budget reserve");
  });
  test("no_change_needed + no deficiency passes; the reviewer is told", async () => {
    const r = mkRepo({}, (d) => writeFileSync(join(d, "a.txt"), "a\n"));
    const g = rig({ review: () => okReview });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim({ status: "no_change_needed" }) }), g.deps);
    expect(v.result).toBe("pass");
    expect(g.reviewCalls[0]?.noChangeClaim).toBe(true);
    expect(g.reviewCalls[0]?.orderId).toBe(input(r, g).orderId); // review 5: the reviewed order labels the review's spend
  });
  test("a docs order and a quick feature never call the reviewer", async () => {
    const docs = mkRepo({}, (d) => { mkdirSync(join(d, "docs"), { recursive: true }); writeFileSync(join(d, "docs/x.md"), "x\n"); });
    const g = rig({ review: () => okReview });
    expect((await verify(input(docs, g, { workKind: "docs", size: "standard" }), g.deps)).result).toBe("pass");
    const feat = mkRepo({});
    clearVerifyCache();
    expect((await verify(input(feat, g, { workKind: "feature", size: "quick" }), g.deps)).result).toBe("pass");
    expect(g.reviewCalls).toHaveLength(0);
  });
  test("a failed check means no reviewer and no scan", async () => {
    const r = mkRepo({});
    const g = rig({ failCmds: ["unit-test"], review: () => okReview, scan: { available: true, incomplete: false, findings: [] } });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("fail");
    expect(g.reviewCalls).toHaveLength(0);
    expect(g.scanCalls).toHaveLength(0);
  });
  test("the reviewer gets the worktree, a capped diff, signals, public evidence only, and the captures", async () => {
    const big = "x".repeat(500);
    const r = mkRepo({ heldOut: true }, (d) => writeFileSync(join(d, "src.ts"), `export const x = "${big}";\n`));
    const suite: HeldOutSuite = { run: [["held-run"]] };
    const signals: SecuritySignals = { available: true, incomplete: false, findings: [{ severity: "high", file: "src.ts", text: "bad" }] };
    const g = rig({ suite, review: () => okReview, scan: signals, cfg: { review: { ...DEFAULT_VERIFY_CFG.review, diffMaxChars: 100 } } });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("pass");
    const ri = g.reviewCalls[0]!;
    expect(ri.worktree).toBe(g.scanCalls[0]!.worktree);
    expect(g.scanCalls[0]!.files).toEqual(["src.ts"]);
    expect(ri.diff.length).toBeLessThan(200);
    expect(ri.diff).toContain("[diff cut]");
    expect(ri.signals).toEqual(signals);
    expect(ri.evidence.some((e) => e.private)).toBe(false);
    expect(ri.evidence.some((e) => e.kind === "check")).toBe(true);
    expect(v.evidence.find((e) => e.kind === "signals")?.ok).toBe(true);
    expect(v.evidence.some((e) => e.kind === "heldout" && e.private)).toBe(true);
  });
  test("signals unavailable (no scanner, or it throws) never fail and never read as clean", async () => {
    const r = mkRepo({});
    const none = rig({ review: () => okReview });
    const a = await verify(input(r, none, { workKind: "feature", size: "standard", claim: claim() }), none.deps);
    expect(a.result).toBe("pass");
    expect(none.reviewCalls[0]!.signals?.available ?? false).toBe(false);
    clearVerifyCache();
    const boom = rig({ review: () => okReview, scan: "throw" });
    const b = await verify(input(r, boom, { workKind: "feature", size: "standard", claim: claim() }), boom.deps);
    expect(b.result).toBe("pass");
    expect(boom.reviewCalls[0]!.signals?.available ?? false).toBe(false);
    expect(b.evidence.find((e) => e.kind === "signals")?.note).toContain("unavailable");
  });
  test("signals off in config -> no scan", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => okReview, scan: { available: true, incomplete: false, findings: [] }, cfg: { securitySignals: { ...DEFAULT_VERIFY_CFG.securitySignals, enabled: false } } });
    await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(g.scanCalls).toHaveLength(0);
    expect(g.reviewCalls).toHaveLength(1);
  });
  test("the reviewer reads the engine-store captures", async () => {
    const r = mkRepo({ paths: { tests: ["tests/**"], docs: [], ui: ["src/**"] }, ui: { locales: ["ar", "en"] } });
    const g = rig({ review: () => okReview });
    const dir = join(r.dir, ".neo/evidence/ord-1234");
    mkdirSync(dir, { recursive: true });
    const caps = ["ar", "en"].flatMap((l) => (["before", "after"] as const).map((p) => ({ screen: "home", phase: p, locale: l, dir: l === "ar" ? "rtl" : "ltr", file: `${p}-${l}.png`, consoleErrors: 0, failedRequests: 0 })));
    for (const c of caps) writeFileSync(join(dir, c.file), PNG);
    writeFileSync(join(dir, "captures.json"), JSON.stringify({ captures: caps }));
    const v = await verify(input(r, g, { workKind: "ui", size: "standard", claim: claim(), evidenceInbox: dir }), g.deps);
    expect(v.result).toBe("pass");
    expect(g.reviewCalls[0]!.captures).toHaveLength(4);
    expect(g.reviewCalls[0]!.captures!.every((p) => p.startsWith(g.storeDir))).toBe(true);
  });
});

describe("missing dependencies fail closed", () => {
  test("no review dep -> blocked 'evidence producer missing: review'; no store -> captures missing", async () => {
    const r = mkRepo({});
    const g = rig();
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("evidence producer missing: review");
    const ui = mkRepo({ paths: { tests: [], docs: [], ui: ["src/**"] } });
    const h = rig({ noStore: true });
    clearVerifyCache();
    const w = await verify(input(ui, h, { workKind: "ui", size: "quick" }), h.deps);
    expect(w.result).toBe("blocked");
    expect(w.reason).toBe("evidence producer missing: captures");
  });
});

// ---- W2 T22 (ADR-0086, AC 2.4.1 supported half, 2.4.13, 2.4.14): the reproduction in the real verify() ----
import type { CauseRow } from "../src/engine/cause";
import { runCommand } from "../src/engine/run-command";

describe("reproduction (T22)", () => {
  const BUG_POLICY = {
    checks: [{ name: "unit", run: ["true"] }],
    reproduce: { run: ["sh", "-c", 'for f in "$@"; do sh "$f" || exit 1; done', "sh", "{files}"] },
  };
  // base: lib.txt says "buggy"; head: the fix plus a test that asserts "fixed".
  function bugRepo(policy: Record<string, unknown> = BUG_POLICY): Repo {
    return mkRepo(policy, (d) => {
      mkdirSync(join(d, "src"), { recursive: true });
      mkdirSync(join(d, "tests"), { recursive: true });
      writeFileSync(join(d, "src/lib.txt"), "fixed\n");
      writeFileSync(join(d, "tests/bug.sh"), 'grep -q fixed src/lib.txt || { echo "AssertionError: expected fixed"; exit 1; }\n');
    });
  }
  const cause = (over: Partial<CauseRow> = {}): CauseRow => ({
    id: 5, orderId: "ord-12345678", project: "proj", folder: "/f", revision: 1, kind: "suspected", status: "suspected", file: "src/lib.txt", line: 1,
    body: { status: "suspected", file: "src/lib.txt", line: 1, condition: "reads buggy", firstWrongState: "buggy", whyUpstream: "source of truth", observations: [], distinguishingExperiment: "cat it", rejected: [] },
    recordedAt: 1, ...over,
  });
  function realRig(o: RigOpts = {}): { g: Rig; runs: string[][] } {
    const g = rig({ review: () => okReview, ...o, cfg: { bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: true }, ...o.cfg } });
    const runs: string[][] = [];
    g.deps.run = async (argv, opts) => { runs.push(argv); return runCommand(argv, { ...opts, timeoutMs: 20_000 }); };
    return { g, runs };
  }
  const bugInput = (r: Repo, g: Rig, over: Partial<VerifyInput> = {}): VerifyInput =>
    input(r, g, { workKind: "bug", size: "standard", bug: true, claim: claim(), cause: cause(), ...over });

  test("a fix with a regression test: pass with a reproduced item, before the review; the reviewer sees the cause; no worktree is left", async () => {
    const r = bugRepo();
    const { g } = realRig();
    const creations:unknown[]=[];const add=g.deps.git.worktreeAdd;
    g.deps.git.worktreeAdd=(...args)=>{creations.push(args[4]);return add(...args);};
    const v = await verify(bugInput(r, g), g.deps);
    expect(creations[0]).toEqual({purpose:'verification-public',reviewedOrderId:bugInput(r,g).orderId});
    expect(creations.slice(1).every((m:any)=>m?.purpose==='reproduction')).toBe(true);
    expect(creations.length).toBeGreaterThan(1);
    expect(v.result).toBe("pass");
    expect(v.required).toContain("reproduction");
    const names = v.evidence.map((e) => `${e.kind}:${e.name}`);
    expect(names).toContain("cause:cause");
    expect(v.evidence.find((e) => e.kind === "reproduction" && e.name === "reproduced")).toMatchObject({ ok: true });
    expect(names.indexOf("reproduction:reproduced")).toBeLessThan(names.indexOf("review:review"));
    expect(g.reviewCalls.length).toBe(1);
    expect(g.reviewCalls[0].cause?.id).toBe(5);
    expect(readdirSync(g.cfg.worktreeRoot)).toEqual([]);
  }, 30_000);

  test("a failing check skips the reproduction and the review", async () => {
    const r = bugRepo({ ...BUG_POLICY, checks: [{ name: "unit", run: ["false"] }] });
    const { g } = realRig();
    const v = await verify(bugInput(r, g), g.deps);
    expect(v.result).toBe("fail");
    expect(v.evidence.some((e) => e.kind === "reproduction")).toBe(false);
    expect(g.reviewCalls.length).toBe(0);
  }, 30_000);

  test("a regression test that already passes on the base is blocked; the review does not run", async () => {
    const r = mkRepo(BUG_POLICY, (d) => {
      mkdirSync(join(d, "tests"), { recursive: true });
      writeFileSync(join(d, "tests/ok.sh"), "exit 0\n");
    });
    const { g } = realRig();
    const v = await verify(bugInput(r, g), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("passes on the base commit");
    expect(g.reviewCalls.length).toBe(0);
    expect(readdirSync(g.cfg.worktreeRoot)).toEqual([]);
  }, 30_000);

  test("without the bug input, a bug order needs no reproduction (W1 behaviour)", async () => {
    const r = bugRepo();
    const { g, runs } = realRig();
    const v = await verify(input(r, g, { workKind: "bug", claim: claim() }), g.deps);
    expect(v.required).not.toContain("reproduction");
    expect(v.result).toBe("pass");
    expect(runs.some((a) => a[0] === "sh")).toBe(false);
  }, 30_000);

  test("a second cause revision at the same head re-runs; the same revision is a cache hit", async () => {
    const r = bugRepo();
    const { g, runs } = realRig();
    const shRuns = () => runs.filter((a) => a[0] === "sh").length;
    await verify(bugInput(r, g), g.deps);
    const first = shRuns();
    expect(first).toBeGreaterThan(0);
    await verify(bugInput(r, g), g.deps);
    expect(shRuns()).toBe(first);
    await verify(bugInput(r, g, { cause: cause({ id: 6, revision: 2 }) }), g.deps);
    expect(shRuns()).toBe(first * 2);
  }, 30_000);

  test("a missing reproduction producer is blocked, never a pass", async () => {
    const r = bugRepo();
    const { g } = realRig();
    delete g.deps.producers!.reproduction;
    const v = await verify(bugInput(r, g), g.deps);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("evidence producer missing: reproduction");
  }, 30_000);
});

describe("tester producer (ADR-0115 P1b T10, S8.2)", () => {
  const APP = { start: ["true"], url: "http://127.0.0.1:{port}", ready: { path: "/health" } };
  const items: AcceptanceItem[] = [
    { id: "a1", text: "title reads Items", kind: "required-tester", surface: "ui", visible: true },
    { id: "a3", text: "GET /api/item is 200", kind: "required-tester", surface: "api" },
  ];
  const tcfg = { tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true } };
  const okApp = () => { const stops: number[] = []; return { stops, startApp: async () => ({ ok: true as const, url: "http://127.0.0.1:5555", stop: async () => { stops.push(1); }, log: () => "" }) }; };
  const report = (its: TesterItemResult[], requests: AppRequestRecord[] = []): TesterResult => ({ called: true, items: its, requests, costUsd: 0 });
  const go = async (g: Rig, r: Repo) => verify(input(r, g, { workKind: "ui", claim: claim(), acceptance: items }), { ...g.deps, producers: { ...g.deps.producers, captures: async () => ({ evidence: [] }) } });

  test("S8.2 no app → blocked", async () => {
    const r = mkRepo({});
    const app = okApp();
    const g = rig({ cfg: tcfg, extra: { startApp: app.startApp, tester: async () => report([]) } });
    const v = await go(g, r);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("tester: no app start declared");
  });
  test("S8.2 start fails → blocked 'tester unavailable: the app did not start' (worker-fixable)", async () => {
    const r = mkRepo({ app: APP });
    let called = false;
    const g = rig({ cfg: tcfg, extra: { startApp: async () => ({ ok: false as const, reason: "the app exited before ready (exit 1)", log: "Error: port in use" }), tester: async () => { called = true; return report([]); } } });
    const v = await go(g, r);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("tester unavailable: the app did not start");
    expect(workerFixable(v)).toBe(true);
    expect(called).toBe(false);
    expect(v.evidence.find((e) => e.kind === "tester")?.excerpt).toContain("port in use");
  });
  test("S8.2 provider codex without pin → unavailable; sealed bundle → unavailable", async () => {
    expect(testerGate({ ownWork: "codex", tester: { ...DEFAULT_VERIFY_CFG.tester, provider: "ownWork" }, sealed: false })).toContain("unavailable");
    expect(testerGate({ ownWork: "codex", tester: { ...DEFAULT_VERIFY_CFG.tester, provider: "claude" }, sealed: false })).toBeUndefined();
    expect(testerGate({ ownWork: "claude", tester: DEFAULT_VERIFY_CFG.tester, sealed: false })).toBeUndefined();
    expect(testerGate({ ownWork: "claude", tester: DEFAULT_VERIFY_CFG.tester, sealed: true })).toContain("sealed");
    const r = mkRepo({ app: APP });
    const app = okApp();
    const g = rig({ cfg: tcfg, extra: { startApp: app.startApp, tester: async () => report([]), testerGate: () => "tester unavailable: the worker provider is codex" } });
    const v = await go(g, r);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toBe("tester unavailable: the worker provider is codex");
  });
  test("no tester_report → unavailable 'tester: no answer'; the app is stopped", async () => {
    const r = mkRepo({ app: APP });
    const app = okApp();
    const g = rig({ cfg: tcfg, extra: { startApp: app.startApp, tester: async () => ({ called: false, items: [], requests: [], costUsd: 0 }) } });
    const v = await go(g, r);
    expect(v.result).toBe("unavailable");
    expect(v.reason).toBe("tester: no answer");
    expect(app.stops.length).toBe(1);
  });
  test("captures copied to the store; refs on capture evidence; tester passes become acceptancePasses", async () => {
    const r = mkRepo({ app: APP, ui: { locales: ["en", "ar"] } });
    const app = okApp();
    let seen: TesterInput | undefined;
    const g = rig({ cfg: tcfg, extra: { startApp: app.startApp, tester: async (i: TesterInput) => {
      seen = i;
      writeFileSync(join(i.captureDir, "a1-en.png"), PNG);
      writeFileSync(join(i.captureDir, "a1-ar.png"), PNG);
      return report([
        { id: "a1", result: "pass", note: "ok", locales: [{ locale: "en", result: "pass", captures: ["a1-en.png"] }, { locale: "ar", result: "pass", captures: ["a1-ar.png"], dir: "rtl" }] },
        { id: "a3", result: "pass", note: "200", requests: [1] },
      ], [{ id: 1, method: "GET", path: "/api/item", status: 200, body: "{}", truncated: false, ms: 1 }]);
    } } });
    const v = await go(g, r);
    expect(v.result).toBe("pass");
    expect(v.acceptancePasses).toEqual(["a1", "a3"]);
    expect(seen?.url).toBe("http://127.0.0.1:5555");
    expect(seen?.locales).toEqual(["en", "ar"]);
    expect(seen?.items.map((x) => x.id)).toEqual(["a1", "a3"]);
    const caps = v.evidence.filter((e) => e.kind === "capture" && e.source === "engine");
    expect(caps.map((e) => e.name).sort()).toEqual(["a1:ar", "a1:en"]);
    for (const c of caps) expect(c.ref && existsSync(c.ref)).toBe(true);
    expect(existsSync(seen!.captureDir)).toBe(false);
    expect(app.stops.length).toBe(1);
  });
  test("unknown → blocked 'missing evidence: tester could not check …'; a fake capture is unknown", async () => {
    const r = mkRepo({ app: APP, ui: { locales: ["en"] } });
    const app = okApp();
    const g = rig({ cfg: tcfg, extra: { startApp: app.startApp, tester: async (i: TesterInput) => {
      writeFileSync(join(i.captureDir, "a1-en.png"), "not an image");
      return report([{ id: "a1", result: "pass", note: "ok", locales: [{ locale: "en", result: "pass", captures: ["a1-en.png"] }] }]);
    } } });
    const v = await go(g, r);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("missing evidence: tester could not check a1, a3");
  });
  test("a tester fail fails the verification naming the item", async () => {
    const r = mkRepo({ app: APP, ui: { locales: ["en"] } });
    const app = okApp();
    const g = rig({ cfg: tcfg, extra: { startApp: app.startApp, tester: async () => report([{ id: "a1", result: "fail", note: "title says Itmes" }, { id: "a3", result: "unknown", note: "timeout" }]) } });
    const v = await go(g, r);
    expect(v.result).toBe("fail");
    expect(v.reason).toBe("tester a1: fail — title says Itmes");
  });
});

describe("structured review findings (ADR-0115 P1b T10)", () => {
  test("single review findings carry profile review, pass 0", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => ({ called: true, costUsd: 0, deficiencies: [{ severity: "major", file: "src.ts", line: 1, text: "Untested branch at line 12" }] }) });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.result).toBe("fail");
    expect(v.reviewFindings).toEqual([{ profile: "review", pass: 0, kept: true, severity: "major", file: "src.ts", line: 1, text: "Untested branch at line 12", norm: "untested branch at line", headSha: r.head }]);
  });
  test("a clean review has no findings", async () => {
    const r = mkRepo({});
    const g = rig({ review: () => okReview });
    const v = await verify(input(r, g, { workKind: "feature", size: "standard", claim: claim() }), g.deps);
    expect(v.reviewFindings).toBeUndefined();
  });
});
