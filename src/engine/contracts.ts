// W6 contract gates (spec §7.1-§7.5, ADR-0103): the placeholders of a sided contract check, the contexts the hub builds
// before `verify`, and the contract baseline. The engine fills every placeholder; a value is checked against its
// pattern first and the argv never passes through a shell. A check passes on exit 0 only; a missing tool is
// "unavailable", never a pass. Pure, except `writeContractFile` (one bounded write into the throwaway checkout).
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type ApiType, CATALOG_NAME_RE, type CatalogEntry } from "./catalog";
import type { LegRole } from "./changeset-types";
import { ENVIRONMENTS, type Environment } from "./deploy-types";
import { fencedDir, nodeFenceFs } from "./path-fence";
import type { Awaitable } from "./verify";

export const CONTRACT_PLACEHOLDERS = ["{base}", "{head}", "{contract}", "{env}", "{api}", "{sha}"] as const;
export type ContractSide = "provider" | "consumer";
export interface ContractText { api: string; type: ApiType; project: string; sha: string; path: string; text: string; hash: string }
export type Missing = { unavailable: string };
export type ContractMode = "order" | "leg" | "revision" | "cell";

/** Built by the hub before `verify` (I/O); the contract producer only reads it. */
export interface ContractCtx {
  mode: ContractMode;
  envs: Environment[];
  provides: Array<{ api: string; type: ApiType; path: string; base: Partial<Record<Environment, ContractText | Missing>> }>;
  consumes: Array<{ api: string; type: ApiType; contract: Partial<Record<Environment, ContractText | Missing>> }>;
  /** A contract leg: provider-side checks do not apply (the note is the reason). */
  skipProvider?: string;
  /** The context cannot be built at all (for example: no accepted catalogue entry). Every sided check is unavailable. */
  unavailable?: string;
}

const SHA_RE = /^[0-9a-f]{40}$/;
/** A path the engine made: `.neo/contracts/<api>/<env>-<base|contract>.<ext>`. */
const MADE_PATH_RE = /^\.neo\/contracts\/[a-z0-9][a-z0-9._-]{0,61}\/(?:dev|staging|prod)-(?:base|contract)\.[a-z0-9]{1,10}$/;
/** A catalogue contract path: repo-relative, plain characters, no `..`, never starting with `-` (it is an argv word). */
const HEAD_PATH_RE = /^[A-Za-z0-9_@+][A-Za-z0-9._@+/-]{0,299}$/;
const TOKEN_RE = /\{[^{}]*\}/g;
const KNOWN = new Set<string>(CONTRACT_PLACEHOLDERS);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const missing = (why: string): Missing => ({ unavailable: why });
const isMissing = (v: unknown): v is Missing => !!v && typeof v === "object" && "unavailable" in v;

/** Why a check's placeholders are not allowed (spec §7.1), or undefined when they are fine. Pure. */
export function placeholderProblem(c: { run: string[] | string; side?: ContractSide; apis?: string[] }): string | undefined {
  if (typeof c.run === "string") return undefined; // a package script alias: the project's own, never filled
  const found = new Set<string>();
  const unknown = new Set<string>();
  for (const w of c.run) for (const t of w.match(TOKEN_RE) ?? []) (KNOWN.has(t) ? found : unknown).add(t);
  if (c.side === undefined) {
    // Unsided (W1) checks keep their words as they are: only the six engine placeholders are refused.
    const f = [...found][0];
    return f ? `placeholder ${f} is allowed only in a check with a side (provider or consumer)` : undefined;
  }
  const u = [...unknown][0];
  if (u) return `unknown placeholder ${u}`;
  if (c.side === "provider" && found.has("{contract}")) return "placeholder {contract} is not allowed in a provider-side check";
  if (c.side === "consumer") {
    for (const p of ["{base}", "{head}"]) if (found.has(p)) return `placeholder ${p} is not allowed in a consumer-side check`;
  }
  return undefined;
}

/** Put the engine's values into an argv (§7.2). Each value is checked against its pattern first; a value that fails,
 *  or a placeholder with no value, makes the check unavailable. One pass, so a value is never re-scanned. */
