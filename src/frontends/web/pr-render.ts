// The console's PR views (ADR-0097, spec 8 and 10.3): the project's Pull requests block, a dependency group's
// sheet, the todo detail's PR link and an engine decision card. Pure render functions over the page's helpers
// (`Fmt`, as the size marks), so they are unit-tested in both languages. Every word comes from the catalogues
// (`pr.view.*`, `deps.*`); PR numbers, versions, counts, shas and project names are isolated runs, so a number
// never reorders inside Arabic text (operator rule: numbers are always left-to-right).
import type { DashDepGroup, DashDepPr, DashPrLink, TodoDetail } from "../../engine/dashboard";
import { depCardLines } from "../../engine/deps-card-lines";
import type { CsLine } from "../../engine/changeset-text";
import { lineHtml as csLineHtml } from "./changeset-render";
import type { Fmt } from "./history";

type Cat = Record<string, unknown>;
const httpUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\//.test(u);
const link = (url: unknown, inner: string, f: Fmt): string => (httpUrl(url) ? `<a href="${f.esc(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : inner);

/** "2 rounds", one or many, from the catalogue. */
const rounds = (n: number, f: Fmt): string => f.tx(`pr.view.rounds_${n === 1 ? "one" : "other"}`, { n: f.ltr(n) });

/** The Pull requests block: one row per link (number, title, state, who started it, rounds, the last event). */
export function prBlockHtml(links: readonly DashPrLink[], f: Fmt): string[] {
  return links.map((l) => {
    const what = l.last ? f.tx(`pr.view.event.${l.last.kind}_${l.last.count === 1 ? "one" : "other"}`, { n: f.ltr(l.last.count) }) + (l.last.sha ? ` (${f.ltr(l.last.sha)})` : "") : f.esc(f.tx("pr.view.noEvents"));
    return (
      `<div class="tart">${link(l.url, f.ltr(`#${l.number}`), f)}<span dir="auto">${f.iso(l.title)}</span>` +
      `<span class="tchip">${f.esc(f.tx(`pr.view.state.${l.state}`))}</span><span class="rfo">${f.esc(f.tx(`pr.view.origin.${l.origin}`))}</span>` +
      `<span class="rfo">${rounds(l.rounds, f)} · ${f.tx("pr.view.last", { what })}</span></div>`
    );
  });
}

const ECOSYSTEMS_NONE = "";
function depWhat(p: DashDepPr, f: Fmt): string {
  if (p.dep && p.from && p.to) return `${f.iso(p.dep)} ${f.ltr(`${p.from} → ${p.to}`)}`;
  if (p.group) return f.tx("pr.view.groupWhat", { group: f.iso(p.group) });
  return ECOSYSTEMS_NONE;
}

/** One dependency group's sheet: the counts by jump and failing checks, then each PR with `from → to`. */
export function depSheetHtml(g: DashDepGroup, f: Fmt): string {
  const head = f.tx("pr.view.head", {
    base: f.ltr(g.base), count: f.ltr(g.count), major: f.ltr(g.major), minor: f.ltr(g.minor), patch: f.ltr(g.patch), unknown: f.ltr(g.unknown), failing: f.ltr(g.failing),
  });
  const rows = g.prs.map((p) => {
    const line = f.tx("pr.view.line", {
      ref: link(p.url, f.ltr(`#${p.number}`), f), what: depWhat(p, f), jump: f.esc(f.tx(`pr.view.jump.${p.jump}`)), checks: f.esc(f.tx(`pr.view.checks.${p.ci}`)),
    });
    return `<div class="tart" dir="auto">${line}</div>`;
  });
  return `<div class="tart">${head}</div>${rows.join("")}`;
}

/** The todo detail's PR row: the link (project#number), its state and, for a round todo, the round. */
export function todoPrHtml(pr: NonNullable<TodoDetail["pr"]>, f: Fmt): string {
  const known = pr.state === "open" || pr.state === "paused";
  return f.tx("pr.view.todoLink", {
    ref: link(pr.url, f.ltr(`${pr.project}#${pr.number}`), f),
    state: known ? f.esc(f.tx(`pr.view.state.${pr.state}`)) : f.iso(pr.state),
    round: pr.round !== undefined ? f.tx("pr.view.round", { n: f.ltr(pr.round) }) : "",
  });
}

