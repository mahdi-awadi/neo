/**
 * Acceptance items of a todo (WCCA W1, spec §3.6, ADR-0085). Items are fixed when the todo is made; nothing a
 * worker can call changes items or passes. An auto check runs outside the worker's governor, so it must use
 * a program of the accepted policy AND be allowed by the governor as a worker's Bash call in that folder.
 */
import { decide } from "./governor";

export type AcceptanceKind = "required-auto" | "required-human" | "info";
/** `i18n`: an engine-made item (ADR-0093) names its catalogue key + params, so the console renders it per locale;
 *  `text` is the English rendering Telegram and any fallback show. */
export interface AcceptanceItem { id: string; text: string; kind: AcceptanceKind; check?: string[]; i18n?: { key: string; params: Record<string, string | number> } }
export interface AcceptancePass { by: "engine" | "operator"; at: number; verificationId?: number }
export type AcceptancePasses = Record<string, AcceptancePass>;

const MAX_ITEMS = 10;
const MAX_TEXT = 300;
const MAX_CHECK_ARGS = 20;
const MAX_CHECK_ARG = 300;
const KINDS: readonly AcceptanceKind[] = ["required-auto", "required-human", "info"];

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
  ctx: { programs?: string[]; allowed: (argv: string[]) => boolean },
): { ok: true; items: AcceptanceItem[] } | { ok: false; problems: string[] } {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return { ok: false, problems: ["acceptance must be a list"] };
  if (raw.length > MAX_ITEMS) return { ok: false, problems: [`at most ${MAX_ITEMS} acceptance items`] };
  const problems: string[] = [];
  const items: AcceptanceItem[] = [];
  raw.forEach((entry, idx) => {
    const id = `a${idx + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`${id}: not an object`);
      return;
    }
    const { text, kind, check } = entry as Record<string, unknown>;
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
    if (!bad) items.push({ id, text: text as string, kind: kind as AcceptanceKind, ...(kind === "required-auto" ? { check: check as string[] } : {}) });
  });
  return problems.length ? { ok: false, problems } : { ok: true, items };
}

/** Required items without a recorded pass. `info` never blocks. */
export function acceptanceState(items: AcceptanceItem[], passes: AcceptancePasses):
  { complete: boolean; unmetAuto: AcceptanceItem[]; unmetHuman: AcceptanceItem[] } {
  const unmetAuto = items.filter((i) => i.kind === "required-auto" && !passes[i.id]);
  const unmetHuman = items.filter((i) => i.kind === "required-human" && !passes[i.id]);
  return { complete: unmetAuto.length === 0 && unmetHuman.length === 0, unmetAuto, unmetHuman };
}
