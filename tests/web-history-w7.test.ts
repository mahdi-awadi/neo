// W7 T19 (spec §6.5, §11.3, P.7 console half): the console History tab shows the new kinds as filter chips,
// provenance badges (origin, ADR status, stale, linked, on no branch), the stale-reference lines under the
// snippet and the forget note for memory entries. AR + EN from the catalogues; shas, paths, line numbers,
// dates and ADR numbers are LTR isolates in the Arabic layout (the RTL check).
import { test, expect } from "bun:test";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { QUERY_KINDS, forgetEntryHtml, hitCard, numericDate, provenanceHtml, type Fmt, type HitView } from "../src/frontends/web/history";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return {
    esc, ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`, iso: (s) => `<bdi>${esc(s)}</bdi>`,
    t: (k, v) => i.t(k, v ?? {}), tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }),
    date: numericDate,
  };
}
const AT = Date.UTC(2026, 10, 6);
const base: HitView = { ref: "adr:gold/ADR-0088", kind: "adr", project: "gold", at: AT, title: "Use plan cards", snippet: "", commits: [], archived: false, via: ["words"] };
const ltr = (v: string): string => `<bdi dir="ltr" class="ref">${v}</bdi>`;

test("the new kinds are filter chips in both catalogues", () => {
  for (const k of ["incident", "cause", "commit", "adr", "term", "memory"]) {
    expect(QUERY_KINDS as readonly string[]).toContain(k);
    expect((en.history.kind as Record<string, string>)[k]).toBeTruthy();
    expect((ar.history.kind as Record<string, string>)[k]).toBeTruthy();
  }
});

test("an ADR hit: origin and status badges, superseded-by and says-it-supersedes lines, read-at and changed-in", () => {
  const h: HitView = { ...base, provenance: { origin: "repo", file: "docs/adr/0088.md", readAt: "0396c63", changedIn: "5542848", indexedAt: AT, adr: { number: "0088", status: "superseded", supersededBy: ["0089"], mentionedBy: ["0090"] }, stale: [] } };
  const html = hitCard(h, fmt("en"));
  expect(html).toContain("Repository");
  expect(html).toContain("superseded");
  expect(html).toContain(`Superseded by ${ltr("ADR-0089")}`);
  expect(html).toContain(`${ltr("ADR-0090")} says it supersedes this`);
  expect(html).toContain(`Read at ${ltr("0396c63")}`);
  expect(html).toContain(`changed in ${ltr("5542848")}`);
  expect(html).toContain(`Indexed ${ltr("2026-11-06")}`);
});

test("an accepted ADR has no warning lines; a ledger hit shows only the indexed date and no origin badge noise", () => {
  const ok = provenanceHtml({ ...base, provenance: { origin: "repo", indexedAt: AT, adr: { status: "accepted", supersededBy: [], mentionedBy: [] }, stale: [] } }, fmt("en"));
  expect(ok).toContain("accepted");
  expect(ok).not.toContain("hwarn");
  expect(provenanceHtml({ ...base, kind: "todo", provenance: { origin: "ledger", indexedAt: AT, stale: [] } }, fmt("en"))).not.toContain("Repository");
  expect(provenanceHtml(base, fmt("en"))).toBe(""); // an old reply without provenance renders nothing
});

test("stale references: a line each for changed, moved (line window and rename) and gone, with a stale badge", () => {
  const h: HitView = {
    ...base, kind: "plan", ref: "plan:1",
    provenance: {
      origin: "ledger", indexedAt: AT,
      stale: [
        { path: "src/engine/plans.ts", from: 815, to: 822, state: "moved", nowFrom: 840, nowTo: 847, head: "abc1234" },
        { path: "src/old.ts", state: "gone", head: "abc1234" },
        { path: "src/x.ts", from: 3, to: 3, state: "changed", head: "abc1234" },
        { path: "src/a.ts", from: 1, to: 2, state: "moved", nowPath: "src/b.ts", nowFrom: 5, nowTo: 6, head: "abc1234" },
      ],
    },
  };
  const html = hitCard(h, fmt("en"));
  expect(html).toContain(">stale<");
  expect(html).toContain(`${ltr("src/engine/plans.ts:815-822")} moved to ${ltr("840-847")} since this was written`);
  expect(html).toContain(`${ltr("src/old.ts")} was deleted`);
  expect(html).toContain(`${ltr("src/x.ts:3")} changed since this was written`);
  expect(html).toContain(`${ltr("src/a.ts:1-2")} moved to ${ltr("src/b.ts:5-6")} since this was written`);
});

test("a commit: linked badge with its way, a disagreement warning, and the on-no-branch badge and line", () => {
  const h: HitView = { ...base, kind: "commit", ref: "commit:gold/abc", provenance: { origin: "repo", indexedAt: AT, link: { via: "both", agree: false, todo: 1192 }, unreachable: true, stale: [] } };
  const html = hitCard(h, fmt("en"));
  expect(html).toContain(">linked<");
  expect(html).toContain("on no branch");
  expect(html).toContain("trailer and run");
  expect(html).toContain("different");
  const agree = provenanceHtml({ ...h, provenance: { origin: "repo", indexedAt: AT, link: { via: "trailer", agree: true }, stale: [] } }, fmt("en"));
  expect(agree).toContain("trailer");
  expect(agree).not.toContain("different");
  expect(agree).not.toContain("on no branch");
});

test("a memory note shows its type; forgetting one explains it stays in auto-memory", () => {
  const h: HitView = { ...base, kind: "memory", ref: "memory:gold/feedback.md", provenance: { origin: "memory", file: "feedback.md", noteType: "feedback", indexedAt: AT, stale: [] } };
  const html = hitCard(h, fmt("en"));
  expect(html).toContain("Auto-memory");
  expect(html).toContain("feedback");
  expect(html).toContain('data-act="history-forget"');
  const dlg = forgetEntryHtml("memory:gold/feedback.md", "Feedback", fmt("en"));
  expect(dlg).toContain("This removes it from the history only. The note stays in auto-memory; use Remove in the project's Memory panel to delete it.");
  expect(forgetEntryHtml("todo:9", "x", fmt("en"))).not.toContain("auto-memory");
});

test("values from the engine are escaped", () => {
  const h: HitView = { ...base, provenance: { origin: "repo", indexedAt: AT, noteType: "<b>", adr: { number: "<i>", status: "accepted", supersededBy: ["<x>"], mentionedBy: [] }, stale: [{ path: "<y>.ts", state: "gone", head: "h" }] } };
  expect(hitCard(h, fmt("en"))).not.toMatch(/<(b|i|x|y)>/);
});

test("RTL: in Arabic every sha, path, line range, date and ADR number is an LTR isolate; the labels are Arabic", () => {
  const f = fmt("ar");
  const h: HitView = {
    ...base,
    provenance: {
      origin: "repo", readAt: "0396c63", changedIn: "5542848", indexedAt: AT,
      adr: { number: "0088", status: "superseded", supersededBy: ["0089"], mentionedBy: ["0090"] },
      stale: [{ path: "src/engine/plans.ts", from: 815, to: 822, state: "moved", nowFrom: 840, nowTo: 847, head: "abc" }, { path: "src/old.ts", state: "gone", head: "abc" }],
    },
  };
  const html = hitCard(h, f);
  for (const v of ["0396c63", "5542848", "2026-11-06", "ADR-0089", "ADR-0090", "src/engine/plans.ts:815-822", "840-847", "src/old.ts"]) expect(html).toContain(ltr(v));
  // No digit or path sits bare in the Arabic text: strip the isolates and the markup, then look for Latin or digits.
  const prov = provenanceHtml(h, f).replace(/<bdi dir="ltr" class="ref">[^<]*<\/bdi>/g, "").replace(/<[^>]+>/g, " ");
  expect(prov).not.toMatch(/[0-9A-Za-z]/);
  expect(prov).toMatch(/[؀-ۿ]/);
  expect(forgetEntryHtml("memory:gold/f.md", undefined, f)).toMatch(/[؀-ۿ]/);
});

test("both catalogues have the same history.prov keys", () => {
  const keys = (o: unknown, p = ""): string[] => Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => (typeof v === "object" && v ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
  expect(keys(ar.history.prov).sort()).toEqual(keys(en.history.prov).sort());
  expect(keys(en.history.prov).length).toBeGreaterThan(20);
  expect(typeof ar.history.forgetMemoryNote).toBe("string");
});