export function fillArgv(argv: string[], v: { env: Environment; api: string; sha: string; base?: string; head?: string; contract?: string }): string[] | Missing {
  const values: Record<string, string | undefined> = {
    "{env}": (ENVIRONMENTS as readonly string[]).includes(v.env) ? v.env : undefined,
    "{api}": typeof v.api === "string" && CATALOG_NAME_RE.test(v.api) ? v.api : undefined,
    "{sha}": typeof v.sha === "string" && SHA_RE.test(v.sha) ? v.sha : undefined,
    "{base}": typeof v.base === "string" && MADE_PATH_RE.test(v.base) ? v.base : undefined,
    "{head}": typeof v.head === "string" && HEAD_PATH_RE.test(v.head) && !v.head.split("/").some((s) => s === ".." || s === "" || s === ".") ? v.head : undefined,
    "{contract}": typeof v.contract === "string" && MADE_PATH_RE.test(v.contract) ? v.contract : undefined,
  };
  const out: string[] = [];
  for (const w of argv) {
    let bad: string | undefined;
    const filled = w.replace(TOKEN_RE, (t) => {
      if (!KNOWN.has(t)) { bad ??= `unknown placeholder ${t}`; return t; }
      const val = values[t];
      if (val === undefined) { bad ??= `the value for ${t} is missing or not valid`; return t; }
      return val;
    });
    if (bad) return missing(bad);
    out.push(filled);
  }
  return out;
}

/** Where the engine writes a contract for a check, relative to the checkout (§7.2). */
export function contractFilePath(api: string, env: Environment, kind: "base" | "contract", catalogPath: string): string | Missing {
  if (!CATALOG_NAME_RE.test(api)) return missing(`API name "${api.slice(0, 40)}" is not valid`);
  if (!(ENVIRONMENTS as readonly string[]).includes(env)) return missing(`environment "${String(env).slice(0, 20)}" is not valid`);
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(catalogPath);
  const ext = m ? m[1]!.toLowerCase() : "txt";
  return `.neo/contracts/${api}/${env}-${kind}.${ext}`;
}

/** Write one contract into the throwaway checkout at a path `contractFilePath` made. Refuses any other path. */
export function writeContractFile(checkout: string, rel: string, text: string): void {
  if (!MADE_PATH_RE.test(rel)) throw new Error(`refusing to write contract file ${rel.slice(0, 80)}`);
  // The checkout is untrusted (a commit can hold `.neo/contracts` or the file as a symlink): the folders are walked
  // through the handoff fence (a symlink must lead back inside), and a symlink at the leaf is refused, never followed.
  const dir = fencedDir(checkout, dirname(rel), nodeFenceFs, 0o700, true);
  if (typeof dir !== "string") throw new Error(`refusing to write contract file ${rel.slice(0, 80)}: ${dir.error}`);
  const full = join(dir, basename(rel));
  if (nodeFenceFs.stat(full)?.symlink) throw new Error(`refusing to write contract file ${rel.slice(0, 80)}: it is a symlink`);
  writeFileSync(full, text, { mode: 0o600, flag: "w" });
}

export type ContractExit =
  | { result: "pass" | "fail" | "timeout" }
  | { result: "unavailable"; reason: string };

/** Exit codes only (§7.5). 0 passes; a spawn error or an exit in `unavailableExits` is unavailable; a timeout never
 *  passes; any other exit fails. The output is never read here. */
export function contractExitResult(r: { exit: number | null; spawnError?: boolean; timedOut?: boolean }, unavailableExits: readonly number[]): ContractExit {
  if (r.spawnError) return { result: "unavailable", reason: "the tool could not be started" };
  if (r.timedOut) return { result: "timeout" };
  if (r.exit === null || r.exit === undefined) return { result: "fail" };
  if (r.exit === 0) return { result: "pass" };
  if (unavailableExits.includes(r.exit)) return { result: "unavailable", reason: `the tool is not available (exit ${r.exit})` };
  return { result: "fail" };
}

// ---- contexts (§7.3) and the baseline (§7.4): I/O only through the injected deps ----

export interface ContractCtxDeps {
  /** The project's accepted catalogue entry. */
  entry(project: string): CatalogEntry | undefined;
  /** The project that provides an API (name -> project, its folder and the API's catalogue row), if any. */
  providerOf(api: string): { project: string; folder: string; type: ApiType; path: string } | undefined;
  /** `git show <sha>:<path>`, bounded; undefined when absent. */
  show(folder: string, sha: string, path: string): Awaitable<string | undefined>;
  /** The commit a project runs in an environment; undefined = unknown. Never throws. */
  liveSha(project: string, env: Environment): Promise<string | undefined>;
  maxFileBytes: number;
  baseline: BaselineDeps;
}
export interface BaselineDeps {
  liveSha(project: string, env: Environment): Promise<string | undefined>;
  show(folder: string, sha: string, path: string): Awaitable<string | undefined>;
  maxFileBytes: number;
  /** A change-set `contract` leg in the range live..rangeHead whose gate covered `env`: the commit of that leg's own contract. */
  sanctioned(i: { provider: string; api: string; env: Environment; liveSha: string | undefined; rangeHead: string }): Promise<string | undefined>;
  /** The provider's catalogue row for an API. */
  providerOf(api: string): { project: string; folder: string; type: ApiType; path: string } | undefined;
}

