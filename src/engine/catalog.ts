// W6 catalogue entry (ADR-0103, spec 3.2, 4.1, 4.2): parse a project's neo.yaml (the Backstage subset) into a normalised
// CatalogEntry, hash it and diff two versions. Pure: no I/O, never executes or fetches anything, never throws.
// The text is hostile: size, node and depth caps apply before and during a bounded copy; the first problem refuses the
// whole version (fail closed). Fields Neo never reads from a project (environments, hosts, deploy rules) are ignored
// with one warning each (the W5 contract).
import { createHash } from "node:crypto";
import { canonicalJson } from "./deploy-manifest";

export const COMPONENT_TYPES = ["service", "website", "library", "app", "other"] as const;
export type ComponentType = (typeof COMPONENT_TYPES)[number];
export const API_TYPES = ["openapi", "asyncapi", "graphql", "grpc"] as const;
export type ApiType = (typeof API_TYPES)[number];
export const LIFECYCLES = ["experimental", "production", "deprecated"] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
export const CATALOG_NAME_RE = /^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$/;

export interface ApiEntry { name: string; type: ApiType; lifecycle: Lifecycle; owner?: string; contract: string }
export interface CatalogEntry {
  v: 1; name: string; type: ComponentType; lifecycle: Lifecycle; owner?: string; system?: string; description?: string;
  provides: ApiEntry[];
  consumes: string[];
  dependsOn: Array<{ kind: "component" | "resource"; name: string }>;
}
export interface CatalogLimits { maxBytes: number; maxNodes: number; maxDepth: number; maxApis: number; maxRefs: number }
export type CatalogRead = { ok: true; entry: CatalogEntry; hash: string; warnings: string[] } | { ok: false; error: string };

/** Never read from a project (W5 §4.3): ignored at the top level, under `spec` and under `metadata`, one warning each. */
const IGNORED_FIELDS = ["environments", "hosts", "deploy", "deployOwner", "migrations"] as const;
const MAX_TEXT = 200;
const MAX_PATH = 300;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

class Refuse extends Error {}
const refuse = (m: string): never => { throw new Refuse(m); };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Copy parsed YAML into plain data. Aliases are shared references, so each use counts as new nodes. */
function bounded(root: unknown, lim: CatalogLimits): unknown {
  let nodes = 0;
  const copy = (v: unknown, depth: number): unknown => {
    if (++nodes > lim.maxNodes) refuse(`neo.yaml has more than ${lim.maxNodes} nodes`);
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
    if (typeof v !== "object") return String(v);
    if (depth > lim.maxDepth) refuse(`neo.yaml is nested deeper than ${lim.maxDepth} levels`);
    if (Array.isArray(v)) return v.map((x) => copy(x, depth + 1));
    const out: Obj = Object.create(null) as Obj;
    for (const k of Object.keys(v)) {
      if (k === "__proto__") continue;
      out[k] = copy((v as Obj)[k], depth + 1);
    }
    return out;
  };
  return copy(root, 1);
}

function optText(o: Obj, key: string, where: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return refuse(`${where}.${key} must be text`);
  if (v.length > MAX_TEXT) return refuse(`${where}.${key} is longer than ${MAX_TEXT} characters`);
  if (CONTROL_RE.test(v)) return refuse(`${where}.${key} has control characters`);
  return v === "" ? undefined : v;
}

function oneOf<T extends string>(v: unknown, set: readonly T[], where: string): T {
  if (typeof v === "string" && (set as readonly string[]).includes(v)) return v as T;
  return refuse(`${where} must be one of ${set.join(", ")}`);
}

function checkName(v: unknown, where: string): string {
  if (typeof v !== "string" || !CATALOG_NAME_RE.test(v)) return refuse(`${where} is not a valid name (lowercase letters, digits, . _ -)`);
  return v;
}

/** Repo-relative contract path. No URL is ever fetched; nothing outside the repository can be named. */
function contractPath(v: unknown, api: string): string {
  const where = `API ${api}: definition.$text`;
  if (typeof v !== "string") return refuse(`${where} must be a repository-relative path`);
  if (v.length > MAX_PATH) return refuse(`${where} is too long`);
  if (CONTROL_RE.test(v)) return refuse(`${where} has control characters`);
  if (v.includes("://")) return refuse(`${where} must not be a URL`);
  if (v.includes("\\")) return refuse(`${where} must use / separators`);
  if (v.startsWith("/")) return refuse(`${where} must not be absolute`);
  let p = v;
  while (p.startsWith("./")) p = p.slice(2);
  const parts = p.split("/");
  if (parts.some((s) => s === "..")) return refuse(`${where} must not contain ..`);
  if (p === "" || parts.some((s) => s === "")) return refuse(`${where} is not a file path`);
  return p;
}

function refList(v: unknown, where: string): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return refuse(`${where} must be a list`);
  return v;
}

