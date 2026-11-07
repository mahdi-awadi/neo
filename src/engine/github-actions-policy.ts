// Approval boundary for explicit Actions and publication commands. Reuse the governor's shell reader so quoted
// mentions remain data and nested shell commands receive the same policy. Scripts and other
// API clients remain outside this reader; this is defense in depth, not a network firewall.
import { basename } from "node:path";
import { gitCall, walkBash } from "./bash-walk";

export type PublicationAction = "git push" | "git merge" | "remote merge" | "GitHub Actions launch/rerun" |
  "image/artifact publication" | "deployment/CI-CD" | "remote release configuration" | "GitHub write";

/** `gh` subcommands that write to a PR, an issue or a label (ADR-0097). Reads (view, list, checks, diff, status,
 *  checkout) and `pr merge` (its own action) are not here. */
const GITHUB_WRITE_SUBCOMMANDS: Record<string, readonly string[]> = {
  pr: ["create", "ready", "reopen", "close", "comment", "review", "edit", "update-branch", "lock", "unlock"],
  issue: ["create", "comment", "close", "reopen", "edit", "delete", "transfer", "lock", "unlock", "pin", "unpin", "develop"],
  label: ["create", "edit", "delete", "clone"],
};
const GITHUB_WRITE_ENDPOINT = /^(?:https?:\/\/[^/]+\/)?\/?repos\/[^/]+\/[^/]+\/(?:pulls|issues|labels)(?:\/.*)?$/;
const GRAPHQL_FIELD = /^(?:-[fF]|--(?:raw-field|field))(?:=(.*))?$/;

/** A `gh api graphql` call writes when its query holds a `mutation`, or reads its query or body from a file
 *  (it cannot be read here, so it fails closed). */
function graphqlWrites(args: string[]): boolean {
  const isQuery = (v: string | undefined) => v !== undefined && v.startsWith("query=");
  const writes = (v: string) => v.slice(6).startsWith("@") || /\bmutation\b/i.test(v.slice(6));
  for (let j = 1; j < args.length; j++) {
    const arg = args[j]!;
    if (arg === "--input" || arg.startsWith("--input=")) return true;
    const m = GRAPHQL_FIELD.exec(arg);
    let value: string | undefined;
    if (m) value = m[1] ?? args[++j];
    else if (/^-[fF]query=/.test(arg)) value = arg.slice(2);
    if (isQuery(value) && writes(value!)) return true;
  }
  return false;
}

/** gh global options may precede its command; keep one reader for Actions and publication. */
function afterOptions(words: string[], i: number, valued: readonly string[]): number {
  while (words[i]?.startsWith("-")) {
    const flag = words[i++]!;
    if (valued.includes(flag)) i++;
  }
  return i;
}

const GH_GROUPS_WITH_SUBCOMMAND = new Set(["pr", "issue", "label", "run", "workflow", "release", "repo"]);
/** Marker put where the subcommand should be when an unrecognised flag sits between the group and it: the real
 *  subcommand is then unknown, so every reader fails closed on it. */
const UNKNOWN_SUBCOMMAND = "\0unknown-flag";

/** The words after `gh` and its global options, with the group's own flags (`gh pr -R o/r comment`) dropped
 *  before the subcommand. An unknown flag there makes the subcommand unreadable (fails closed). */
function githubArgs(words: string[]): string[] {
  const at = afterOptions(words, 1, ["-R", "--repo", "--hostname"]);
  const group = words[at];
  if (!group || !GH_GROUPS_WITH_SUBCOMMAND.has(group)) return words.slice(at);
  let i = at + 1;
  while (words[i]?.startsWith("-")) {
    const flag = words[i]!;
    if (flag === "-R" || flag === "--repo" || flag === "--hostname") i += 2;
    else if (/^(?:--repo=|--hostname=|-R.)/.test(flag)) i += 1;
    else return [group, UNKNOWN_SUBCOMMAND, ...words.slice(i)];
  }
  return [group, ...words.slice(i)];
}

function mutatesApi(args: string[]): boolean {
  let method: string | undefined;
  let body = false;
  for (let j = 1; j < args.length; j++) {
    const arg = args[j]!;
    if (arg === "-X" || arg === "--method") method = args[++j];
    else if (arg.startsWith("--method=")) method = arg.slice(9);
    else if (arg.startsWith("-X")) method = arg.slice(2);
    else if (/^(?:-[fF]|--(?:raw-field|field|input))(?:=|$)/.test(arg) || /^-[fF].+/.test(arg)) body = true;
  }
  return !["GET", "HEAD", "OPTIONS"].includes((method ?? (body ? "POST" : "GET")).toUpperCase());
}

export function startsGithubActions(command: string, folder: string): boolean {
  return walkBash(command, folder, ({ words }) => {
    if (basename(words[0] ?? "") !== "gh") return undefined;
    const args = githubArgs(words);
    if ((args[0] === "workflow" && [ "run", UNKNOWN_SUBCOMMAND].includes(args[1] ?? "")) || (args[0] === "run" && ["rerun", UNKNOWN_SUBCOMMAND].includes(args[1] ?? ""))) return true;
    if (args[0] !== "api") return undefined;
    // gh api defaults to POST when fields or an input body are supplied.
    if (!mutatesApi(args)) return undefined;
    const trigger = /^(?:https?:\/\/[^/]+\/)?\/?repos\/[^/]+\/[^/]+\/(?:dispatches|actions\/workflows\/[^/]+\/dispatches|actions\/(?:runs|jobs)\/\d+\/rerun(?:-failed-jobs)?)\/?(?:\?.*)?$/;
    return args.some((arg) => trigger.test(arg)) ? true : undefined;
  }) === true;
}

