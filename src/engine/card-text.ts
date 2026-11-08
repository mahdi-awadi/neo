// The words of a card action's result (ADR-0102). A LEAF module: no imports, so the console bundle can use it
// next to the engine. The caller passes its own translate function: Telegram the EN catalogue
// (`translator(EN)`), the console i18next. Numbers, ids and times stay the caller's to isolate.

/** The code of an action result: a key under `card.result.` in both console catalogues (spec §3.5). */
export type ResultCode =
  | "allowed" | "denied" | "answered" | "resuming" | "acknowledged" | "done" | "drafting" | "sendAsked"
  | "already" | "busy" | "changed" | "gone" | "notWaiting" | "useAllowDeny" | "usePlanButtons" | "ackOnly"
  | "refused" | "unavailable" | "invalid";

export type Translate = (key: string, params?: Record<string, string | number>) => string;

/** What `resultText` reads of an action result. `params.surface` is a surface key (`telegram`, `web`, `company`,
 *  `engine`) and `params.ageMs` an age in milliseconds: both are worded here, so every caller says them alike. */
export interface ResultText {
  code: ResultCode;
  params?: Record<string, string | number>;
  detail?: string;
}

const SURFACES = new Set(["telegram", "web", "company", "engine"]);
/** Codes whose own line already says everything: a module's detail is not appended. */
const SELF_CONTAINED = new Set<ResultCode>(["already", "busy"]);

/** "2 s", "3 min", "5 h", "2 d": the age as the catalogue words it (`card.age.*`). */
export function ageText(ms: number, t: Translate): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return t("card.age.seconds", { n: s });
  if (s < 3600) return t("card.age.minutes", { n: Math.floor(s / 60) });
  if (s < 86_400) return t("card.age.hours", { n: Math.floor(s / 3600) });
  return t("card.age.days", { n: Math.floor(s / 86_400) });
}

/** One result as a line: the catalogue text of its code with its params, then the module's own detail. */
export function resultText(r: ResultText, t: Translate): string {
  const params: Record<string, string | number> = { ...(r.params ?? {}) };
  if (typeof params.surface === "string" && SURFACES.has(params.surface)) params.surface = t(`card.surface.${params.surface}`);
  if (typeof params.ageMs === "number") {
    params.age = ageText(params.ageMs, t);
    delete params.ageMs;
  }
  const base = t(`card.result.${r.code}`, params);
  return r.detail && !SELF_CONTAINED.has(r.code) ? `${base} — ${r.detail}` : base;
}

/** One result as the line a person reads: the module's own words when it has them (a refusal's reason, what a plan
 *  action did), else the catalogue's. A lost race (`already`, `busy`) always names who won, so it never shows a detail. */
export function resultLine(r: ResultText, t: Translate): string {
  return r.detail && !SELF_CONTAINED.has(r.code) ? r.detail : resultText(r, t);
}

/** A translate function over a nested catalogue (`{ card: { result: { done: "Done {{n}}" } } }`): dotted keys,
 *  `{{name}}` slots. A missing key answers the key itself. */
export function translator(catalogue: unknown): Translate {
  return (key, params) => {
    let node: unknown = catalogue;
    for (const part of key.split(".")) node = typeof node === "object" && node !== null ? (node as Record<string, unknown>)[part] : undefined;
    if (typeof node !== "string") return key;
    return node.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => (params && name in params ? String(params[name]) : m));
  };
}