function apiRef(raw: unknown, where: string): string {
  if (typeof raw !== "string") return refuse(`${where}: a ref must be text`);
  let s = raw.trim();
  if (s.startsWith("api:")) s = s.slice(4);
  if (s.startsWith("default/")) s = s.slice(8);
  if (s.includes("/") || s.includes(":")) return refuse(`${where}: "${raw.slice(0, 60)}" names another namespace or kind`);
  return checkName(s, `${where} "${raw.slice(0, 60)}"`);
}

function depRef(raw: unknown): { kind: "component" | "resource"; name: string } {
  const where = "dependsOn";
  if (typeof raw !== "string") return refuse(`${where}: a ref must be text`);
  const s = raw.trim();
  const m = /^(component|resource):(.*)$/.exec(s);
  if (!m) return refuse(`${where}: "${raw.slice(0, 60)}" has no kind; use component: or resource: (use consumesApis for APIs)`);
  let name = m[2]!;
  if (name.startsWith("default/")) name = name.slice(8);
  if (name.includes("/") || name.includes(":")) return refuse(`${where}: "${raw.slice(0, 60)}" names another namespace`);
  return { kind: m[1] as "component" | "resource", name: checkName(name, `${where} "${raw.slice(0, 60)}"`) };
}

function ignoredWarnings(doc: Obj, label: string, warnings: string[]): void {
  const places: Array<[string, unknown]> = [["", doc], ["spec.", doc.spec], ["metadata.", doc.metadata]];
  for (const [prefix, o] of places) {
    if (!isObj(o)) continue;
    for (const f of IGNORED_FIELDS) {
      if (f in o) warnings.push(`${label}: "${prefix}${f}" is ignored (Neo never reads it from a project)`);
    }
  }
}

const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function build(text: string, project: string, lim: CatalogLimits): { entry: CatalogEntry; warnings: string[] } {
  if (typeof text !== "string") return refuse("neo.yaml must be text");
  if (Buffer.byteLength(text, "utf8") > lim.maxBytes) return refuse(`neo.yaml is larger than ${lim.maxBytes} bytes`);
  if (text.includes("\u0000")) return refuse("neo.yaml has a NUL character");
  let parsed: unknown;
  try { parsed = Bun.YAML.parse(text); } catch (e) { return refuse(`neo.yaml is not valid YAML: ${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 120)}`); }
  const plain = bounded(parsed, lim);
  const docs = (Array.isArray(plain) ? plain : [plain]).filter((d) => d !== null && d !== undefined);
  const warnings: string[] = [];
  let component: Obj | undefined;
  const apiDocs: Obj[] = [];
  for (const d of docs) {
    if (!isObj(d)) return refuse("every YAML document in neo.yaml must be a mapping");
    if (d.apiVersion !== undefined && !(typeof d.apiVersion === "string" && d.apiVersion.startsWith("backstage.io/"))) {
      return refuse("apiVersion must start with backstage.io/");
    }
    if (d.kind === "Component") {
      if (component) return refuse("neo.yaml has more than one Component");
      component = d;
    } else if (d.kind === "API") apiDocs.push(d);
  }
  if (!component) return refuse("neo.yaml has no Component document");
  if (apiDocs.length > lim.maxApis) return refuse(`neo.yaml has more than ${lim.maxApis} APIs`);

  const meta = isObj(component.metadata) ? component.metadata : refuse("Component: metadata is missing");
  const spec = isObj(component.spec) ? component.spec : refuse("Component: spec is missing");
  const name = checkName(meta.name, "Component: metadata.name");
  if (name !== project) refuse(`Component name "${name}" must equal the project folder name "${project}"`);
  ignoredWarnings(component, `Component ${name}`, warnings);

  const type = oneOf(spec.type, COMPONENT_TYPES, "Component: spec.type");
  const lifecycle = oneOf(spec.lifecycle, LIFECYCLES, "Component: spec.lifecycle");
  const owner = optText(spec, "owner", "Component: spec");
  const system = optText(spec, "system", "Component: spec");
  const description = optText(meta, "description", "Component: metadata");

  const provided = new Set<string>();
  const providesList = refList(spec.providesApis, "Component: spec.providesApis");
  const consumesList = refList(spec.consumesApis, "Component: spec.consumesApis");
  const dependsList = refList(spec.dependsOn, "Component: spec.dependsOn");
  if (providesList.length > lim.maxApis) return refuse(`providesApis has more than ${lim.maxApis} APIs`);
  if (consumesList.length + dependsList.length > lim.maxRefs) return refuse(`neo.yaml has more than ${lim.maxRefs} refs`);
  for (const p of providesList) provided.add(apiRef(p, "providesApis"));

  const provides: ApiEntry[] = [];
  const seen = new Set<string>();
  for (const a of apiDocs) {
    const am = isObj(a.metadata) ? a.metadata : refuse("API: metadata is missing");
    const aname = checkName(am.name, "API: metadata.name");
    if (seen.has(aname)) refuse(`API ${aname} is defined twice`);
    seen.add(aname);
    const as = isObj(a.spec) ? a.spec : refuse(`API ${aname}: spec is missing`);
    ignoredWarnings(a, `API ${aname}`, warnings);
    const atype = oneOf(as.type, API_TYPES, `API ${aname}: spec.type`);
    const alife = oneOf(as.lifecycle, LIFECYCLES, `API ${aname}: spec.lifecycle`);
    const aowner = optText(as, "owner", `API ${aname}: spec`);
    const def = as.definition;
    if (!isObj(def)) refuse(`API ${aname}: definition must be { $text: <repo-relative path> } (an inline definition is not accepted)`);
    const contract = contractPath((def as Obj).$text, aname);
    if (!provided.has(aname)) refuse(`API ${aname} is not listed in providesApis`);
    provides.push({ name: aname, type: atype, lifecycle: alife, ...(aowner ? { owner: aowner } : {}), contract });
  }
  for (const p of provided) if (!seen.has(p)) refuse(`providesApis names ${p} but no API document defines it`);

  const consumes = [...new Set(consumesList.map((r) => apiRef(r, "consumesApis")))].sort();
  for (const c of consumes) if (provided.has(c)) refuse(`the component consumes ${c}, an API it provides`);
  const depMap = new Map<string, { kind: "component" | "resource"; name: string }>();
  for (const r of dependsList) { const d = depRef(r); depMap.set(`${d.kind}:${d.name}`, d); }
  const dependsOn = [...depMap.keys()].sort().map((k) => depMap.get(k)!);

  const entry: CatalogEntry = {
    v: 1, name, type, lifecycle, ...(owner ? { owner } : {}), ...(system ? { system } : {}),
    ...(description ? { description } : {}), provides: provides.sort(byName), consumes, dependsOn,
  };
  return { entry, warnings };
}

