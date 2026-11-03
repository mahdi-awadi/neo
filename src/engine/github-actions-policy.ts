// Cost boundary for explicit Actions launches. Reuse the governor's shell reader so quoted
// mentions remain data and nested shell commands receive the same policy. Scripts and other
// API clients remain outside this reader; this is defense in depth, not a network firewall.
import { basename } from "node:path";
import { walkBash } from "./bash-walk";

export function startsGithubActions(command: string, folder: string): boolean {
  return walkBash(command, folder, ({ words }) => {
    if (basename(words[0] ?? "") !== "gh") return undefined;
    let i = 1;
    // CLI global options can precede the command.
    while (words[i]?.startsWith("-")) {
      const flag = words[i++]!;
      if (["-R", "--repo", "--hostname"].includes(flag)) i++;
    }
    const args = words.slice(i);
    if ((args[0] === "workflow" && args[1] === "run") || (args[0] === "run" && args[1] === "rerun")) return true;
    if (args[0] !== "api") return undefined;
    let method: string | undefined;
    let body = false;
    for (let j = 1; j < args.length; j++) {
      const arg = args[j]!;
      if (arg === "-X" || arg === "--method") method = args[++j];
      else if (arg.startsWith("--method=")) method = arg.slice(9);
      else if (arg.startsWith("-X")) method = arg.slice(2);
      else if (/^(?:-[fF]|--(?:raw-field|field|input))(?:=|$)/.test(arg) || /^-[fF].+/.test(arg)) body = true;
    }
    // gh api defaults to POST when fields or an input body are supplied.
    if (["GET", "HEAD", "OPTIONS"].includes((method ?? (body ? "POST" : "GET")).toUpperCase())) return undefined;
    const trigger = /^(?:https?:\/\/[^/]+\/)?\/?repos\/[^/]+\/[^/]+\/(?:dispatches|actions\/workflows\/[^/]+\/dispatches|actions\/(?:runs|jobs)\/\d+\/rerun(?:-failed-jobs)?)\/?(?:\?.*)?$/;
    return args.some((arg) => trigger.test(arg)) ? true : undefined;
  }) === true;
}