async function readContract(d: { show: ContractCtxDeps["show"]; maxFileBytes: number }, i: { api: string; type: ApiType; project: string; folder: string; sha: string; path: string }): Promise<ContractText | Missing> {
  const text = await d.show(i.folder, i.sha, i.path);
  if (text === undefined) return missing(`contract file ${i.path} does not exist at ${i.sha.slice(0, 12)}`);
  if (Buffer.byteLength(text, "utf8") > d.maxFileBytes) return missing(`contract file ${i.path} is over ${d.maxFileBytes} bytes`);
  return { api: i.api, type: i.type, project: i.project, sha: i.sha, path: i.path, text, hash: sha256(text) };
}

/** The contract of an API as the provider runs it in an environment (`git show <live commit>:<path>`). */
async function liveContract(d: Pick<ContractCtxDeps, "providerOf" | "show" | "liveSha" | "maxFileBytes">, api: string, env: Environment): Promise<ContractText | Missing> {
  const p = d.providerOf(api);
  if (!p) return missing(`API ${api} has no provider`);
  const sha = await d.liveSha(p.project, env);
  if (!sha || !SHA_RE.test(sha)) return missing(`the live version of ${p.project} in ${env} is unknown`);
  return readContract(d, { api, type: p.type, project: p.project, folder: p.folder, sha, path: p.path });
}

/** §7.4: the contract the result is compared with. A `contract` leg the gate allowed in this range is the baseline
 *  itself (the removal is not refused again); otherwise the contract live in the environment. */
export async function contractBaseline(i: { provider: string; folder: string; api: string; env: Environment; rangeHead: string }, d: BaselineDeps): Promise<ContractText | Missing> {
  const p = d.providerOf(i.api);
  if (!p) return missing(`API ${i.api} has no provider`);
  const live = await d.liveSha(i.provider, i.env);
  const liveOk = live && SHA_RE.test(live) ? live : undefined;
  const sanctioned = await d.sanctioned({ provider: i.provider, api: i.api, env: i.env, liveSha: liveOk, rangeHead: i.rangeHead });
  if (sanctioned !== undefined) {
    if (!SHA_RE.test(sanctioned)) return missing(`the commit of the allowed contract leg for ${i.api} is not valid`);
    return readContract(d, { api: i.api, type: p.type, project: i.provider, folder: i.folder, sha: sanctioned, path: p.path });
  }
  if (!liveOk) return missing(`the live version of ${i.provider} in ${i.env} is unknown`);
  return readContract(d, { api: i.api, type: p.type, project: i.provider, folder: i.folder, sha: liveOk, path: p.path });
}

export async function buildContractCtx(
  i: { mode: ContractMode; project: string; folder: string; sha: string; baseSha?: string; envs: Environment[]; leg?: { changesetId: number; role: LegRole } },
  d: ContractCtxDeps,
): Promise<ContractCtx> {
  const envs: Environment[] = i.envs.length > 0 ? [...new Set(i.envs)] : ["dev"];
  const ctx: ContractCtx = { mode: i.mode, envs, provides: [], consumes: [] };
  const entry = d.entry(i.project);
  if (!entry) return { ...ctx, unavailable: `${i.project} has no accepted catalogue entry` };

  if (i.mode !== "cell") {
    for (const a of entry.provides) {
      const base: Partial<Record<Environment, ContractText | Missing>> = {};
      for (const env of envs) {
        if (i.mode === "order") {
          base[env] = i.baseSha && SHA_RE.test(i.baseSha)
            ? await readContract(d, { api: a.name, type: a.type, project: i.project, folder: i.folder, sha: i.baseSha, path: a.contract })
            : missing("the base commit of the order is unknown");
        } else if (i.mode === "revision") {
          base[env] = await contractBaseline({ provider: i.project, folder: i.folder, api: a.name, env, rangeHead: i.sha }, { ...d.baseline, providerOf: (n) => (n === a.name ? { project: i.project, folder: i.folder, type: a.type, path: a.contract } : d.providerOf(n)) });
        } else {
          const sha = await d.liveSha(i.project, env);
          base[env] = sha && SHA_RE.test(sha)
            ? await readContract(d, { api: a.name, type: a.type, project: i.project, folder: i.folder, sha, path: a.contract })
            : missing(`the live version of ${i.project} in ${env} is unknown`);
        }
      }
      ctx.provides.push({ api: a.name, type: a.type, path: a.contract, base });
    }
    if (i.mode === "leg" && i.leg?.role === "contract") {
      ctx.skipProvider = "a contract leg removes the old contract by design";
    }
  }

  for (const name of entry.consumes) {
    const p = d.providerOf(name);
    const contract: Partial<Record<Environment, ContractText | Missing>> = {};
    for (const env of envs) contract[env] = await liveContract(d, name, env);
    ctx.consumes.push({ api: name, type: p?.type ?? "openapi", contract });
  }
  return ctx;
}
