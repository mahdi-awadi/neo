// The document, slides and sheet kinds' check (ADR-0121, plan P5 5.3): placeholder and error scans, the renderer argv,
// and the producer through the real verify(). The office conversions use this host's renderer when it has one (a host
// soffice or the configured Docker image); without one those tests prove the check is `unavailable`, never a pass.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { detectRenderer, findPlaceholder, renderProducer, SHEET_ERROR_RE, sofficeArgv, type LookInput, type LookResult, type Renderer } from "../src/engine/render-check";
import { DEFAULT_KINDS_CFG } from "../src/engine/work-kinds";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { realPolicyGit, resolvePolicy } from "../src/engine/verify-policy";
import { runCommand } from "../src/engine/run-command";
import type { AcceptanceItem } from "../src/engine/acceptance";
import type { Claim, WorkKind } from "../src/engine/verdict";

describe("scans", () => {
  test("placeholders: lorem, upper-case markers, template slots; not the word todo in prose", () => {
    expect(findPlaceholder("Intro. Lorem ipsum dolor.")).toBe("Lorem ipsum");
    expect(findPlaceholder("Budget: TBD")).toBe("TBD");
    expect(findPlaceholder("Owner: XXX")).toBe("XXX");
    expect(findPlaceholder("Click to add title")).toBe("Click to add title");
    expect(findPlaceholder("Dear {{name}},")).toBe("{{name}}");
    expect(findPlaceholder("Call [insert phone here]")).toBe("[insert phone here]");
    expect(findPlaceholder("Our todo list is short and the report is done.")).toBeUndefined();
    expect(findPlaceholder("A clean final report.")).toBeUndefined();
  });
  test("sheet error values", () => {
    for (const s of ["4,0,#DIV/0!", "#REF!", "x,#NAME?", "#VALUE!", "#N/A", "Err:502"]) expect(SHEET_ERROR_RE.test(s)).toBe(true);
    expect(SHEET_ERROR_RE.test("1,2,3")).toBe(false);
  });
  test("the Docker renderer runs with no network, caps, a read-only input and a name", () => {
    const a = sofficeArgv({ kind: "docker", image: "img:1" }, "/t/f0", "x.docx", "pdf", "out", "neo-render-abc");
    expect(a.slice(0, 5)).toEqual(["docker", "run", "--rm", "--name", "neo-render-abc"]);
    expect(a.join(" ")).toContain("--network none");
    expect(a.join(" ")).toContain("--memory 1g");
    expect(a.join(" ")).toContain("-v /t/f0/in:/in:ro");
    expect(a).toContain("img:1");
    expect(a.at(-1)).toBe("/in/x.docx");
    const h = sofficeArgv({ kind: "host", bin: "/usr/bin/soffice" }, "/t/f0", "x.docx", "pdf", "out", "n");
    expect(h[0]).toBe("/usr/bin/soffice");
    expect(h).toContain("--headless");
  });
});

// ---- the producer through verify() ----

function repo(files: Record<string, string | Uint8Array>): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-render-t-")) + "/proj";
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).stdout.trim();
  g("init", "-q", "-b", "dev"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n"); g("add", "-A"); g("commit", "-qm", "init");
  const base = g("rev-parse", "HEAD");
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  g("add", "-A"); g("commit", "-qm", "deliverable");
  return { dir, base };
}
const claim = (refs: string[]): Claim => ({ status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [], evidence: refs.map((ref) => ({ kind: "file" as const, ref })) });

