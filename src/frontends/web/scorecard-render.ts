// The console project view's scorecard section (ADR-0115 spec §6 1.6). A pure render over the page's helpers (`Fmt`,
// as usage-render.ts), so it is unit-tested in both languages. Every word comes from the `pj.score.*` keys (the verdict
// names from `todoDetail.verdictName.*`); every number is an isolated left-to-right run (`f.ltr`) and every profile
// name an isolate (`f.iso`), so Arabic text never reorders them (operator rule).
import type { Scorecard } from "../../engine/verify-scorecard";
import type { Fmt } from "./history";

/** A verdict's name from the catalogue; an unknown verdict shows as it is. */
function verdictName(v: string, f: Fmt): string {
  const key = `todoDetail.verdictName.${v}`;
  const text = f.tx(key);
  return text === key ? f.iso(v) : f.esc(text);
}

export function scorecardHtml(s: Scorecard, f: Fmt): string {
  const row = (html: string): string => `<div class="tart">${html}</div>`;
  const verdicts = Object.entries(s.verdicts).map(([v, n]) => `${verdictName(v, f)} ${f.ltr(n)}`);
  const mismatch = f.ltr(`${s.mismatch}/${s.orders}`);
  const rows = [
    row(f.tx("pj.score.orders", { n: f.ltr(s.orders) })),
    row(verdicts.length ? f.tx("pj.score.verdicts", { list: verdicts.join(" · ") }) : f.esc(f.tx("pj.score.noVerdicts"))),
    row(
      s.mismatchRate === null
        ? f.tx("pj.score.mismatch", { part: mismatch })
        : f.tx("pj.score.mismatchRate", { part: mismatch, pct: f.ltr(`${Math.round(s.mismatchRate * 100)}%`) }),
    ),
    row(f.tx("pj.score.unreported", { n: f.ltr(s.unreported) })),
    row(f.tx("pj.score.contracts", { part: f.ltr(`${s.contracts.agreed}/${s.contracts.eligible}`) })),
    row(f.tx("pj.score.tester", { pass: f.ltr(s.tester.pass), fail: f.ltr(s.tester.fail), unknown: f.ltr(s.tester.unknown) })),
    ...Object.entries(s.fixRate).map(([profile, c]) => row(f.tx("pj.score.fix", { profile: f.iso(profile), part: f.ltr(`${c.fixed}/${c.total}`) }))),
  ];
  return `<div class="tsect"><h4>${f.tx("pj.sect.scorecard", { days: f.ltr(s.days) })}</h4>${rows.join("")}</div>`;
}
