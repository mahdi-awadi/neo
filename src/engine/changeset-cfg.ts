// Config readers for WCCA W6 `catalog` and `changesets` (ADR-0103, spec 13). Pure and key by key, like deploy-cfg:
// a value of the right type and range is kept, anything else keeps its default and adds ONE line to `warn`.
// Every switch is off by default (a bad switch never turns a feature on). The `verify.contracts` reader lives in
// verify-cfg.ts, next to W1's other verify readers.
import { isAbsolute } from "node:path";
import { isOrderSize, type OrderSize } from "./order-size";

type Raw = Record<string, unknown>;
type Warn = (message: string) => void;

export interface CatalogCfg {
  enabled: boolean;
  /** Repo-relative file the scan reads. */
  file: string;
  maxBytes: number; maxNodes: number; maxDepth: number; maxApis: number; maxRefs: number;
  readEveryMs: number;
  /** N: how far `what_changed` follows dependencies; 0 = off. */
  whatChangedDepth: number;
}
export type LegWorkClass = "interactive" | "background";
export interface HandoffCfg { dir: string; maxChars: number; contractDiffLines: number }
export interface ChangesetsCfg {
  enabled: boolean;
  maxLegs: number; legBriefMaxChars: number; legSectionMaxChars: number;
  legWorkClass: LegWorkClass;
  defaultSize: OrderSize;
  /** W: 0 = a proposed change-set never expires. */
  proposalTtlMs: number;
  /** N: 0 = no notice. */
  notLiveNoticeHours: number;
  remoteReadEveryMs: number;
  proposeDeploys: boolean;
  proposeRetryMs: number;
  handoff: HandoffCfg;
}

export const DEFAULT_CATALOG_CFG: Readonly<CatalogCfg> = {
  enabled: false, file: "neo.yaml", maxBytes: 65_536, maxNodes: 5000, maxDepth: 20, maxApis: 20, maxRefs: 100,
  readEveryMs: 300_000, whatChangedDepth: 1,
};
export const DEFAULT_CHANGESETS_CFG: Readonly<ChangesetsCfg> = {
  enabled: false, maxLegs: 12, legBriefMaxChars: 8000, legSectionMaxChars: 2500, legWorkClass: "background",
  defaultSize: "standard", proposalTtlMs: 0, notLiveNoticeHours: 48, remoteReadEveryMs: 600_000, proposeDeploys: true,
  proposeRetryMs: 600_000, handoff: { dir: ".neo/handoffs", maxChars: 12_000, contractDiffLines: 300 },
};

const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const sub = (v: unknown): Raw | undefined => (isObj(v) ? v : undefined);

/** One value: `undefined` is silently the default; a value that fails `ok` is the default plus one warning. */
function pick<T>(r: Raw, key: string, path: string, d: T, ok: (v: unknown) => v is T, why: string, warn: Warn): T {
  const v = r[key];
  if (v === undefined) return d;
  if (ok(v)) return v;
  warn(`config: ${path}.${key} ${why}; using the default`);
  return d;
}
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isInt0 = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const isInt1 = (v: unknown): v is number => isInt0(v) && v >= 1;
/** A repo-relative path: not empty, not absolute, no `..` segment, no `://`, no NUL. Keeps a read inside the repo. */
const isRelPath = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "" && !isAbsolute(v) && !v.includes("://") && !v.includes("\0") && !v.split(/[\\/]/).includes("..");
const NOTE = {
  bool: "must be true or false", int1: "must be a whole number of 1 or more", int0: "must be a whole number of 0 or more",
  rel: "must be a relative path inside the repo (no .. and no ://)",
};

export function readCatalogCfg(raw: unknown, warn: Warn): CatalogCfg {
  const r = sub(raw) ?? {};
  const d = DEFAULT_CATALOG_CFG;
  const p = "catalog";
  return {
    enabled: pick(r, "enabled", p, d.enabled, isBool, NOTE.bool, warn),
    file: pick(r, "file", p, d.file, isRelPath, NOTE.rel, warn),
    maxBytes: pick(r, "maxBytes", p, d.maxBytes, isInt1, NOTE.int1, warn),
    maxNodes: pick(r, "maxNodes", p, d.maxNodes, isInt1, NOTE.int1, warn),
    maxDepth: pick(r, "maxDepth", p, d.maxDepth, isInt1, NOTE.int1, warn),
    maxApis: pick(r, "maxApis", p, d.maxApis, isInt1, NOTE.int1, warn),
    maxRefs: pick(r, "maxRefs", p, d.maxRefs, isInt1, NOTE.int1, warn),
    readEveryMs: pick(r, "readEveryMs", p, d.readEveryMs, isInt1, NOTE.int1, warn),
    whatChangedDepth: pick(r, "whatChangedDepth", p, d.whatChangedDepth, isInt0, NOTE.int0, warn),
  };
}

export function readChangesetsCfg(raw: unknown, warn: Warn): ChangesetsCfg {
  const r = sub(raw) ?? {};
  const d = DEFAULT_CHANGESETS_CFG;
  const p = "changesets";
  if (r.handoff !== undefined && !isObj(r.handoff)) warn(`config: ${p}.handoff must be an object; using the default`);
  const h = sub(r.handoff) ?? {};
  const isClass = (v: unknown): v is LegWorkClass => v === "interactive" || v === "background";
  const isSize = (v: unknown): v is OrderSize => isOrderSize(v);
  return {
    enabled: pick(r, "enabled", p, d.enabled, isBool, NOTE.bool, warn),
    maxLegs: pick(r, "maxLegs", p, d.maxLegs, isInt1, NOTE.int1, warn),
    legBriefMaxChars: pick(r, "legBriefMaxChars", p, d.legBriefMaxChars, isInt1, NOTE.int1, warn),
    legSectionMaxChars: pick(r, "legSectionMaxChars", p, d.legSectionMaxChars, isInt1, NOTE.int1, warn),
    legWorkClass: pick(r, "legWorkClass", p, d.legWorkClass, isClass, "must be interactive or background", warn),
    defaultSize: pick(r, "defaultSize", p, d.defaultSize, isSize, "must be quick, standard or big", warn),
    proposalTtlMs: pick(r, "proposalTtlMs", p, d.proposalTtlMs, isInt0, NOTE.int0, warn),
    notLiveNoticeHours: pick(r, "notLiveNoticeHours", p, d.notLiveNoticeHours, isInt0, NOTE.int0, warn),
    remoteReadEveryMs: pick(r, "remoteReadEveryMs", p, d.remoteReadEveryMs, isInt1, NOTE.int1, warn),
    proposeDeploys: pick(r, "proposeDeploys", p, d.proposeDeploys, isBool, NOTE.bool, warn),
    proposeRetryMs: pick(r, "proposeRetryMs", p, d.proposeRetryMs, isInt1, NOTE.int1, warn),
    handoff: {
      dir: pick(h, "dir", `${p}.handoff`, d.handoff.dir, isRelPath, NOTE.rel, warn),
      maxChars: pick(h, "maxChars", `${p}.handoff`, d.handoff.maxChars, isInt1, NOTE.int1, warn),
      contractDiffLines: pick(h, "contractDiffLines", `${p}.handoff`, d.handoff.contractDiffLines, isInt1, NOTE.int1, warn),
    },
  };
}