/** A one-page PDF with `text` (hand-written, valid xref). */
function pdf(text: string): Uint8Array {
  const stream = `BT /F1 18 Tf 50 750 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, k) => { offs.push(out.length); out += `${k + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

async function run(kind: WorkKind, files: Record<string, string | Uint8Array>, refs: string[], o: { renderer?: Renderer | null; acceptance?: AcceptanceItem[]; look?: (i: LookInput) => LookResult } = {}) {
  const r = repo(files);
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-wt-")) };
  const looks: LookInput[] = [];
  const deps: VerifyDeps = {
    cfg, git: realVerifyGit(cfg), run: runCommand,
    policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    producers: {
      render: renderProducer({
        cfg: () => DEFAULT_KINDS_CFG.render,
        detect: async (c) => (o.renderer === null ? undefined : o.renderer ?? detectRenderer(c)),
        ...(o.look ? { look: async (i: LookInput) => { looks.push(i); return o.look!(i); } } : {}),
      }),
    },
    record: () => 1, slot: createVerifySlots(1), now: Date.now,
  };
  clearVerifyCache();
  const v = await verify({
    orderId: `ord-${Math.random().toString(36).slice(2, 10)}`, project: "proj", folder: r.dir, repoFolder: r.dir, workKind: kind, size: "standard",
    brief: "b", baseSha: r.base, frozen: { kind: "none", why: "no_checks", detail: "" }, acceptance: o.acceptance ?? [], trigger: "settle", claim: claim(refs),
  }, deps);
  return { v, looks };
}

const hasPoppler = !!Bun.which("pdftoppm") && !!Bun.which("pdftotext");

describe("render producer in verify()", () => {
  test("no file named: blocked", async () => {
    const { v } = await run("document", { "out/r.pdf": pdf("Final report") }, []);
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("name the committed document file");
  });
  test("an office file with no renderer on the host is unavailable, never a pass", async () => {
    const { v } = await run("document", { "out/r.docx": "not really a docx" }, ["out/r.docx"], { renderer: null });
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("no headless renderer");
  });
  test.if(hasPoppler)("a clean PDF passes; a PDF with placeholder text fails", async () => {
    expect((await run("document", { "out/r.pdf": pdf("Quarterly summary for the board") }, ["out/r.pdf"])).v.result).toBe("pass");
    const bad = await run("document", { "out/r.pdf": pdf("Owner TBD") }, ["out/r.pdf"]);
    expect(bad.v.result).toBe("fail");
    expect(bad.v.reason).toContain("placeholder");
  });
  test.if(hasPoppler)("tester items: the look sees the pages; pass proves the item, unknown is never a pass", async () => {
    const acceptance: AcceptanceItem[] = [{ id: "a1", text: "the title says Quarterly summary", kind: "required-tester" } as AcceptanceItem];
    const ok = await run("document", { "out/r.pdf": pdf("Quarterly summary") }, ["out/r.pdf"], { acceptance, look: () => ({ called: true, costUsd: 0, items: [{ id: "a1", result: "pass", note: "seen" }] }) });
    expect(ok.v.result).toBe("pass");
    expect(ok.v.acceptancePasses).toEqual(["a1"]);
    expect(ok.looks[0]!.pages.length).toBeGreaterThan(0);
    const unk = await run("document", { "out/r.pdf": pdf("Quarterly summary") }, ["out/r.pdf"], { acceptance, look: () => ({ called: true, costUsd: 0, items: [{ id: "a1", result: "unknown", note: "cut" }] }) });
    expect(unk.v.result).toBe("blocked");
    const none = await run("document", { "out/r.pdf": pdf("Quarterly summary") }, ["out/r.pdf"], { acceptance });
    expect(none.v.result).toBe("unavailable");
  });
});

// The real renderer: slow (LibreOffice starts per file), so only when this host has one.
const renderer = await detectRenderer(DEFAULT_KINDS_CFG.render);
describe.if(!!renderer && hasPoppler)("with this host's renderer", () => {
  test("a sheet whose formulas compute passes; one with #DIV/0! fails", async () => {
    // A CSV with formulas becomes an .xlsx through the same renderer (setup only).
    const make = async (csv: string): Promise<Uint8Array> => {
      const t = mkdtempSync(join(tmpdir(), "neo-mk-"));
      mkdirSync(join(t, "in")); mkdirSync(join(t, "w", "out"), { recursive: true }); mkdirSync(join(t, "out"));
      writeFileSync(join(t, "in", "s.csv"), csv);
      spawnSync("chmod", ["-R", "777", join(t, "w")]);
      const argv = sofficeArgv(renderer!, t, "s.csv", "xlsx", "out", `neo-render-mk-${Date.now()}`);
      const res = spawnSync(argv[0]!, argv.slice(1), { timeout: 120_000 });
      expect(res.status).toBe(0);
      return new Uint8Array(await Bun.file(renderer!.kind === "docker" ? join(t, "w", "out", "s.xlsx") : join(t, "out", "s.xlsx")).arrayBuffer());
    };
    const good = await make("a,b,sum\n1,2,=A2+B2\n");
    expect((await run("sheet", { "b/s.xlsx": good }, ["b/s.xlsx"], { renderer: renderer! })).v.result).toBe("pass");
    const bad = await make("a,b,ratio\n4,0,=A2/B2\n");
    const v = (await run("sheet", { "b/s.xlsx": bad }, ["b/s.xlsx"], { renderer: renderer! })).v;
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("#DIV/0!");
  }, 240_000);
});
