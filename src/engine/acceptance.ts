/**
 * Acceptance items of a todo (WCCA W1, spec §3.6, ADR-0085). Items are fixed when the todo is made; nothing a
 * worker can call changes items or passes. An auto check runs outside the worker's governor, so it must use
 * a program of the accepted policy AND be allowed by the governor as a worker's Bash call in that folder.
 */
import { createHash } from "node:crypto";
import { decide } from "./governor";

export type AcceptanceKind = "required-auto" | "required-tester" | "required-human" | "info";
/** `i18n`: an engine-made item (ADR-0093) names its catalogue key + params, so the console renders it per locale;
 *  `text` is the English rendering Telegram and any fallback show. */
export interface AcceptanceItem {
  id: string; text: string; kind: AcceptanceKind; check?: string[]; i18n?: { key: string; params: Record<string, string | number> };
  /** Done contract (ADR-0115). Absent on old rows: origin company, phase agreed. */
  origin?: "operator" | "company" | "worker"; phase?: "agreed" | "late"; addedAt?: number;
  /** required-tester only; `visible`: user-facing text, so the tester checks every locale. */
  surface?: "ui" | "api"; visible?: boolean;
}
export interface AcceptancePass { by: "engine" | "operator"; at: number; verificationId?: number }
export type AcceptancePasses = Record<string, AcceptancePass>;

const MAX_ITEMS = 10;
const MAX_TEXT = 300;
const MAX_CHECK_ARGS = 20;
const MAX_CHECK_ARG = 300;
const KINDS: readonly AcceptanceKind[] = ["required-auto", "required-tester", "required-human", "info"];
const SURFACES: readonly string[] = ["ui", "api"];

export const ACCEPTANCE_GUIDE =
  "Add acceptance items when done needs proof. Kinds: required-auto (the engine runs `check`, an argv; use the project's own test commands), required-human (the operator confirms), info (never blocks). Max 10 items.";

/** Single-quote every argument, POSIX-safe (an embedded quote becomes '\''). */
export function quoteArgv(argv: string[]): string {
  return argv.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
}

/** The governor's verdict for this argv as a worker's Bash call in `folder`: true only for `allow`. */
export function governorAllows(folder: string): (argv: string[]) => boolean {
  return (argv) => "allow" in decide("Bash", { command: quoteArgv(argv) }, { folder });
}

export function parseAcceptance(
  raw: unknown,
  ctx: {
    programs?: string[]; allowed: (argv: string[]) => boolean;
    /** required-tester items are allowed only when the project's tester knob lists the work kind. */
    testerKinds?: boolean; origin?: AcceptanceItem["origin"]; firstId?: number;
  },
): { ok: true; items: AcceptanceItem[] } | { ok: false; problems: string[] } {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return { ok: false, problems: ["acceptance must be a list"] };
  if (raw.length > MAX_ITEMS) return { ok: false, problems: [`at most ${MAX_ITEMS} acceptance items`] };
  const problems: string[] = [];
  const items: AcceptanceItem[] = [];
  raw.forEach((entry, idx) => {
    const id = `a${(ctx.firstId ?? 1) + idx}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`${id}: not an object`);
      return;
    }
    const { text, kind, check, surface, visible } = entry as Record<string, unknown>;
    let bad = false;
    const fail = (m: string) => { problems.push(`${id}: ${m}`); bad = true; };
    if (typeof text !== "string" || text.length < 1 || text.length > MAX_TEXT) fail(`text must be 1-${MAX_TEXT} characters`);
    if (typeof kind !== "string" || !KINDS.includes(kind as AcceptanceKind)) {
      fail(`kind must be one of ${KINDS.join(", ")}`);
    } else if (kind === "required-auto") {
      if (check === undefined) fail("required-auto needs a check");
      else if (
        !Array.isArray(check) || check.length < 1 || check.length > MAX_CHECK_ARGS ||
        !check.every((a) => typeof a === "string" && a.length >= 1 && a.length <= MAX_CHECK_ARG)
      ) fail(`check must be 1-${MAX_CHECK_ARGS} strings of 1-${MAX_CHECK_ARG} characters`);
      else if (!ctx.programs) fail("no accepted policy for this project; use required-human or info");
      else if (!ctx.programs.includes(check[0] as string)) fail(`program "${check[0]}" is not one of the policy's programs`);
      else if (!ctx.allowed(check as string[])) fail("the governor does not allow this command");
    } else if (check !== undefined) {
      fail(`check is only for required-auto, not ${kind}`);
    }
    if (kind === "required-tester") {
      if (!ctx.testerKinds) fail("tester items need work kind ui or contract and the tester switched on");
      if (surface !== undefined && (typeof surface !== "string" || !SURFACES.includes(surface))) fail(`surface must be one of ${SURFACES.join(", ")}`);
      if (visible !== undefined && typeof visible !== "boolean") fail("visible must be true or false");
    } else if (surface !== undefined || visible !== undefined) {
      fail("surface and visible are only for required-tester");
    }
    if (!bad) {
      items.push({
        id, text: text as string, kind: kind as AcceptanceKind,
        ...(kind === "required-auto" ? { check: check as string[] } : {}),
        ...(kind === "required-tester" ? { ...(surface !== undefined ? { surface: surface as "ui" | "api" } : {}), ...(visible !== undefined ? { visible: visible as boolean } : {}) } : {}),
        ...(ctx.origin ? { origin: ctx.origin } : {}),
      });
    }
  });
  return problems.length ? { ok: false, problems } : { ok: true, items };
}

