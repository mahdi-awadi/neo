import { z } from "zod";
import ts from "typescript";
import { findSecret } from "../../src/engine/secret-patterns";
import { WorkspaceFiles, workspaceRelativePath } from "../../src/engine/main-workspace-file-access";

const sourceBytes = 24 * 1024;
const hitsLimit = 64;
export const sourcePath = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,119}\.tsx?$/).refine(path => {
  try { return workspaceRelativePath(path) === path; }
  catch { return false; }
});
export const symbolName = z.string().regex(/^[$A-Za-z_][$\w]{0,63}$/).refine(value => !findSecret(value));
const line = z.number().int().min(0).max(10_000);
const range = z.object({ start_line: line, end_line: line }).refine(r => r.start_line <= r.end_line);
const definition = z.array(z.object({ relative_path: sourcePath, name_path: symbolName, body_location: range })).length(1);
const reference = z.object({
  reference_line: line.optional(),
  content_around_reference: z.string().max(4096).optional(),
});
const references = z.record(sourcePath, z.record(z.string().regex(/^[A-Za-z]{1,24}$/),
  z.union([reference, z.array(reference).max(hitsLimit)])));
const captures = z.strictObject({ definition: z.string().max(4096), references: z.string().max(32_768) });
type GitRead = (args: string[]) => Promise<string>;
export type SymbolLocation = { path: string; line: number; start: number; end: number; symbol: string };

export async function readTrialSources(folder: string, head: string, paths: readonly string[], git: GitRead) {
  const checkout = new WorkspaceFiles(folder, sourceBytes);
  const files = new Map<string, string>();
  // Each response is tied to the admitted HEAD and to the current file under the same descriptor fence.
  for (const path of paths) {
    const tree = await git(["ls-tree", "-z", head, "--", `:(literal)${path}`]);
    const entry = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(tree);
    if (!entry || entry[2] !== path) throw Error("Source unavailable");
    const content = await git(["cat-file", "blob", entry[1]!]);
    const current = checkout.read(path).text;
    if (Buffer.byteLength(content) > sourceBytes || current !== content) throw Error("Source changed");
    files.set(path, current);
  }
  return files;
}

/** Recheck uncommitted changes after the last asynchronous scope check. */
export function stillCurrent(folder: string, files: ReadonlyMap<string, string>) {
  const checkout = new WorkspaceFiles(folder, sourceBytes);
  return [...files].every(([path, text]) => checkout.read(path).text === text);
}

/** Semantic confirmation restricted to the approved snapshots. No project config, plugins, or module reads from disk. */
function symbolLocations(files: Map<string, string>, path: string, symbol: string) {
  const sources = new Map([...files].map(([file, text]) => ["/" + file, text]));
  const service = ts.createLanguageService({
    getCompilationSettings: () => ({ noLib:true, types:[], jsx:ts.JsxEmit.Preserve, moduleResolution:ts.ModuleResolutionKind.Bundler }),
    getScriptFileNames: () => [...sources.keys()],
    getScriptVersion: () => "1",
    getScriptSnapshot: file => {
      const text = sources.get(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "",
    fileExists: file => sources.has(file),
    readFile: file => sources.get(file),
  });
  const absolute = "/" + path;
  try {
    const program = service.getProgram();
    const file = program?.getSourceFile(absolute);
    if (!file) return;
    const named = file.statements.filter((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === symbol);
    if (named.length !== 1 || !named[0]?.name) return;
    const declaration = named[0].name.getStart(file);
    const origin = file.getLineAndCharacterOfPosition(declaration);
    const uses = service.findReferences(absolute, declaration)?.flatMap(group => group.references) ?? [];
    const key = (name: string, row: number) => `${name}:${row}`;
    const locations = new Map<string, SymbolLocation[]>();
    for (const use of uses) {
      const source = program?.getSourceFile(use.fileName);
      if (!source || (use.fileName === absolute && use.textSpan.start === declaration)) continue;
      const location = source.getLineAndCharacterOfPosition(use.textSpan.start);
      const filePath = use.fileName.slice(1);
      const position = key(filePath, location.line);
      const list = locations.get(position) ?? [];
      const matched = source.text.slice(use.textSpan.start, use.textSpan.start + use.textSpan.length);
      if (symbolName.safeParse(matched).success && !list.some(x => x.start === location.character)) {
        list.push({ path:filePath, line:location.line, start:location.character, end:location.character + use.textSpan.length, symbol:matched });
      }
      locations.set(position, list);
    }
    return { origin: { path, line:origin.line, start:origin.character, end:origin.character + symbol.length, symbol },
      references: (file: string, row: number) => locations.get(key(file,row)) ?? [] };
  } finally { service.dispose(); }
}

export function projectSerena(raw: unknown, files: Map<string, string>, path: string, symbol: string) {
  const captured = captures.parse(raw);
  const declared = definition.parse(JSON.parse(captured.definition))[0]!;
  if (declared.name_path !== symbol || declared.relative_path !== path) throw Error("Definition changed");
  const source = symbolLocations(files, path, symbol);
  if (!source || source.origin.line < declared.body_location.start_line || source.origin.line > declared.body_location.end_line) {
    throw Error("Definition unavailable");
  }
  const shortPrefix = "References without surrounding lines:\n";
  const rawRefs = captured.references.startsWith(shortPrefix)
    ? captured.references.slice(shortPrefix.length) : captured.references;
  const decoded: unknown = JSON.parse(rawRefs);
  const parsed = references.parse(Array.isArray(decoded) && decoded.length === 0 ? {} : decoded);
  const locations = new Map<string, SymbolLocation>();
  const add = (p: SymbolLocation) => locations.set(JSON.stringify(p), p);
  add(source.origin);
  let entries = 0, rejected = 0;
  for (const [file, kinds] of Object.entries(parsed)) {
    for (const group of Object.values(kinds)) {
      for (const hit of Array.isArray(group) ? group : [group]) {
        if (++entries > hitsLimit) throw Error("Too many references");
        const match = /^ {2}> *(\d+):(.*)$/m.exec(hit.content_around_reference ?? "");
        const number = hit.reference_line ?? (match ? Number(match[1]) : -1);
        const possible = source.references(file, number);
        const text = files.get(file);
        const disagrees = match && text?.split(/\r?\n/)[number] !== match[2];
        if (!text || possible.length !== 1 || disagrees) rejected++;
        else add(possible[0]!);
      }
    }
  }
  return { locations:[...locations.values()], rejected };
}
