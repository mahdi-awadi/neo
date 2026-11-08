// The console's cross-project views (WCCA W6 T19, spec §10.3, ADR-0103): the change-sets panel (a staged timeline, a chip
// per leg with one dot per target environment, the approval card), a change-set's sheet (plan, handoffs, matrices), the
// catalogue block of a project (with the waiting version and Accept / Reject) and the compatibility matrix. Pure
// functions over the page's helpers (`Fmt`, as deploy-render.ts), so they are unit-tested in both languages. Every word is a
// `cs.*`, `catalog.*` or `compat.*` catalogue key; every id, sha, hash, count, version, environment and date is an isolated
// left-to-right run (`f.ltr`), so Arabic text never reorders them (operator rule). The buttons carry the id, the action and
// the hash the route checks, so a stale card is refused on the server.
import type { CsCardView, CsLine, CsListRowView } from "../../engine/changeset-text";
import type { Fmt } from "./history";

/** One change-set as `GET /api/changesets?state=open` sends it. */
export interface CsItem extends CsListRowView { card: CsCardView }
/** One leg of a sheet. */
export interface CsSheetLeg {
  key: string; seq: number; project: string; role: string; state: string; after: string[]; todoId?: number; reason?: string; handoff?: string;
}
export type CellWord = "pass" | "fail" | "unavailable" | "not_checked";
/** The matrix as `GET /api/compat` and a sheet send it. */
export interface MatrixData {
  api: string; provider?: string; envs: string[];
  rows: Array<{ consumer: string; cells: Array<{ env: string; result: CellWord; sha?: string }> }>;
}
/** A sheet: the list row (its `legs` carry the live dots) plus the steps in detail and the matrix of each API. */
export interface CsSheet extends CsItem { steps: CsSheetLeg[]; matrices: MatrixData[] }
/** One project's catalogue block as `GET /api/catalog/:project` sends it. */
export interface CatalogBlock {
  project: string;
  accepted?: {
    hash: string; type: string; lifecycle: string; owner?: string; system?: string;
    provides: Array<{ name: string; type: string; contract: string }>; consumes: string[];
    dependsOn: Array<{ kind: string; name: string }>; blast: { direct: string[]; transitive: string[] };
  };
  waiting?: { hash: string; removed: boolean; seenAt: number; warnings: string[]; lines: string[] };
}

const SHORT_SHA = 7;
const HASH_SHOWN = 12;
const short = (s: string, n = SHORT_SHA): string => s.slice(0, n);
const KINDS = ["additive", "breaking"];
const STATES = ["proposed", "running", "needs_operator", "done", "cancelled", "rejected", "expired", "superseded"];
const LEG_STATES = ["held", "queued", "running", "checking", "ready", "live", "failed", "paused", "skipped", "cancelled"];
const ROLES = ["provider", "expand", "consumer", "contract"];
const LIVE = ["live", "not_live", "unknown", "not_applicable"];
const DOT: Record<string, string> = { live: "●", not_live: "○", unknown: "?", not_applicable: "–" };

/** A catalogue word for a closed set; any other value shows as it is, isolated. */
function word(prefix: string, set: readonly string[], v: string, f: Fmt): string {
  return set.includes(v) ? f.esc(f.tx(`${prefix}.${v}`)) : f.iso(v);
}
const CHIP_CLASS: Record<string, string> = {
  done: "st-done", live: "st-done", failed: "st-failed", rejected: "st-failed", needs_operator: "st-failed", proposed: "st-waiting", paused: "st-waiting",
};
/** A state chip: `cs.state.*` for a change-set, `cs.legState.*` for a leg. */
const stateChip = (state: string, f: Fmt, leg = false): string =>
  `<span class="tchip ${CHIP_CLASS[state] ?? "st-open"}">${leg ? word("cs.legState", LEG_STATES, state, f) : word("cs.state", STATES, state, f)}</span>`;
const list = (xs: readonly string[], wrap: (s: string) => string): string => xs.map(wrap).join(", ");

/** One card line in words. The keys are the engine's (`changeset-text.ts csCardView`). */
export function lineHtml(l: CsLine, f: Fmt): string {
  const p = l.params;
  const name = l.key.slice("cs.card.".length);
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v : []);
  if (name === "title") {
    return f.tx(l.key, { id: f.ltr(`#${p.id}`), title: f.iso(p.title), kind: word("cs.kind", KINDS, String(p.kind), f), provider: f.iso(p.provider) });
  }
  if (name.startsWith("step.")) {
    return f.tx(l.key, { seq: f.ltr(p.seq as number), prev: f.ltr(Number(p.prev ?? (p.seq as number) - 1)), projects: list(arr(p.projects), f.iso), envs: list(arr(p.envs), f.ltr) });
  }
  if (name === "affected") {
    const items = arr(p.items).map((x) => {
      const i = x.indexOf("|");
      return f.tx("cs.card.affectedItem", { project: f.iso(i < 0 ? x : x.slice(0, i)), via: f.iso(i < 0 ? "" : x.slice(i + 1)) });
    });
    return f.tx(l.key, { count: f.ltr(p.count as number), items: items.join("; ") });
  }
  if (name.startsWith("checks.")) return f.tx(l.key, { project: f.iso(p.project), count: f.ltr(p.count as number) });
  if (name === "state") return f.tx(l.key, { state: word("cs.state", STATES, String(p.state), f) });
  return f.esc(f.tx(l.key));
}
const linesHtml = (lines: readonly CsLine[], f: Fmt): string => lines.map((l) => `<div class="tart" dir="auto">${lineHtml(l, f)}</div>`).join("");

