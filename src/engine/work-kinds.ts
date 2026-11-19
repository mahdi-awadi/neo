/**
 * The kind router (plan P5 5.1 / v2 K, ADR-0121): kinds of work beyond code. Each kind is a worker profile (model,
 * skills, helpers, tools) plus a check the engine runs (`verify-profile.ts` maps the kind to its required evidence).
 *
 * Pure: config reading, the router and the brief text. Everything sits behind `kinds.enabled` (default false): with
 * it off the company is offered the code kinds only, with today's text, and a kind beyond code is refused, never downgraded.
 * Customer work never gets a kind beyond code (it never reaches the subscription, and a research run fetches the web).
 */
import { ALL_WORK_KINDS, isBeyondCodeKind, WORK_KINDS, type BeyondCodeKind, type WorkKind } from "./verdict";
import type { RunDeps } from "./session-runner";
import { MAX_COUNT } from "./limits";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
const posInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_COUNT) : d);
const str = (v: unknown, d: string): string => (typeof v === "string" && v.trim() !== "" ? v.trim() : d);
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];
const effort = (v: unknown, d: Effort): Effort => (EFFORTS.includes(v as Effort) ? (v as Effort) : d);
const strList = (v: unknown, d: readonly string[]): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()))] : [...d];

export interface ResearchKindCfg {
  /** The lead's model (a tier word or id, through `models.aliases`) and effort. */
  model: string; effort: Effort;
  /** The lead's token budget (the SDK task budget, as `workers.<path>.taskBudgetTokens`). */
  taskBudgetTokens: number;
  /** The web `searcher` helpers' model and effort. */
  searcherModel: string; searcherEffort: Effort;
  /** The link check: at most this many distinct links; per link a timeout and a byte cap. */
  maxLinks: number; fetchTimeoutMs: number; fetchMaxBytes: number;
  /** The judge reads this many claims (picked by the engine) with their fetched source text. */
  sampleClaims: number; sourceChars: number; judgeTimeoutMs: number;
}

export interface RenderKindCfg {
  /** A host `soffice` binary, tried first. */
  soffice: string;
  /** Else this local Docker image (never pulled at check time) runs `soffice` with no network. */
  image: string;
  timeoutMs: number;
  /** Pages rendered to PNG for the look. */
  maxPages: number;
  /** The fresh look at the render (only when the order has `required-tester` items). */
  lookTimeoutMs: number;
}

export interface DataKindCfg { runTimeoutMs: number }

export interface KindsCfg {
  enabled: boolean;
  /** Skills added to a configured worker skill list for this kind only (ADR-0112 lists). */
  skills: Record<BeyondCodeKind, string[]>;
  research: ResearchKindCfg;
  render: RenderKindCfg;
  data: DataKindCfg;
}

export const DEFAULT_KINDS_CFG: Readonly<KindsCfg> = Object.freeze({
  enabled: false,
  skills: {
    research: ["anthropic-skills:deep-research"],
    document: ["anthropic-skills:docx", "anthropic-skills:pdf"],
    slides: ["anthropic-skills:pptx", "anthropic-skills:pdf"],
    sheet: ["anthropic-skills:xlsx"],
    data: ["dataviz"],
    browser: [],
  },
  research: {
    model: "opus", effort: "high", taskBudgetTokens: 500_000, searcherModel: "haiku", searcherEffort: "low",
    maxLinks: 40, fetchTimeoutMs: 15_000, fetchMaxBytes: 2_000_000, sampleClaims: 5, sourceChars: 6_000, judgeTimeoutMs: 300_000,
  },
  render: { soffice: "soffice", image: "gotenberg/gotenberg:8", timeoutMs: 120_000, maxPages: 3, lookTimeoutMs: 300_000 },
  data: { runTimeoutMs: 300_000 },
}) as Readonly<KindsCfg>;

