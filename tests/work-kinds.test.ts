// The kind router (ADR-0121, plan P5 5.1): config, offered kinds, refusals, run settings, required evidence, the
// governor's web rule, the brief lines and a missing producer that fails closed in the real verify().
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_KINDS_CFG, forcesEnforce, kindBriefLines, kindRefusal, kindRunDeps, offeredKinds, readKindsCfg, BEYOND_CODE_GUIDE,
} from "../src/engine/work-kinds";
import { ALL_WORK_KINDS, isBeyondCodeKind, isWorkKind, BEYOND_CODE_KINDS, WORK_KINDS, type WorkKind } from "../src/engine/verdict";
import { requiredEvidence, WORK_KIND_GUIDE, type ProfileInput } from "../src/engine/verify-profile";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { decide } from "../src/engine/governor";
import { governorCtxFor } from "../src/engine/session-runner";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps } from "../src/engine/verify";
import { realPolicyGit, resolvePolicy } from "../src/engine/verify-policy";
import { verificationSection } from "../src/engine/brief-sections";

const on = { ...readKindsCfg({}), enabled: true };

describe("config", () => {
  test("off by default; a bad value keeps its default, so a bad key never turns the switch on", () => {
    expect(readKindsCfg(undefined)).toEqual(DEFAULT_KINDS_CFG as never);
    expect(readKindsCfg({ enabled: "yes" }).enabled).toBe(false);
    const c = readKindsCfg({ enabled: true, research: { maxLinks: -1, sampleClaims: 3, model: "" }, skills: { sheet: ["x", "x", 3] } });
    expect(c.enabled).toBe(true);
    expect(c.research.maxLinks).toBe(DEFAULT_KINDS_CFG.research.maxLinks);
    expect(c.research.sampleClaims).toBe(3);
    expect(c.research.model).toBe("opus");
    expect(c.skills.sheet).toEqual(["x"]);
  });
});

describe("offered kinds and the guide", () => {
  test("off: exactly today's code kinds", () => {
    expect(offeredKinds(undefined)).toBe(WORK_KINDS);
    expect(offeredKinds(readKindsCfg({}))).toBe(WORK_KINDS);
    expect(WORK_KINDS).toEqual(["feature", "bug", "chore", "docs", "ui", "migration", "contract", "investigate"]);
  });
  test("on: the code kinds plus the six kinds beyond code", () => {
    expect(offeredKinds(on)).toEqual([...WORK_KINDS, ...BEYOND_CODE_KINDS]);
    expect(ALL_WORK_KINDS).toHaveLength(14);
    expect(BEYOND_CODE_GUIDE).toContain("research");
    expect(WORK_KIND_GUIDE).not.toContain("research");
  });
  test("isBeyondCodeKind / isWorkKind", () => {
    expect(isBeyondCodeKind("research")).toBe(true);
    expect(isBeyondCodeKind("feature")).toBe(false);
    expect(isBeyondCodeKind(undefined)).toBe(false);
    expect(isWorkKind("sheet")).toBe(true);
    expect(isWorkKind("bogus")).toBe(false);
  });
});

describe("refusals: a kind beyond code is refused, never downgraded", () => {
  test("code kinds and no kind are never refused", () => {
    for (const k of [undefined, ...WORK_KINDS] as Array<WorkKind | undefined>) expect(kindRefusal(k, { enabled: false, customer: true })).toBeUndefined();
  });
  test("switch off: refused", () => {
    expect(kindRefusal("research", { enabled: false, customer: false })).toContain("kinds.enabled");
  });
  test("customer work never gets a kind beyond code (research included), even with the switch on", () => {
    for (const k of BEYOND_CODE_KINDS) expect(kindRefusal(k, { enabled: true, customer: true })).toContain("customer");
    expect(kindRunDeps(on, "research", { customer: true })).toBeUndefined();
    expect(forcesEnforce(on, "research", true)).toBe(false);
  });
  test("on, own work: allowed and always enforced", () => {
    expect(kindRefusal("document", { enabled: true, customer: false })).toBeUndefined();
    expect(forcesEnforce(on, "document", false)).toBe(true);
    expect(forcesEnforce(on, "feature", false)).toBe(false);
    expect(forcesEnforce(readKindsCfg({}), "document", false)).toBe(false);
  });
});

describe("run settings", () => {
  test("a code kind or the switch off: nothing changes", () => {
    expect(kindRunDeps(on, "feature", { customer: false })).toBeUndefined();
    expect(kindRunDeps(readKindsCfg({}), "research", { customer: false })).toBeUndefined();
    expect(kindRunDeps(undefined, "research", { customer: false })).toBeUndefined();
  });
  test("research: Opus lead, a token budget, web fetch, and web searcher helpers", () => {
    const d = kindRunDeps(on, "research", { customer: false })!;
    expect(d.model).toBe("opus");
    expect(d.taskBudgetTokens).toBe(500_000);
    expect(d.webFetch).toBe(true);
    const s = d.agents!.searcher!;
    expect(s.tools).toEqual(["WebSearch", "WebFetch", "Read", "Grep", "Glob"]);
    expect(s.tools).not.toContain("Bash");
    expect(s.prompt).toContain("2,000 tokens");
  });
  test("skills join a configured list for this kind only; 'all' or no list stays as it is", () => {
    expect(kindRunDeps(on, "sheet", { customer: false, pathSkills: ["karpathy-guidelines"] })!.skills).toEqual(["karpathy-guidelines", "anthropic-skills:xlsx"]);
    expect(kindRunDeps(on, "sheet", { customer: false, pathSkills: "all" })!.skills).toBeUndefined();
    expect(kindRunDeps(on, "sheet", { customer: false })!.skills).toBeUndefined();
    expect(kindRunDeps(on, "document", { customer: false })!.webFetch).toBeUndefined();
  });
});