/** Stable across object key order and legacy defaults. Array order and command argument order are significant. */
export function acceptanceDigest(items: readonly AcceptanceItem[]): string {
  const fields = items.map(i => [
    i.id, i.text, i.kind, i.check ?? null,
    i.i18n ? [i.i18n.key, Object.entries(i.i18n.params).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)] : null,
    i.origin ?? "company", i.phase ?? "agreed", i.addedAt ?? null, i.surface ?? null, i.visible ?? null,
  ]);
  return createHash("sha256").update(JSON.stringify([1, fields])).digest("hex");
}

/** Worker additions may extend a plan but cannot substitute for or alter its operator criteria. */
export function matchesAdmittedAcceptance(items: readonly AcceptanceItem[], admitted: readonly AcceptanceItem[]): boolean {
  return new Set(items.map(i => i.id)).size === items.length &&
    acceptanceDigest(items.filter(i => i.origin !== "worker")) === acceptanceDigest(admitted);
}

export function operatorCriteria(criteria: readonly string[]): AcceptanceItem[] {
  return criteria.map((text, index) => ({ id: `a${index + 1}`, kind: "required-human", origin: "operator", text }));
}

/** Required items without a recorded pass. `info` never blocks. */
export function acceptanceState(items: AcceptanceItem[], passes: AcceptancePasses):
  { complete: boolean; unmetAuto: AcceptanceItem[]; unmetHuman: AcceptanceItem[] } {
  const unmetAuto = items.filter((i) => (i.kind === "required-auto" || i.kind === "required-tester") && !passes[i.id]);
  const unmetHuman = items.filter((i) => i.kind === "required-human" && !passes[i.id]);
  return { complete: unmetAuto.length === 0 && unmetHuman.length === 0, unmetAuto, unmetHuman };
}

/** Required items agreed before the first code edit: the done contract's size. `info` and late items do not count. */
export function agreedRequired(items: AcceptanceItem[]): number {
  return items.filter((i) => i.kind !== "info" && i.phase !== "late").length;
}

/** The done-contract facts of one verification (ADR-0115 decision 4): the rule is on at or above `minSize`; late items
 *  count only with `lateCounts`; with the rule on and no todo, `noTodo`. Undefined when the rule is off. Shared by the
 *  verify finish and the hub's reverify. */
export function doneContractFacts(
  c: { minSize: "off" | "standard" | "big"; lateCounts: boolean }, size: "quick" | "standard" | "big", items: AcceptanceItem[], hasTodo: boolean,
): { required: boolean; agreed: number; noTodo?: true } | undefined {
  if (c.minSize === "off") return undefined;
  const order = ["quick", "standard", "big"];
  const required = order.indexOf(size) >= order.indexOf(c.minSize);
  const agreed = c.lateCounts ? items.filter((i) => i.kind !== "info").length : agreedRequired(items);
  return { required, agreed, ...(required && !hasTodo ? { noTodo: true as const } : {}) };
}

/** True when any path is outside the docs globs and the scratch globs. Test files count as code. */
export function codeEdited(paths: string[], globs: { docs: string[]; scratch: string[] }): boolean {
  const skip = [...globs.docs, ...globs.scratch].map((g) => new Bun.Glob(g));
  return paths.some((p) => !skip.some((g) => g.match(p)));
}

/** The text an item is matched by when the worker gives no id: lower case, one space between words. */
const matchText = (t: string): string => t.toLowerCase().replace(/\s+/g, " ").trim();