/** Key by key: a bad value is its default, so one bad key never turns the switch on. */
export function readKindsCfg(raw: unknown): KindsCfg {
  const r = obj(raw);
  const d = DEFAULT_KINDS_CFG;
  const sk = obj(r.skills);
  const rs = obj(r.research);
  const rn = obj(r.render);
  const da = obj(r.data);
  return {
    enabled: bool(r.enabled, d.enabled),
    skills: {
      research: strList(sk.research, d.skills.research), document: strList(sk.document, d.skills.document),
      slides: strList(sk.slides, d.skills.slides), sheet: strList(sk.sheet, d.skills.sheet),
      data: strList(sk.data, d.skills.data), browser: strList(sk.browser, d.skills.browser),
    },
    research: {
      model: str(rs.model, d.research.model), effort: effort(rs.effort, d.research.effort),
      taskBudgetTokens: posInt(rs.taskBudgetTokens, d.research.taskBudgetTokens),
      searcherModel: str(rs.searcherModel, d.research.searcherModel), searcherEffort: effort(rs.searcherEffort, d.research.searcherEffort),
      maxLinks: posInt(rs.maxLinks, d.research.maxLinks), fetchTimeoutMs: posInt(rs.fetchTimeoutMs, d.research.fetchTimeoutMs),
      fetchMaxBytes: posInt(rs.fetchMaxBytes, d.research.fetchMaxBytes), sampleClaims: posInt(rs.sampleClaims, d.research.sampleClaims),
      sourceChars: posInt(rs.sourceChars, d.research.sourceChars), judgeTimeoutMs: posInt(rs.judgeTimeoutMs, d.research.judgeTimeoutMs),
    },
    render: {
      soffice: str(rn.soffice, d.render.soffice), image: str(rn.image, d.render.image), timeoutMs: posInt(rn.timeoutMs, d.render.timeoutMs),
      maxPages: posInt(rn.maxPages, d.render.maxPages), lookTimeoutMs: posInt(rn.lookTimeoutMs, d.render.lookTimeoutMs),
    },
    data: { runTimeoutMs: posInt(da.runTimeoutMs, d.data.runTimeoutMs) },
  };
}

/** The kinds `dispatch` / `todo add` offer the chief of staff: the code kinds alone while the switch is off. */
export function offeredKinds(cfg: Pick<KindsCfg, "enabled"> | undefined): readonly [WorkKind, ...WorkKind[]] {
  return cfg?.enabled === true ? ALL_WORK_KINDS : WORK_KINDS;
}

/** What the chief of staff reads about the kinds beyond code, appended to `WORK_KIND_GUIDE` only with the switch on. */
export const BEYOND_CODE_GUIDE =
  "Kinds beyond code, each with its own engine check: research (a report file; every claim has a link Neo fetches and a judge samples), document, slides, sheet (an office file that must open and render, with no placeholder text and sheet formulas that compute), data (a script whose second run gives the same numbers, and a chart file), browser (a task in the shared browser with before and after captures; publish, pay and send ask the operator first).";

/** Why a kind cannot be used for this order, or undefined when it can. A refusal, never a downgrade to a code kind. */
export function kindRefusal(kind: WorkKind | undefined, o: { enabled: boolean; customer: boolean }): string | undefined {
  if (!isBeyondCodeKind(kind)) return undefined;
  if (o.customer) return `the kind "${kind}" is never used for customer work`;
  if (!o.enabled) return `the kind "${kind}" is off (config kinds.enabled)`;
  return undefined;
}

/** The web `searcher` helper of a research order: read-only, web search and fetch, a short answer with its sources. */
export function webSearcherPrompt(): string {
  return [
    "You are a web searcher for a research lead. The lead gives you ONE question.",
    "Use WebSearch to find sources and WebFetch to read them. Prefer primary sources (official pages, papers, filings) over summaries.",
    "Never change anything. You have no shell and no write tools.",
    "Answer in under 2,000 tokens: short findings, each with the exact URL it came from, then one line that answers the question. A finding with no URL is not a finding.",
  ].join("\n");
}

const WEB_SEARCHER_DESCRIPTION =
  "Cheap web search on a small model: give it one question; it searches and reads pages and returns findings, each with its URL, in under 2,000 tokens. Run several at once for independent questions.";