describe("required evidence per kind", () => {
  const base = (o: Partial<ProfileInput> & { workKind: WorkKind }): ProfileInput => ({
    size: "standard", claim: "ready", touched: [], heldOutAvailable: false, autoItems: 0, cfg: DEFAULT_VERIFY_CFG, ...o,
  });
  test("each kind's own check; its deliverables imply no code check", () => {
    expect(requiredEvidence(base({ workKind: "research", touched: ["reports/q.md"] }))).toEqual(["research"]);
    expect(requiredEvidence(base({ workKind: "document", touched: ["out/memo.docx"] }))).toEqual(["render"]);
    expect(requiredEvidence(base({ workKind: "slides", touched: ["deck.pptx"] }))).toEqual(["render"]);
    expect(requiredEvidence(base({ workKind: "sheet", touched: ["b/budget.xlsx"] }))).toEqual(["render"]);
    expect(requiredEvidence(base({ workKind: "data", touched: ["q/out.json", "q/chart.png"] }))).toEqual(["rerun"]);
    expect(requiredEvidence(base({ workKind: "data", touched: ["q/run.py", "q/out.json"] }))).toContain("checks"); // the script is code
    expect(requiredEvidence(base({ workKind: "browser", touched: [] }))).toEqual(["browse"]);
  });
  test("code a beyond-code order touches still adds the code checks (a wrong kind only adds)", () => {
    const r = requiredEvidence(base({ workKind: "document", touched: ["out/memo.docx", "src/app.ts"] }));
    expect(r).toContain("render");
    expect(r).toContain("checks");
  });
});

describe("governor: WebFetch", () => {
  test("escalates by default; allowed only on a run with the research web rule", () => {
    expect(decide("WebFetch", { url: "https://example.com" }, { folder: "/p" })).toHaveProperty("escalate");
    expect(decide("WebFetch", { url: "https://example.com" }, governorCtxFor({ folder: "/p", outOfFolderWrites: "ask" }))).toHaveProperty("escalate");
    expect(decide("WebFetch", { url: "https://example.com" }, governorCtxFor({ folder: "/p", outOfFolderWrites: "ask", webFetch: true }))).toEqual({ allow: true });
    // the web rule opens WebFetch only, nothing else
    expect(decide("mcp__foo__bar", {}, governorCtxFor({ folder: "/p", outOfFolderWrites: "ask", webFetch: true }))).toHaveProperty("escalate");
  });
});

describe("brief lines", () => {
  test("only the kinds beyond code add lines", () => {
    expect(kindBriefLines(["checks", "review", "captures"], "abcd1234")).toEqual([]);
    expect(kindBriefLines(["research"], "r")[0]).toContain("Markdown");
    expect(kindBriefLines(["render"], "r")[0]).toContain("placeholder");
    expect(kindBriefLines(["rerun"], "r1")[0]).toContain(".neo/evidence/r1/data.json");
    expect(kindBriefLines(["browse"], "r1")[0]).toContain("browser.json");
  });
  test("the verification section carries the kind's line", () => {
    const s = verificationSection({ mode: "enforce", workKind: "research", frozen: { kind: "none", why: "no_checks", detail: "" }, required: ["research"], run: "abcd", acceptance: [], locales: ["en"] });
    expect(s).toContain("Work kind: research");
    expect(s).toContain("Neo fetches every link");
  });
});

describe("verify(): a kind beyond code with no producer fails closed", () => {
  test("research with no research producer is blocked, never a pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-kind-")) + "/proj";
    mkdirSync(dir, { recursive: true });
    const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).stdout.trim();
    g("init", "-q", "-b", "dev"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    writeFileSync(join(dir, "a.txt"), "a\n"); g("add", "-A"); g("commit", "-qm", "init");
    const base = g("rev-parse", "HEAD");
    writeFileSync(join(dir, "report.md"), "# R\n\nA claim https://example.com\n"); g("add", "-A"); g("commit", "-qm", "r");
    const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-wt-")) };
    const git = realVerifyGit(cfg);
    const deps: VerifyDeps = {
      cfg, git, run: async () => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 }),
      policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg), producers: {},
      record: () => 1, slot: createVerifySlots(1), now: Date.now,
    };
    clearVerifyCache();
    const v = await verify({
      orderId: "ord-kind-1", project: "proj", folder: dir, repoFolder: dir, workKind: "research", size: "standard", brief: "b",
      baseSha: base, frozen: { kind: "none", why: "no_checks", detail: "" }, acceptance: [], trigger: "settle",
      claim: { status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] },
    }, deps);
    expect(v.required).toEqual(["research"]);
    expect(v.result).toBe("blocked");
    expect(v.reason).toBe("evidence producer missing: research");
  });
});