/** Same terms: same kind, check, surface and visible, and the same text up to case and spacing. */
const sameItem = (a: AcceptanceItem, b: AcceptanceItem): boolean =>
  a.kind === b.kind && matchText(a.text) === matchText(b.text) && JSON.stringify(a.check ?? null) === JSON.stringify(b.check ?? null) &&
  (a.surface ?? null) === (b.surface ?? null) && (a.visible ?? null) === (b.visible ?? null);

/**
 * Merge a worker's proposal (its FULL own list) into the todo's items (ADR-0115 1.7).
 * Each proposal entry is matched to an existing item by the id the worker gives (`f.ids[n]`), else by its normalized
 * text; each existing item matches at most once, so a reordered list never misfiles an item. Unmatched entries are
 * new. Before the first code edit the worker's set is replaced (a matched own item keeps its id). After it every own
 * item must come back unchanged, and new entries are added as `late`. Operator and company items never change: an
 * entry matched to one must be an unchanged echo. An unknown id or an id sent twice is refused (fail closed).
 */
export function mergeProposal(
  current: AcceptanceItem[],
  proposal: AcceptanceItem[],
  f: { codeEdited: boolean; now: number; maxItems: number; ids?: Array<string | undefined> },
): { ok: true; items: AcceptanceItem[]; added: string[] } | { ok: false; problems: string[] } {
  const keep = current.filter((i) => i.origin !== "worker");
  const own = current.filter((i) => i.origin === "worker");
  const nextId = (used: AcceptanceItem[]) => 1 + Math.max(0, ...used.map((i) => Number(/^a(\d+)$/.exec(i.id)?.[1] ?? 0)));
  const problems: string[] = [];
  const matched = new Map<number, AcceptanceItem>();
  const used = new Set<string>();
  proposal.forEach((_p, n) => {
    const given = f.ids?.[n];
    if (given === undefined) return;
    const c = current.find((i) => i.id === given);
    if (!c) { problems.push(`${given}: no such item`); return; }
    if (used.has(c.id)) { problems.push(`${given}: sent twice`); return; }
    used.add(c.id);
    matched.set(n, c);
  });
  proposal.forEach((p, n) => {
    if (f.ids?.[n] !== undefined) return;
    const c = [...own, ...keep].find((i) => !used.has(i.id) && matchText(i.text) === matchText(p.text));
    if (c) { used.add(c.id); matched.set(n, c); }
  });
  for (const [n, c] of matched) if (c.origin !== "worker" && !sameItem(c, proposal[n]!)) problems.push(`${c.id}: set by the operator or the company; it cannot change`);
  const fresh = (p: AcceptanceItem, id: number, phase: "agreed" | "late"): AcceptanceItem => ({ ...strip(p), id: `a${id}`, origin: "worker", phase, addedAt: f.now });
  if (f.codeEdited) {
    for (const [n, c] of matched) if (c.origin === "worker" && !sameItem(c, proposal[n]!)) problems.push(`${c.id}: changed; after the first code edit items are only added`);
    for (const o of own) if (!used.has(o.id)) problems.push(`${o.id}: missing; after the first code edit items are only added`);
    if (problems.length) return { ok: false, problems };
    let id = nextId(current);
    const added = proposal.filter((_p, n) => !matched.has(n)).map((p) => fresh(p, id++, "late"));
    const items = [...current, ...added];
    if (items.length > f.maxItems) return { ok: false, problems: [`at most ${f.maxItems} acceptance items`] };
    return { ok: true, items, added: added.map((a) => a.id) };
  }
  if (problems.length) return { ok: false, problems };
  const keptOwn = [...matched.values()].filter((c) => c.origin === "worker");
  let id = nextId([...keep, ...keptOwn]);
  const added: string[] = [];
  const worker = proposal.flatMap((p, n): AcceptanceItem[] => {
    const c = matched.get(n);
    if (c && c.origin !== "worker") return []; // an unchanged echo of an operator or company item
    // A late item stays late: a clean tree later (stash, revert) never promotes it to the contract.
    if (c) return [{ ...strip(p), id: c.id, origin: "worker", phase: c.phase ?? "agreed", addedAt: c.addedAt ?? f.now }];
    const item = fresh(p, id++, "agreed");
    added.push(item.id);
    return [item];
  });
  const items = [...keep, ...worker];
  if (items.length > f.maxItems) return { ok: false, problems: [`at most ${f.maxItems} acceptance items`] };
  return { ok: true, items, added };
}

/** A proposal item without engine fields a worker must not set. */
function strip(p: AcceptanceItem): AcceptanceItem {
  const { id: _id, origin: _o, phase: _p, addedAt: _a, ...rest } = p;
  return rest as AcceptanceItem;
}
