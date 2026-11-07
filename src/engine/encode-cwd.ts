// Claude Code's project-dir encoding for a folder. A leaf module (no imports) so low-level modules such as
// instruction-files.ts and memory-dir.ts can use it without pulling in the session runner (import cycle).

/** Claude Code's project-dir key for a folder: every character that is not a letter or digit becomes "-"
 *  (checked in the CLI binary, 2026-11-07: `replace(/[^a-zA-Z0-9]/g, "-")`; the CLI also cuts keys over 200
 *  characters and adds a hash, which no folder on this host reaches). */
export function encodeCwd(folder: string): string {
  return folder.replace(/[^A-Za-z0-9]/g, "-");
}