interface CardSpec {
  questions?: Array<{ recommended?: number }>;
  i18n?: { titleKey: string; contextKey: string; optionKeys: string[]; explanationKeys: string[]; reasonKey: string; facts: Record<string, string | number> };
}

/** The facts of a card as markup: a number is an LTR run, text an isolated run. The `lineCount` stays a number
 *  (the card's lines are rebuilt from it). The deps card also gets its project lines, in this catalogue. */
function cardVars(i: NonNullable<CardSpec["i18n"]>, cat: Cat, f: Fmt): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.facts)) vars[k] = typeof v === "number" ? f.ltr(v) : f.iso(v);
  if (i.contextKey === "deps.card.context") {
    const shown: Record<string, string | number> = { ...vars, lineCount: Number(i.facts.lineCount ?? 0) };
    vars.lines = depCardLines(cat, shown);
  } else if (i.contextKey === "cs.card.context") {
    // The approval card stores its step lines as keys and params (`linesJson`); this catalogue words them.
    let lines: CsLine[] = [];
    try {
      const parsed: unknown = JSON.parse(String(i.facts.linesJson ?? "[]"));
      if (Array.isArray(parsed)) lines = parsed as CsLine[];
    } catch { /* no lines: the card then fails closed to the stored text */ }
    if (!lines.length) throw new Error("no card lines");
    vars.lines = lines.map((l) => csLineHtml(l, f)).join("\n");
  } else if (i.contextKey === "cs.leg.context") {
    const part = (key: string, name: string, v: unknown): string => (v ? fill(cat, key, { [name]: f.iso(String(v)) }) : "");
    vars.lines = [
      part("cs.leg.change", "title", i.facts.title), part("cs.leg.detail", "detail", i.facts.detail), part("cs.leg.waitingOn", "projects", i.facts.waiting),
    ].filter(Boolean).join("<br>");
  }
  return vars;
}

function fill(cat: Cat, key: string, vars: Record<string, string>): string {
  let node: unknown = cat;
  for (const part of key.split(".")) node = node && typeof node === "object" ? (node as Cat)[part] : undefined;
  if (typeof node !== "string" || !node) throw new Error(`missing key ${key}`);
  return node
    .replace(/\{\{(\w+)\}\}/g, (_m, k: string) => {
      const v = vars[k];
      if (v === undefined) throw new Error(`missing fact ${k}`);
      return v;
    })
    .replace(/\n/g, "<br>");
}

/** The card's title in the operator's language, or undefined (no `i18n`, or a key or fact it cannot fill). */
export function engineTitleHtml(spec: CardSpec | undefined, cat: Cat, f: Fmt): string | undefined {
  const i = spec?.i18n;
  if (!i) return undefined;
  try {
    return fill(cat, i.titleKey, cardVars(i, cat, f));
  } catch {
    return undefined;
  }
}

/** An engine decision card from its `i18n` keys and facts (context, options with their explanation, the
 *  recommendation). "" when the spec has none, or a key or fact is missing: the caller then renders the stored
 *  English text as before (fail closed to what exists today). */
export function engineCardHtml(spec: CardSpec | undefined, cat: Cat, f: Fmt): string {
  const i = spec?.i18n;
  if (!i) return "";
  try {
    const vars = cardVars(i, cat, f);
    const rec = spec?.questions?.[0]?.recommended;
    const labels = i.optionKeys.map((k) => fill(cat, k, vars));
    const star = (n: number): string => (rec === n ? ` <span class="tchip">⭐ ${f.t("decision.recommended")}</span>` : "");
    let h = `<div dir="auto" class="rfo">${fill(cat, i.contextKey, vars)}</div>`;
    h += labels.map((label, n) => `<div>${f.ltr(`${n + 1}.`)} <bdi dir="auto">${label}</bdi>${star(n)} — <span dir="auto">${fill(cat, i.explanationKeys[n]!, vars)}</span></div>`).join("");
    if (rec !== undefined && labels[rec] !== undefined) h += `<div>⭐ ${f.t("decision.recommended")}: ${f.ltr(`${rec + 1}.`)} <bdi dir="auto">${labels[rec]}</bdi> — <span dir="auto">${fill(cat, i.reasonKey, vars)}</span></div>`;
    return h;
  } catch {
    return "";
  }
}
