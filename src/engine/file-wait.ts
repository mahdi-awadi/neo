import { splitCommands } from "./bash-walk";

/** A plain shell loop waiting for files, with no bound or other work in its
 * body. Keep quote marks until after identifying the condition. In particular
 * a quoted wildcard, heredoc body or shell parameter is not a pattern. */
export function fileWait(command: string): "multiple" | "single" | undefined {
  if (!command.includes("sleep") || !/\b(?:until|while)\s/.test(command)) return;
  if (/\b(?:nullglob|failglob|noglob)\b|\bset\s+(?:[-+]f|\+B)\b/.test(command)) return;
  const parts = splitCommands(command);
  let found: "single" | undefined;
  for (let i = 0; i < parts.length; i++) {
    const probe = /^(?:until\s+|while\s+!\s+)(?:\/(?:usr\/)?bin\/)?ls\s+(.+)$/.exec(parts[i]!);
    if (!probe) continue;
    const start = parts[i + 1];
    if (!start || !/^do(?:\s|$)/.test(start)) continue;
    const body = start === "do" ? parts[i + 2] : start.slice(2).trim();
    if (!body || !/^sleep\s+(\d+(?:\.\d+)?[smhd]?|\$\w+)$/.test(body)) continue;
    if (parts[i + (start === "do" ? 3 : 2)] !== "done") continue;
    const args = probe[1]!.replace(/\\.|"(?:[^"\\]|\\.)*"|'[^']*'|\$\{[^{}]*\}/g, "_");
    // Restrict the refusal to the default shell semantics we understand.
    // Skip options or other shell constructs that can change the expansion.
    if (/[#()]/.test(args)) continue;
    found = "single";
    let patterns = 0;
    for (const word of args.split(/\s+/)) {
      if (word.startsWith("-") || word.includes(">") || !/[*?]/.test(word)) continue;
      if (++patterns > 1 || /\{[^,{}]*,[^{}]*\}/.test(word)) return "multiple";
    }
  }
  return found;
}

const WAIT_READ_ONLY = new Set([
  "[", "[[", "test", "grep", "egrep", "fgrep", "rg", "ls", "stat", "cat", "tail", "head", "wc", "pgrep", "pidof", "ps", "kill",
]);
const WAIT_SLEEP = /^sleep\s+(?:\d+(?:\.\d+)?[smhd]?|\$\w+)$/;
const OUTPUT_TOKEN = /[^\s"'`;|&<>()=]{0,200}\.output\b/g;

function conditionCommand(part: string): string {
  const word = part.replace(/^!\s*/, "").split(/\s+/)[0] ?? "";
  return word.replace(/^(?:\/usr)?\/bin\//, "");
}

/** A loop that only polls read-only state and sleeps: `until grep … f; do sleep 3; done`.
 * Returns the basenames of the `.output` files named anywhere in the command, at most eight.
 * The command text itself is not kept. */
export function waitLoop(command: string): { names: string[] } | undefined {
  if (!command.includes("sleep") || !/\b(?:until|while)\s/.test(command)) return;
  const parts = splitCommands(command);
  const found = parts.some((_, i) => isWaitLoopAt(parts, i));
  if (!found) return;
  const names = new Set<string>();
  for (const token of command.match(OUTPUT_TOKEN) ?? []) {
    names.add(token.slice(token.lastIndexOf("/") + 1));
    if (names.size >= 8) break;
  }
  return { names: [...names] };
}

function isWaitLoopAt(parts: string[], i: number): boolean {
  const head = /^(?:until|while)\s+(.+)$/.exec(parts[i]!);
  if (!head) return false;
  let j = i;
  let cond: string | undefined = head[1]!;
  while (cond !== undefined) {
    if (!WAIT_READ_ONLY.has(conditionCommand(cond))) return false;
    cond = parts[++j];
    if (cond !== undefined && /^do(?:\s|$)/.test(cond)) break;
  }
  const start = parts[j];
  if (!start) return false;
  const inline = start.slice(2).trim();
  const body = inline || parts[++j];
  return !!body && WAIT_SLEEP.test(body) && parts[j + 1] === "done";
}
