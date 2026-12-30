// The build label under the console logo (ADR-0056): the running build, as the boot recorded it.
// Pure, so it is unit-tested; app.ts puts it in the header. The shape mirrors `RunningBuild`.

export interface BuildInfo {
  version?: string;
  sha: string;
  branch: string;
  /** Whether this build is the latest integration branch (ADR-0056 amendment). Absent = unverified. */
  latest?: "current" | "behind" | "unknown";
  behind?: number;
  integration?: string;
  checkedAt?: number;
}

type Tx = (key: string, vars?: Record<string, string | number>) => string;

export interface BuildStatus {
  kind: "current" | "behind";
  text: string;
}

/** `text` is the visible line (`v0.1.0 · d85b638`, or the commit alone), `title` the hover text, and
 *  `status` the "latest" mark beside it. Only a verified state gets a status: unknown shows none, so
 *  "latest" is never claimed unchecked. `time` formats `checkedAt` (the console's own formatter). */
export function buildLabel(tx: Tx, b: BuildInfo, time?: (at: number) => string): { text: string; title: string; status?: BuildStatus } {
  const vars = { version: b.version ?? "", sha: b.sha, branch: b.branch };
  // The hover text is plain text, so no <bdi>: each value is wrapped in an LTR isolate (LRI … PDI)
  // and never reorders inside an Arabic sentence. The visible line is LTR as a whole (dir="ltr").
  const iso = (v: string): string => `\u2066${v}\u2069`;
  const isoVars = { version: iso(vars.version), sha: iso(vars.sha), branch: iso(vars.branch) };
  let title = tx(b.version ? "brand.versionTitle" : "brand.versionTitleNoVersion", isoVars);
  let status: BuildStatus | undefined;
  const integration = iso(b.integration ?? b.branch);
  if (b.latest === "current") {
    status = { kind: "current", text: tx("brand.latest") };
    title += ". " + (b.checkedAt !== undefined && time
      ? tx("brand.latestTitle", { integration, time: iso(time(b.checkedAt)) })
      : tx("brand.latestTitleNoTime", { integration }));
  } else if (b.latest === "behind" && b.behind !== undefined && b.behind > 0) {
    status = { kind: "behind", text: tx("brand.behind", { n: iso("+" + b.behind) }) };
    title += ". " + tx("brand.behindTitle", { n: iso(String(b.behind)), integration });
  } else if (b.latest === "unknown") {
    title += ". " + tx("brand.notChecked");
  }
  return { text: b.version ? tx("brand.version", vars) : b.sha, title, ...(status ? { status } : {}) };
}