/** One dot per target environment: live, not live, unknown, not applicable. The word is the title and the label. */
function dotsHtml(envs: ReadonlyArray<{ env: string; state: string }>, f: Fmt): string {
  return envs
    .map((e) => {
      const st = LIVE.includes(e.state) ? e.state : "unknown";
      const label = f.esc(f.tx(`cs.live.${st}`));
      return `<span class="csdot csd-${st}" title="${label}" aria-label="${label}"><i aria-hidden="true">${DOT[st]}</i>${f.ltr(e.env)}</span>`;
    })
    .join("");
}

function buttonsHtml(c: CsCardView, id: number, f: Fmt): string {
  const b = c.buttons
    .map((x) => `<button class="${x.action === "approve" ? "chip ok" : "chip"}" type="button" data-act="cs-answer" data-id="${id}" data-action="${f.esc(x.action)}" data-hash="${f.esc(c.hash)}">${f.esc(f.tx(x.key))}</button>`)
    .join("");
  return b ? `<div class="acts">${b}</div>` : "";
}

function itemHtml(it: CsItem, f: Fmt): string {
  const chips = it.legs
    .map((l) => `<span class="cschip" data-role="${f.esc(l.role)}" data-state="${f.esc(l.state)}"><b>${f.iso(l.project)}</b>${word("cs.role", ROLES, l.role, f)} ${stateChip(l.state, f, true)}${dotsHtml(l.envs, f)}</span>`)
    .join('<span class="csarr" aria-hidden="true">›</span>');
  const open = !["done", "cancelled", "rejected", "expired", "superseded"].includes(it.state);
  const cancel = open ? `<button class="chip no" type="button" data-act="cs-cancel" data-id="${it.id}">${f.esc(f.tx("cs.button.cancel"))}</button>` : "";
  const acts = buttonsHtml(it.card, it.id, f);
  return (
    `<div class="dcard cscard" data-cs="${it.id}" data-state="${f.esc(it.state)}">` +
    `<div class="tart"><button class="chip" type="button" data-act="cs-open" data-id="${it.id}">${f.ltr(`#${it.id}`)}</button>` +
    `<b dir="auto">${f.iso(it.title)}</b>${stateChip(it.state, f)}<span class="tchip">${word("cs.kind", KINDS, it.kind, f)}</span>` +
    `<span class="rfo">${f.tx("cs.progress", { live: f.ltr(it.live), total: f.ltr(it.total) })}</span></div>` +
    `<div class="tart cstime">${chips}</div>` +
    linesHtml(it.card.lines.filter((l) => l.key !== "cs.card.title" && l.key !== "cs.card.nothing"), f) +
    `${acts}${cancel ? `<div class="acts">${cancel}</div>` : ""}</div>`
  );
}

/** The change-sets panel on the project dashboard; empty when no change-set is open. */
export function changesetsPanelHtml(items: readonly CsItem[], f: Fmt): string {
  if (items.length === 0) return "";
  return `<div class="tsect dcs"><h4>${f.t("cs.panel.title")}</h4>${items.map((i) => itemHtml(i, f)).join("")}</div>`;
}

const CELL_CLASS: Record<CellWord, string> = { pass: "st-done", fail: "st-failed", unavailable: "st-waiting", not_checked: "" };
/** Rows = consumers, columns = environments; a cell is its result word and the consumer commit it ran on. */
export function matrixHtml(m: MatrixData, f: Fmt): string {
  if (m.rows.length === 0) return `<div class="tart rfo">${f.tx("compat.noConsumers", { api: f.ltr(m.api) })}</div>`;
  const head = m.envs.map((e) => `<th scope="col">${f.ltr(e)}</th>`).join("");
  const body = m.rows
    .map((r) => {
      const cells = r.cells
        .map((c) => `<td data-result="${f.esc(c.result)}"><span class="tchip ${CELL_CLASS[c.result] ?? ""}">${f.esc(f.tx(`compat.cell.${c.result}`))}</span>${c.sha ? ` ${f.ltr(short(c.sha))}` : ""}</td>`)
        .join("");
      return `<tr><th scope="row" dir="auto">${f.iso(r.consumer)}</th>${cells}</tr>`;
    })
    .join("");
  return (
    `<div class="cmxbox" data-api="${f.esc(m.api)}"><div class="tart"><b>${f.ltr(m.api)}</b>` +
    (m.provider ? `<span class="rfo">${f.tx("compat.provider", { provider: f.iso(m.provider) })}</span>` : "") +
    `<button class="chip" type="button" data-act="compat-check" data-api="${f.esc(m.api)}">${f.esc(f.tx("compat.check"))}</button></div>` +
    `<div class="cmxscroll"><table class="cmx"><thead><tr><th scope="col">${f.esc(f.tx("compat.consumer"))}</th>${head}</tr></thead><tbody>${body}</tbody></table></div></div>`
  );
}

