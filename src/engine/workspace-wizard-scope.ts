import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { CATALOG_NAME_RE } from "./catalog";
import { engineTimeouts } from "./limits";
import { PAGE_MAX, type Ledger } from "./ledger";
import { canDelegatePortfolio, portfolioScope, type PortfolioScope } from "./workspace-portfolio";
import { readPreparedWizardBindings, WizardConflict } from "./workspace-wizard-store";

export interface WizardRoot { folder: string; identity: string }
const identity = (stat: { dev: bigint; ino: bigint }) => `${stat.dev}:${stat.ino}`;

export function wizardRoot(folder: string | undefined): WizardRoot | undefined {
  if (!folder) return;
  try {
    if (realpathSync(folder) !== folder) return;
    const stat = lstatSync(folder, { bigint: true });
    if (stat.isDirectory() && (stat.uid === 0n || stat.uid === BigInt(process.getuid!()))) return { folder, identity: identity(stat) };
  } catch { return; }
}

export function wizardScope(root: WizardRoot, project: string): PortfolioScope | undefined {
  if (!CATALOG_NAME_RE.test(project) || wizardRoot(root.folder)?.identity !== root.identity) return;
  try {
    const folder = join(root.folder, project);
    const directory = lstatSync(folder);
    const uid = process.getuid!();
    if (!directory.isDirectory() || directory.uid !== uid) return;
    const marker = lstatSync(join(folder, ".git"));
    if (!marker.isDirectory() || marker.uid !== uid) return;
    const head = lstatSync(join(folder, ".git", "HEAD"));
    if (!head.isFile() || head.nlink !== 1 || head.uid !== uid) return;
    const result = portfolioScope(project, folder);
    if (result && canDelegatePortfolio(result, root.folder)) return result;
  } catch { return; }
}

export function preparedWizardScopes(ledger: Ledger, workRoot: string | undefined) {
  const root = wizardRoot(workRoot);
  if (!root) return [];
  try {
    return readPreparedWizardBindings(ledger, root.folder, PAGE_MAX).flatMap(binding => {
      if (binding.rootIdentity !== root.identity) return [];
      const current = wizardScope(root, binding.scope.project);
      return current?.stamp === binding.scope.stamp ? [current] : [];
    });
  } catch { return []; }
}

export function wizardDirectoryExists(root: WizardRoot, project: string) {
  return !!lstatSync(join(root.folder, project), { throwIfNoEntry: false });
}

export function wizardReservedDirectoryMatches(root: WizardRoot, project: string, owned: string) {
  const directory = wizardRoot(join(root.folder, project));
  return directory?.identity === owned && wizardRoot(root.folder)?.identity === root.identity;
}

/** Anchor creation to the configured parent. mkdir is exclusive and is never recursive. */
export function reserveWizardDirectory(root: WizardRoot, project: string) {
  const fd = openSync(root.folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (wizardRoot(root.folder)?.identity !== root.identity ||
      identity(fstatSync(fd, { bigint: true })) !== root.identity) throw new WizardConflict("scope");
    const path = `/proc/self/fd/${fd}/${project}`;
    mkdirSync(path, 0o700);
    const owned = lstatSync(path, { bigint: true });
    fsyncSync(fd);
    if (!owned.isDirectory() || owned.uid !== BigInt(process.getuid!())) throw new WizardConflict("unsafe");
    return identity(owned);
  } finally { closeSync(fd); }
}

/** No template, ambient Git settings, hooks, remote operations or commit. */
export function initializeWizardDirectory(root: WizardRoot, project: string, owned: string) {
  const folder = join(root.folder, project);
  const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchor = `/proc/${process.pid}/fd/${fd}`;
    const current = () => wizardRoot(root.folder)?.identity === root.identity && realpathSync(folder) === folder &&
      identity(lstatSync(folder, { bigint: true })) === owned;
    if (basename(folder) !== project || identity(fstatSync(fd, { bigint: true })) !== owned || !current() ||
        lstatSync(join(anchor, ".git"), { throwIfNoEntry: false })) throw new WizardConflict("unsafe");
    const result = spawnSync("git", ["init", "--template=", "--quiet"], {
      cwd: anchor,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
      timeout: engineTimeouts().revParseMs || 5_000,
      maxBuffer: 8_192,
    });
    if (result.status !== 0 || !current()) throw new WizardConflict("unsafe");
    const scope = wizardScope(root, project);
    if (!scope) throw new WizardConflict("unsafe");
    return scope;
  } finally { closeSync(fd); }
}
