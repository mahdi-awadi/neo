// Scope classifier for the push scan (docs/superpowers/specs/2026-11-26-security-scan-scales-to-the-change.md).
// Decides whether a push needs the deep scan (every layer) or only the quick layers.
// Deterministic rules, no AI. Reasons hold a path or a pattern name, never file content.
//
// CLI: bun scope.ts <paths-file> <diff-file>
//   paths-file: NUL-separated repo paths. diff-file: `git log -p -U0` output.
//   stdout: line 1 `deep` or `quick`, then one reason per line. Any error: no stdout, exit 1.

import { readFileSync } from "node:fs";

export type ScopeLevel = "deep" | "quick";
export interface ScopeResult {
  level: ScopeLevel;
  reasons: string[];
}

const MANIFEST_BASENAME =
  /^(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.mod|go\.sum|requirements[^/]*\.txt|pyproject\.toml|Cargo\..+|Gemfile.*|composer\..+|mix\.(?:exs|lock))$/;

// Each word may carry a plural `s`/`es` (payments, secrets, uploads, permissions).
const SENSITIVE_WORD =
  /(?:^|[^a-z0-9])(auth(?!ors?(?:[^a-z0-9]|$))[a-z]*|(?:login|logout|oauth|jwt|passw(?:or)?d|payment|pay|billing|checkout|wallet|refund|upload|credential|secret|crypto|permission|rbac|acl|guard|governor|middleware|router|cors|csrf)(?:e?s)?)(?:[^a-z0-9]|$)/;

// Words that mark an auth check; a removed line holding one is a possibly dropped check.
const AUTH_CHECK_WORD =
  /\b(?:auth(?!ors?\b)[a-z]*|permission[a-z]*|rbac|csrf|cors|guard[a-z]*)\b/;

const NON_CODE_EXT = /\.(md|txt|css|scss|less|svg|png|jpe?g|gif|webp|ico|bmp|avif)$/i;
const NON_CODE_DIR = /(^|\/)(locales|i18n|docs)\//;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$|_test\.go$/;

const PATTERNS: Array<[string, RegExp]> = [
  ["eval(", /\beval\(/],
  ["new Function(", /\bnew Function\(/],
  ["child_process", /child_process/],
  ["Bun.spawn", /Bun\.spawn(?:Sync)?\(/],
  ["Bun.$", /Bun\.\$/],
  ["innerHTML", /\binnerHTML\b/],
  ["dangerouslySetInnerHTML", /dangerouslySetInnerHTML/],
  ["insertAdjacentHTML", /insertAdjacentHTML/],
  ["req.body|query|params", /\breq(?:uest)?\.(?:body|query|params)\b/],
  ["req|request.json|text|formData|body(", /\b(?:req|request)\.(?:json|text|formData|body)\(/],
  ["formData(", /\bformData\(/],
  ["Bun.serve(", /Bun\.serve\(/],
  ["route registration", /\b(?:app|router)\.(?:get|post|put|patch|delete)\(/],
  [".query(", /\.query\(/],
  [".unsafe(", /\.unsafe\(/],
  ["exec.Command", /\bexec\.Command/],
  ["Sprintf SQL", /Sprintf\(\s*["`]\s*(?:SELECT|INSERT|UPDATE|DELETE)\b/i],
  ["System.cmd(", /System\.cmd\(/],
  [":os.cmd(", /:os\.cmd\(/],
  ["Code.eval", /Code\.eval/],
  ["Ecto.Adapters.SQL.query", /Ecto\.Adapters\.SQL\.query/],
  ["fragment(", /\bfragment\(/],
  ["Phoenix route", /^\s*(?:get|post|put|patch|delete)\s+"\//],
  ["auth/crypto library", /jsonwebtoken|bcrypt|argon2|crypto\.subtle|createHash|randomBytes/],
];

const isCodeFile = (path: string): boolean =>
  !TEST_FILE.test(path) && !NON_CODE_EXT.test(path) && !NON_CODE_DIR.test(path);

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function infraReason(path: string): boolean {
  const base = baseName(path);
  return (
    /^Dockerfile/.test(base) ||
    /\.dockerfile$/i.test(base) ||
    /^(docker-)?compose[^/]*\.ya?ml$/i.test(base) ||
    path.startsWith(".github/workflows/") ||
    path === ".security/config.json" ||
    path.startsWith("tools/security/") ||
    /^\.env/.test(base) ||
    /\.(pem|key)$/i.test(base) ||
    /(^|\/)[^/]*migrations\//.test(path)
  );
}

function sensitivePath(path: string): boolean {
  // Split camelCase before lowercasing so `userLogin.ts` reads as `user login`.
  const words = path.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return SENSITIVE_WORD.test(words);
}

interface DiffLine {
  file: string | null;
  line: string;
  kind: "added" | "removed";
}

/**
 * Added and removed lines per file from `git log -p -U0` output. The current file comes only from
 * `diff --git a/<x> b/<y>` lines (y, up to the last " b/"); `+++`/`---` lines are never used to
 * switch file and never count as content, so an added line cannot spoof the file.
 * Unknown file counts as code (fail closed).
 */
function changedByFile(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let file: string | null = null;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const i = raw.lastIndexOf(" b/");
      file = i >= 0 ? raw.slice(i + 3) : null;
    } else if (raw.startsWith("+++ ") || raw.startsWith("--- ")) {
      continue;
    } else if (raw.startsWith("+")) {
      out.push({ file, line: raw.slice(1), kind: "added" });
    } else if (raw.startsWith("-")) {
      out.push({ file, line: raw.slice(1), kind: "removed" });
    }
  }
  return out;
}

export function classifyScope(input: { paths: string[]; addedLines: string }): ScopeResult {
  const reasons = new Set<string>();
  // Fail closed: a promotion push has an empty unpushed range, so no paths is not "nothing changed".
  if (input.paths.length === 0) reasons.add("no changed paths listed");

  for (const path of input.paths) {
    if (MANIFEST_BASENAME.test(baseName(path)) || infraReason(path)) reasons.add(path);
    else if (isCodeFile(path) && sensitivePath(path)) reasons.add(path);
  }

  for (const { file, line, kind } of changedByFile(input.addedLines)) {
    if (file !== null && !isCodeFile(file)) continue;
    if (kind === "removed") {
      // Split camelCase so `requireAuth` reads as `require auth`.
      const words = line.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
      if (AUTH_CHECK_WORD.test(words)) reasons.add("pattern: removed security check");
      continue;
    }
    for (const [name, re] of PATTERNS) if (re.test(line)) reasons.add(`pattern: ${name}`);
  }

  return { level: reasons.size > 0 ? "deep" : "quick", reasons: [...reasons] };
}

if (import.meta.main) {
  try {
    const [pathsFile, diffFile] = process.argv.slice(2);
    if (!pathsFile || !diffFile) throw new Error("usage: scope.ts <paths-file> <diff-file>");
    const paths = readFileSync(pathsFile, "utf8").split("\0").filter((p) => p !== "");
    const addedLines = readFileSync(diffFile, "utf8");
    const { level, reasons } = classifyScope({ paths, addedLines });
    process.stdout.write([level, ...reasons].join("\n") + "\n");
  } catch (err) {
    process.stderr.write(`scope: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
