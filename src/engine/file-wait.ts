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
