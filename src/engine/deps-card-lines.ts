// The dependency card's project lines (WCCA W3 spec §6.3), in a leaf of their own: the console's browser bundle
// renders the card per locale and must not pull `deps.ts` (it reads `node:crypto`). `deps.ts` re-exports it.
import { engineText, type Catalogue } from "./engine-decisions";

/** The card's project lines (`deps.card.line`, `deps.card.more`) in the language of `cat`, rebuilt from the card's
 *  stored facts. The EN catalogue serves Telegram and the decision row; the console passes the operator's own. */
export function depCardLines(cat: Catalogue, facts: Record<string, string | number>): string {
  const n = Number(facts.lineCount ?? 0);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(engineText(cat, "deps.card.line", {
      project: facts[`line${i}Project`] ?? "", count: facts[`line${i}Count`] ?? 0, major: facts[`line${i}Major`] ?? 0, failing: facts[`line${i}Failing`] ?? 0,
    }));
  }
  if (facts.moreN !== undefined) out.push(engineText(cat, "deps.card.more", { n: facts.moreN }));
  return out.join("\n");
}