/** Recognizable publication commands, not an arbitrary-script or network firewall (ADR-0081). */
export function publicationAction(command: string, folder: string): PublicationAction | undefined {
  if (startsGithubActions(command, folder)) return "GitHub Actions launch/rerun";
  return walkBash<PublicationAction>(command, folder, (seg) => {
    const git = gitCall(seg);
    if (git && (git.sub === "push" || (git.sub === "subtree" && git.args[0] === "push"))) return "git push";
    if (git && (git.sub === "merge" || git.sub === "pull")) return "git merge";
    let words = seg.words;
    let tool = basename(words[0] ?? "");
    // Direct package launchers and workspace selectors; opaque scripts remain outside the guarantee.
    const packageFlags = ["--filter", "-F", "-C", "--dir", "--cwd", "-w", "--workspace", "-p", "--package", "--prefix", "--registry", "--cache", "--userconfig"];
    if (["npx", "bunx", "pnpx"].includes(tool)) words = words.slice(afterOptions(words, 1, packageFlags));
    else if (["npm", "pnpm", "yarn", "bun"].includes(tool)) {
      const at = afterOptions(words, 1, packageFlags);
      words = ["exec", "dlx", "x"].includes(words[at] ?? "")
        ? words.slice(afterOptions(words, at + 1, packageFlags))
        : [words[0]!, ...words.slice(at)];
    }
    tool = basename(words[0] ?? "");
    const args = words.slice(1);
    if (tool === "gh") {
      const gh = githubArgs(words);
      if (gh[1] === UNKNOWN_SUBCOMMAND) return "GitHub write";
      if (gh[0] === "pr" && gh[1] === "merge") return "remote merge";
      if (gh[0] === "workflow" && ["enable", "disable"].includes(gh[1] ?? "")) return "remote release configuration";
      if (gh[0] === "release" && ["create", "upload", "edit", "delete", "delete-asset"].includes(gh[1] ?? "")) return "image/artifact publication";
      if (gh[0] === "repo" && gh[1] === "edit") return "remote release configuration";
      if (gh[0] === "api" && mutatesApi(gh)) {
        const endpoint = /^(?:https?:\/\/[^/]+\/)?\/?repos\/[^/]+\/[^/]+\/(?:pulls\/\d+\/merge|git\/refs(?:\/.*)?|contents\/.*|releases(?:\/.*)?|actions\/(?:workflows\/[^/]+\/(?:enable|disable)|permissions(?:\/.*)?))\/?(?:\?.*)?$/;
        if (gh.some((arg) => endpoint.test(arg))) return "remote release configuration";
      }
      if (gh[0] === "api" && mutatesApi(gh)) {
        if (gh.includes("graphql") ? graphqlWrites(gh) : gh.some((arg) => GITHUB_WRITE_ENDPOINT.test(arg.replace(/\?.*$/, "")))) return "GitHub write";
      }
      if (GITHUB_WRITE_SUBCOMMANDS[gh[0] ?? ""]?.includes(gh[1] ?? "")) return "GitHub write";
    }
    if (["docker", "podman", "docker-compose", "podman-compose"].includes(tool)) {
      const composeFlags = ["-f", "--file", "-p", "--project-name", "--project-directory", "--env-file", "--profile"];
      let docker = args.slice(afterOptions(args, 0, ["--context", "-c", "--config", "--host", "-H", "--log-level", "-l"]));
      if (tool.endsWith("-compose")) docker = args.slice(afterOptions(args, 0, composeFlags));
      else if (docker[0] === "compose") docker = docker.slice(afterOptions(docker, 1, composeFlags));
      if (docker[0] === "push" || (["image", "manifest"].includes(docker[0] ?? "") && docker[1] === "push")) return "image/artifact publication";
      if ((docker[0] === "build" || (docker[0] === "buildx" && ["build", "bake"].includes(docker[1] ?? ""))) &&
          docker.some((arg) => arg === "--push" || /(?:^|[,=])(?:type=registry|push=true)(?:,|$)/.test(arg))) return "image/artifact publication";
    }
    if (tool === "act" && !args.some((arg) => ["--list", "-l", "--help", "-h", "--version", "--dryrun", "-n"].includes(arg))) return "deployment/CI-CD";
    if (["npm", "pnpm", "yarn", "bun", "cargo"].includes(tool) &&
        (args[0] === "publish" || (tool === "yarn" && args[0] === "npm" && args[1] === "publish")) &&
        !args.includes("--dry-run")) return "image/artifact publication";
    if ((tool === "twine" && args[0] === "upload") || (tool === "dotnet" && args[0] === "nuget" && args[1] === "push")) return "image/artifact publication";
    if ((tool === "wrangler" && (["deploy", "publish", "rollback"].includes(args[0] ?? "") ||
          (["versions", "deployments"].includes(args[0] ?? "") && ["upload", "deploy", "rollback"].includes(args[1] ?? "")))) ||
        (tool === "fly" && args[0] === "deploy") ||
        (tool === "vercel" && !["logs", "inspect", "list", "ls", "whoami", "help", "--help", "-h", "--version", "-v", "dev", "build"].includes(args[0] ?? "")) ||
        (tool === "eas" && (args[0] === "submit" || args[0] === "update" || (args[0] === "build" && !args.includes("--local")))) ||
        (tool === "kubectl" && (["apply", "create", "replace", "set"].includes(args[0] ?? "") ||
          (args[0] === "rollout" && ["restart", "undo"].includes(args[1] ?? "")))) ||
        (tool === "helm" && ["upgrade", "install", "rollback"].includes(args[0] ?? ""))) return "deployment/CI-CD";
    return undefined;
  });
}
