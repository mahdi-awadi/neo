/**
 * Acceptance items of a todo (WCCA W1, spec §3.6, ADR-0085). Items are fixed when the todo is made; nothing a
 * worker can call changes items or passes. An auto check runs outside the worker's governor, so it must use
 * a program of the accepted policy AND be allowed by the governor as a worker's Bash call in that folder.
 */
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

/** True when any path is outside the docs globs and the scratch globs. Test files count as code. */
export function codeEdited(paths: string[], globs: { docs: string[]; scratch: string[] }): boolean {
  const skip = [...globs.docs, ...globs.scratch].map((g) => new Bun.Glob(g));
  return paths.some((p) => !skip.some((g) => g.match(p)));
}

const sameItem = (a: AcceptanceItem, b: AcceptanceItem): boolean =>
  a.kind === b.kind && a.text === b.text && JSON.stringify(a.check ?? null) === JSON.stringify(b.check ?? null) &&
  (a.surface ?? null) === (b.surface ?? null) && (a.visible ?? null) === (b.visible ?? null);

/**
 * Merge a worker's proposal (its FULL own list; ids are assigned here) into the todo's items.
 * Before the first code edit the worker's set is replaced. After it the worker's existing items must come back
 * unchanged, in order, and only additions follow; they are marked `late`. Operator and company items never change.
 */
export function mergeProposal(
  current: AcceptanceItem[],
  proposal: AcceptanceItem[],
  f: { codeEdited: boolean; now: number; maxItems: number },
): { ok: true; items: AcceptanceItem[]; added: string[] } | { ok: false; problems: string[] } {
  const keep = current.filter((i) => i.origin !== "worker");
  const own = current.filter((i) => i.origin === "worker");
  const nextId = (used: AcceptanceItem[]) => 1 + Math.max(0, ...used.map((i) => Number(/^a(\d+)$/.exec(i.id)?.[1] ?? 0)));
  if (f.codeEdited) {
    const problems: string[] = [];
    own.forEach((o, n) => {
      const p = proposal[n];
      if (!p) problems.push(`${o.id}: missing; after the first code edit items are only added`);
      else if (!sameItem(o, p)) problems.push(`${o.id}: changed; after the first code edit items are only added`);
    });
    if (problems.length) return { ok: false, problems };
    let id = nextId(current);
    const added = proposal.slice(own.length).map((p): AcceptanceItem => ({ ...strip(p), id: `a${id++}`, origin: "worker", phase: "late", addedAt: f.now }));
    const items = [...current, ...added];
    if (items.length > f.maxItems) return { ok: false, problems: [`at most ${f.maxItems} acceptance items`] };
    return { ok: true, items, added: added.map((a) => a.id) };
  }
  let id = nextId(keep);
  const fresh = proposal.map((p): AcceptanceItem => ({ ...strip(p), id: `a${id++}`, origin: "worker", phase: "agreed", addedAt: f.now }));
  const items = [...keep, ...fresh];
  if (items.length > f.maxItems) return { ok: false, problems: [`at most ${f.maxItems} acceptance items`] };
  return { ok: true, items, added: fresh.map((a) => a.id) };
}

/** A proposal item without engine fields a worker must not set. */
function strip(p: AcceptanceItem): AcceptanceItem {
  const { id: _id, origin: _o, phase: _p, addedAt: _a, ...rest } = p;
  return rest as AcceptanceItem;
}