const WEB_SEARCHER_TOOLS = ["WebSearch", "WebFetch", "Read", "Grep", "Glob"];

/**
 * The run settings a kind beyond code adds on top of the path's profile (the call site passes them as the `profileDeps`
 * base, so they win over the path's own). Undefined for a code kind, a customer order or the switch off: today's run.
 * `pathSkills` is the path's configured skill list: a kind's skills are added to a LIST only ("all" already shows them).
 */
export function kindRunDeps(
  cfg: KindsCfg | undefined, kind: WorkKind | undefined, o: { customer: boolean; pathSkills?: RunDeps["skills"]; pin?: (model: string) => string },
): Partial<RunDeps> | undefined {
  if (!cfg || !isBeyondCodeKind(kind) || kindRefusal(kind, { enabled: cfg.enabled, customer: o.customer })) return undefined;
  const out: Partial<RunDeps> = {};
  const extra = cfg.skills[kind];
  if (Array.isArray(o.pathSkills) && o.pathSkills.length > 0 && extra.length > 0) out.skills = [...new Set([...o.pathSkills, ...extra])];
  if (kind === "research") {
    const r = cfg.research;
    out.model = r.model;
    out.effort = r.effort;
    out.taskBudgetTokens = r.taskBudgetTokens;
    out.webFetch = true;
    out.agents = {
      searcher: {
        // A helper's model is not pinned by profileDeps (only the lead's is), so the call site's pin expands a tier word.
        description: WEB_SEARCHER_DESCRIPTION, prompt: webSearcherPrompt(), model: (o.pin ? o.pin(r.searcherModel) : r.searcherModel).replace(/\[1m\]$/i, ""), effort: r.searcherEffort,
        omitClaudeMd: true, autoCompactWindow: 100_000, tools: [...WEB_SEARCHER_TOOLS],
      },
    };
  }
  if (kind === "browser") out.browserTask = true;
  return out;
}

/** The brief lines of the kinds' checks (`verificationSection`), keyed by the required evidence. */
export function kindBriefLines(required: readonly string[], run: string): string[] {
  const out: string[] = [];
  if (required.includes("research")) {
    out.push("- Research: write the report as a Markdown file in the project and commit it; name it in `report` evidence (kind `doc`). Every claim (each bullet or paragraph outside headings and the Sources list) carries a full http(s) link, or a [n] marker that a Sources line `[n]: https://…` resolves. Neo fetches every link and a judge compares a sample of claims with the source text.");
  }
  if (required.includes("render")) {
    out.push("- Office file: commit the .docx, .pptx, .xlsx or .pdf and name it in `report` evidence (kind `file`). Neo opens it and renders it to PDF and PNG: no placeholder text (lorem, TODO, XXX, TBD), and every sheet formula must compute with no error value.");
  }
  if (required.includes("rerun")) {
    out.push(`- Data: commit a script and write .neo/evidence/${run}/data.json: {"run": ["<program>", "<arg>"…], "output": "<numbers file>", "chart": "<chart .png or .svg>"} (paths in the project). Neo runs the script twice in a clean checkout: the numbers file must be the same both times, and the chart must exist. Use the database read-only.`);
  }
  if (required.includes("browse")) {
    out.push(`- Browser task: use the shared browser. Save a before and an after screenshot of each step in .neo/evidence/${run}/ with browser.json: {"steps": [{"name": "…", "before": "<png>", "after": "<png>"}]}. A publish, pay or send click asks the operator first; never work around it.`);
  }
  return out;
}

/** True when the order is a kind beyond code whose run Neo checks itself: it is verified in `enforce` even on a project
 *  whose verification is off (D7 a: every kind has an engine check; it never ends on the worker's word). */
export function forcesEnforce(cfg: Pick<KindsCfg, "enabled"> | undefined, kind: WorkKind | undefined, customer: boolean): boolean {
  return cfg?.enabled === true && isBeyondCodeKind(kind) && !customer;
}
