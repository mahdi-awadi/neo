// Claude Code's project-dir encoding for a cwd. A leaf module (no imports) so low-level modules such as
// instruction-files.ts can use it without pulling in the session runner (import cycle).

/** Claude Code's project-dir encoding for a cwd: every "/" and "." becomes "-". */
export function encodeCwd(folder: string): string {
  return folder.replace(/[/.]/g, "-");
}
