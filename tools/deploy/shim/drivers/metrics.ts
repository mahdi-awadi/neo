/**
 * Prometheus text-format counters (spec §5.7 `health`). Only what the health sample needs: the sum of the series of
 * one metric name whose labels match the configured regular expressions. Anything unreadable is skipped, and no
 * matching series gives `undefined`, never 0: a missing reading is not "no errors".
 */
export interface SeriesSel { name: string; labels?: Record<string, string> }

const NAME_CHARS = /[A-Za-z0-9_:]/;

/** Parses `{a="b",c="d"}` starting at `i` (the `{`). Returns the labels and the index after the `}`, or undefined. */
function parseLabels(line: string, start: number): { labels: Record<string, string>; end: number } | undefined {
  const labels: Record<string, string> = {};
  let i = start + 1;
  while (i < line.length) {
    while (line[i] === " " || line[i] === ",") i++;
    if (line[i] === "}") return { labels, end: i + 1 };
    let k = i;
    while (k < line.length && NAME_CHARS.test(line[k] as string)) k++;
    const key = line.slice(i, k);
    if (!key || line[k] !== "=" || line[k + 1] !== '"') return undefined;
    let v = "";
    let j = k + 2;
    for (; j < line.length && line[j] !== '"'; j++) {
      if (line[j] === "\\") {
        j++;
        v += line[j] === "n" ? "\n" : (line[j] ?? "");
      } else v += line[j];
    }
    if (line[j] !== '"') return undefined;
    labels[key] = v;
    i = j + 1;
  }
  return undefined;
}

export function parsePromCounters(text: string, sel: SeriesSel): number | undefined {
  const res = Object.entries(sel.labels ?? {}).map(([k, re]) => [k, new RegExp(`^(?:${re})$`)] as const);
  let sum: number | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.startsWith(sel.name)) continue;
    let rest = line.slice(sel.name.length);
    let labels: Record<string, string> = {};
    if (rest.startsWith("{")) {
      const parsed = parseLabels(rest, 0);
      if (!parsed) continue;
      labels = parsed.labels;
      rest = rest.slice(parsed.end);
    } else if (!rest.startsWith(" ") && !rest.startsWith("\t")) continue; // a longer metric name with the same prefix
    if (!res.every(([k, re]) => k in labels && re.test(labels[k] as string))) continue;
    const value = Number(rest.trim().split(/\s+/)[0]);
    if (!Number.isFinite(value)) continue;
    sum = (sum ?? 0) + value;
  }
  return sum;
}
