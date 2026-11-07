/**
 * Build the deploy shim as one compiled binary (ADR-0095): `bun tools/deploy/build-shim.ts [--target <t>] [--dry-run]`.
 * Output: dist/neo-deploy-shim-<version>-<target> and a .sha256 file next to it (dist/ is gitignored).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const TARGETS = ["bun-linux-x64-baseline", "bun-linux-arm64"] as const;
export type Target = (typeof TARGETS)[number];
export const DEFAULT_TARGET: Target = "bun-linux-x64-baseline";

export interface BuildPlan { outfile: string; argv: string[] }

export function planBuild(o: { root: string; version: string; sha: string; target: Target }): BuildPlan {
  const outfile = join(o.root, "dist", `neo-deploy-shim-${o.version}-${o.target}`);
  const argv = [
    "bun", "build", "--compile", `--target=${o.target}`,
    `--define=NEO_SHIM_VERSION=${JSON.stringify(o.version)}`, `--define=NEO_SHIM_BUILD=${JSON.stringify(o.sha)}`,
    join(o.root, "tools/deploy/shim/main.ts"), `--outfile=${outfile}`,
  ];
  return { outfile, argv };
}

export function parseArgs(args: string[]): { target: Target; dryRun: boolean } | { error: string } {
  let target: Target = DEFAULT_TARGET;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--target") {
      const t = args[++i];
      if (!TARGETS.includes(t as Target)) return { error: `--target must be one of ${TARGETS.join(", ")}` };
      target = t as Target;
    } else return { error: `unknown argument: ${a}` };
  }
  return { target, dryRun };
}

export async function main(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if ("error" in parsed) { console.error(parsed.error); return 64; }
  const root = resolve(import.meta.dir, "../..");
  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  const git = Bun.spawnSync(["git", "-C", root, "rev-parse", "--short=12", "HEAD"]);
  const sha = git.exitCode === 0 ? git.stdout.toString().trim() : "unknown";
  const plan = planBuild({ root, version, sha, target: parsed.target });
  if (parsed.dryRun) { console.log(plan.argv.join(" ")); return 0; }
  mkdirSync(join(root, "dist"), { recursive: true });
  const r = Bun.spawnSync(plan.argv, { stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) return r.exitCode ?? 1;
  const digest = createHash("sha256").update(readFileSync(plan.outfile)).digest("hex");
  writeFileSync(`${plan.outfile}.sha256`, `${digest}  ${plan.outfile.split("/").pop()}\n`);
  console.log(`${plan.outfile}\nsha256 ${digest}`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