/** One change-set's sheet: the plan in words, each leg with its handoff, and the matrix of each API. */
export function changesetSheetHtml(d: CsSheet, f: Fmt): string {
  const legs = [...d.steps]
    .sort((a, b) => a.seq - b.seq)
    .map((l) => {
      const after = l.after.length ? `<span class="rfo">${f.tx("cs.sheet.after", { keys: list(l.after, f.iso) })}</span>` : "";
      const todo = l.todoId !== undefined ? `<button class="chip" type="button" data-act="todo-open" data-id="${l.todoId}">${f.ltr(`#${l.todoId}`)}</button>` : "";
      const reason = l.reason ? `<div class="rfo" dir="auto">${f.esc(l.reason)}</div>` : "";
      const handoff = l.handoff ? `<details class="csho"><summary>${f.esc(f.tx("cs.sheet.handoff"))}</summary><pre dir="auto">${f.esc(l.handoff)}</pre></details>` : "";
      return `<div class="tart csleg" data-leg="${f.esc(l.key)}"><span class="tchip">${f.tx("cs.sheet.step", { seq: f.ltr(l.seq) })}</span><b>${f.iso(l.project)}</b>${word("cs.role", ROLES, l.role, f)} ${stateChip(l.state, f, true)}${after}${todo}${reason}${handoff}</div>`;
    })
    .join("");
  return (
    `<div class="tsect dcs cssheet" data-cs="${d.id}"><h4>${f.tx("cs.sheet.title", { id: f.ltr(`#${d.id}`) })}</h4>` +
    itemHtml(d, f) +
    `<h4>${f.t("cs.sheet.legs")}</h4>${legs}` +
    (d.matrices.length ? `<h4>${f.t("compat.title")}</h4>${d.matrices.map((m) => matrixHtml(m, f)).join("")}` : "") +
    `</div>`
  );
}

/** The project's catalogue block; empty when there is neither an accepted nor a waiting version. */
export function catalogBlockHtml(d: CatalogBlock | null | undefined, f: Fmt): string {
  if (!d || (!d.accepted && !d.waiting)) return "";
  const a = d.accepted;
  let h = `<div class="tsect dcat"><h4>${f.t("catalog.title")}</h4>`;
  if (a) {
    const row = (key: string, value: string): string => `<div class="tart"><span class="rfo">${f.esc(f.tx(key))}</span>${value}</div>`;
    const none = f.esc(f.tx("catalog.none"));
    h += `<div class="tart"><span class="tchip">${f.iso(a.type)}</span><span class="tchip">${f.iso(a.lifecycle)}</span>${a.owner ? `<span class="rfo">${f.tx("catalog.owner", { owner: f.iso(a.owner) })}</span>` : ""}<span class="rfo">${f.tx("catalog.accepted", { hash: f.ltr(short(a.hash, HASH_SHOWN)) })}</span></div>`;
    h += row("catalog.provides", a.provides.length ? a.provides.map((x) => `${f.ltr(x.name)} ${f.ltr(x.contract)}`).join(", ") : none);
    h += row("catalog.consumes", a.consumes.length ? list(a.consumes, f.ltr) : none);
    h += row("catalog.dependsOn", a.dependsOn.length ? list(a.dependsOn.map((x) => `${x.kind}:${x.name}`), f.ltr) : none);
    h += row("catalog.blast", f.tx("catalog.blastCounts", { direct: f.ltr(a.blast.direct.length), transitive: f.ltr(a.blast.transitive.length) }) + (a.blast.direct.length ? ` · ${list(a.blast.direct, f.iso)}` : ""));
  }
  const w = d.waiting;
  if (w) {
    const lines = w.lines.map((x) => `<div class="tart rfo" dir="ltr">${f.esc(x)}</div>`).join("");
    const warns = w.warnings.map((x) => `<div class="tart rfo" dir="auto">${f.esc(x)}</div>`).join("");
    const btn = (action: string, cls: string): string => `<button class="${cls}" type="button" data-act="catalog-answer" data-project="${f.esc(d.project)}" data-action="${action}" data-hash="${f.esc(w.hash)}">${f.esc(f.tx(`catalog.${action}`))}</button>`;
    h += `<div class="dcard catwait" data-hash="${f.esc(w.hash)}"><div class="tart"><b>${f.t(w.removed ? "catalog.waitingRemoved" : "catalog.waiting")}</b>` +
      `${f.ltr(short(w.hash, HASH_SHOWN))}<span class="rfo">${f.ltr(f.date(w.seenAt))}</span></div>${lines}${warns}` +
      `<div class="acts">${btn("accept", "chip ok")}${btn("reject", "chip no")}</div></div>`;
  }
  return `${h}</div>`;
}
