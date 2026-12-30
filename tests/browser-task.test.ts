// The browser kind (ADR-0121, plan P5 5.5): the governor's confirmation rule and the before/after capture check.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { browserTaskVerdict, decide } from "../src/engine/governor";
import { governorCtxFor } from "../src/engine/session-runner";
import { kindRunDeps, readKindsCfg } from "../src/engine/work-kinds";
import { makeProducers } from "../src/engine/verify-producers";
import { createEvidenceStore } from "../src/engine/verify-hub";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { realPolicyGit, resolvePolicy } from "../src/engine/verify-policy";

const ctx = (browserTask?: boolean) => governorCtxFor({ folder: "/p", outOfFolderWrites: "ask", ...(browserTask ? { browserTask } : {}) });

describe("governor: the browser-task rule", () => {
  test("off: every browser tool keeps the default escalation", () => {
    expect(decide("mcp__playwright__browser_navigate", { url: "https://x" }, ctx())).toHaveProperty("escalate");
  });
  test("reads, navigation and typing are allowed", () => {
    for (const t of ["mcp__playwright__browser_navigate", "mcp__playwright__browser_snapshot", "mcp__playwright__browser_take_screenshot", "mcp__playwright__browser_type", "mcp__chrome__take_snapshot"]) {
      expect(decide(t, { url: "https://x", text: "hello" }, ctx(true))).toEqual({ allow: true });
    }
    expect(decide("mcp__playwright__browser_click", { element: "Next page link", ref: "e1" }, ctx(true))).toEqual({ allow: true });
  });
  test("publish, pay, send and anything it cannot judge ask, fenced (trust never approves)", () => {
    const asks: Array<[string, Record<string, unknown>]> = [
      ["mcp__playwright__browser_click", { element: "Publish button", ref: "e9" }],
      ["mcp__playwright__browser_click", { element: "Pay now", ref: "e9" }],
      ["mcp__playwright__browser_click", { element: "Send message", ref: "e9" }],
      ["mcp__playwright__browser_click", { ref: "e9" }],
      ["mcp__chrome__click", { uid: "1_2" }],
      ["mcp__playwright__browser_press_key", { key: "Enter" }],
      ["mcp__playwright__browser_type", { element: "box", text: "hi", submit: true }],
      ["mcp__playwright__browser_evaluate", { function: "() => document.forms[0].submit()" }],
      ["mcp__playwright__browser_file_upload", { paths: ["/etc/passwd"] }],
      ["mcp__playwright__browser_handle_dialog", { accept: true }],
    ];
    for (const [t, i] of asks) {
      const v = decide(t, i, ctx(true));
      expect(v).toMatchObject({ fenced: true });
      expect("escalate" in v && v.escalate).toContain("browser task");
    }
    expect(decide("mcp__playwright__browser_press_key", { key: "ArrowDown" }, ctx(true))).toEqual({ allow: true });
    expect(browserTaskVerdict("Bash", { command: "ls" })).toBeUndefined();
  });
  test("the browser kind's run carries the rule; other kinds do not", () => {
    const on = { ...readKindsCfg({}), enabled: true };
    expect(kindRunDeps(on, "browser", { customer: false })!.browserTask).toBe(true);
    expect(kindRunDeps(on, "research", { customer: false })!.browserTask).toBeUndefined();
  });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);

async function run(manifest: unknown, files: Record<string, Buffer>, corruptReceipt = false) {
  const dir = mkdtempSync(join(tmpdir(), "neo-browse-")) + "/proj";
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).stdout.trim();
  g("init", "-q", "-b", "dev"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n"); g("add", "-A"); g("commit", "-qm", "init");
  const base = g("rev-parse", "HEAD");
  const inbox = join(dir, ".neo/evidence/r1");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "browser.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const [n, b] of Object.entries(files)) writeFileSync(join(inbox, n), b);
  const storeDir = mkdtempSync(join(tmpdir(), "neo-store-"));
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-wt-")) };
  const git = realVerifyGit(cfg);
  const store = createEvidenceStore(() => storeDir);
  const evidenceStore = corruptReceipt ? {
    ...store,
    async putBytes(orderId: string, bytes: Uint8Array) {
      const stored = await store.putBytes!(orderId, bytes);
      return "error" in stored ? stored : { ...stored, sha256: createHash("sha256").update(String(bytes.length)).digest("hex") };
    },
  } : store;
  const deps: VerifyDeps = {
    cfg, git, run: async () => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 }),
    policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    producers: makeProducers({ git, evidenceStore }),
    record: () => 1, slot: createVerifySlots(1), now: Date.now,
  };
  clearVerifyCache();
  return verify({
    orderId: `ord-${Math.random().toString(36).slice(2, 10)}`, project: "proj", folder: dir, repoFolder: dir, workKind: "browser", size: "standard",
    brief: "b", baseSha: base, frozen: { kind: "none", why: "no_checks", detail: "" }, acceptance: [], trigger: "settle", evidenceInbox: inbox,
    claim: { status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] },
  }, deps);
}

describe("browse producer in verify()", () => {
  test("a before and an after capture per step pass and are stored", async () => {
    const v = await run({ steps: [{ name: "settings", before: "b.png", after: "a.png" }] }, { "b.png": PNG, "a.png": PNG });
    expect(v.required).toEqual(["browse"]);
    expect(v.result).toBe("pass");
    const captures = v.evidence.filter((e) => e.kind === "browse");
    expect(captures.map((e) => e.name)).toEqual(["settings before", "settings after"]);
    for (const capture of captures) {
      expect(readFileSync(capture.ref!)).toEqual(PNG);
      expect(capture.sha256).toBe(createHash("sha256").update(PNG).digest("hex"));
    }
  });
  test("a receipt hashing the image size instead of its bytes blocks verification", async () => {
    const v = await run({ steps: [{ name: "settings", before: "b.png", after: "a.png" }] },
      { "b.png": PNG, "a.png": PNG }, true);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("stored hash mismatch");
    expect(v.evidence.filter((e) => e.kind === "browse")).toHaveLength(0);
  });
  test("a missing after, a non-image or no manifest is blocked, never a pass", async () => {
    expect((await run({ steps: [{ name: "s", before: "b.png" }] }, { "b.png": PNG })).result).toBe("blocked");
    expect((await run({ steps: [{ name: "s", before: "b.png", after: "a.png" }] }, { "b.png": PNG, "a.png": Buffer.from("text") })).result).toBe("blocked");
    expect((await run("nope", {})).result).toBe("blocked");
    expect((await run({ steps: [] }, {})).result).toBe("blocked");
  });
});