/** Parse one neo.yaml. Never throws; the first problem refuses the whole version. */
export function parseCatalog(text: string, project: string, lim: CatalogLimits): CatalogRead {
  try {
    const { entry, warnings } = build(text, project, lim);
    return { ok: true, entry, hash: catalogHash(entry), warnings };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, error: e.message };
    // A parser failure (a stack overflow on deep nesting, for one) is a refusal, never a crash.
    return { ok: false, error: `neo.yaml could not be read: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}

/** sha256 hex of the canonical JSON: key order never matters. */
export function catalogHash(e: CatalogEntry): string {
  return createHash("sha256").update(canonicalJson(e)).digest("hex");
}

const apiLine = (a: ApiEntry): string => `${a.name} (${a.type}, ${a.lifecycle}${a.owner ? `, owner ${a.owner}` : ""}, contract ${a.contract})`;

/** Plain lines, stable order: scalar changes, then provided APIs, consumed APIs, dependencies (`+` added, `-` removed). */
export function catalogDiff(from: CatalogEntry | undefined, to: CatalogEntry): string[] {
  const out: string[] = [];
  if (!from) out.push(`+ component ${to.name} (${to.type}, ${to.lifecycle})`);
  else {
    for (const f of ["type", "lifecycle", "owner", "system", "description"] as const) {
      if (from[f] !== to[f]) out.push(`~ ${f}: ${from[f] ?? "(none)"} -> ${to[f] ?? "(none)"}`);
    }
  }
  const fromApis = new Map((from?.provides ?? []).map((a) => [a.name, a]));
  const toApis = new Map(to.provides.map((a) => [a.name, a]));
  for (const n of [...new Set([...fromApis.keys(), ...toApis.keys()])].sort()) {
    const a = fromApis.get(n), b = toApis.get(n);
    if (!a && b) out.push(`+ provides ${apiLine(b)}`);
    else if (a && !b) out.push(`- provides ${apiLine(a)}`);
    else if (a && b && canonicalJson(a) !== canonicalJson(b)) out.push(`~ provides ${n}: ${apiLine(a)} -> ${apiLine(b)}`);
  }
  const setDiff = (label: string, a: string[], b: string[]): void => {
    const sa = new Set(a), sb = new Set(b);
    for (const x of [...new Set([...a, ...b])].sort()) {
      if (!sa.has(x)) out.push(`+ ${label} ${x}`);
      else if (!sb.has(x)) out.push(`- ${label} ${x}`);
    }
  };
  setDiff("consumes", from?.consumes ?? [], to.consumes);
  setDiff("depends on", (from?.dependsOn ?? []).map((d) => `${d.kind}:${d.name}`), to.dependsOn.map((d) => `${d.kind}:${d.name}`));
  return out;
}
