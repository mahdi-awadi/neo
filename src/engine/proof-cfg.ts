/**
 * Plan v2 track Q ("proven correct, with evidence"): the config of Q.1 (evidence in every result). One reader; a bad
 * field keeps its default and is reported once through `warn` (as `readPrCfg`). Every switch is off by default:
 * today's behaviour, byte for byte.
 */

export interface ResultEvidenceCfg {
  /** Q.1: a code order's result line links one engine-written evidence file, sent with `send_file`. */
  enabled: boolean;
  /** Display cap: characters of one evidence file; a cut says so. */
  maxChars: number;
  /** Display cap: the last lines of a check's kept output shown in the file (its test counts). */
  excerptLines: number;
  /** The locales a UI order must have a capture of; one with none is named in the evidence. */
  uiLocales: string[];
}

export interface ProofCfg {
  resultEvidence: ResultEvidenceCfg;
}

export const DEFAULT_PROOF_CFG: ProofCfg = {
  resultEvidence: { enabled: false, maxChars: 20_000, excerptLines: 5, uiLocales: ["ar", "en"] },
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The track Q sections of `config.json`: `resultEvidence` (Q.1). */
export function readProofCfg(raw: unknown, warn: (m: string) => void = () => {}): ProofCfg {
  const root = obj(raw);
  const field = <T>(section: string, src: Record<string, unknown>, key: string, ok: (v: unknown) => v is T, dflt: T, why: string): T => {
    const v = src[key];
    if (v === undefined) return dflt;
    if (ok(v)) return v;
    warn(`${section}.${key}: ${why}; keeping the default`);
    return dflt;
  };
  const bool = (v: unknown): v is boolean => typeof v === "boolean";
  const int = (min: number) => (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;
  const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");
  const e = obj(root.resultEvidence);
  const de = DEFAULT_PROOF_CFG.resultEvidence;
  return {
    resultEvidence: {
      enabled: field("resultEvidence", e, "enabled", bool, de.enabled, "must be true or false"),
      maxChars: field("resultEvidence", e, "maxChars", int(100), de.maxChars, "must be a whole number of at least 100"),
      excerptLines: field("resultEvidence", e, "excerptLines", int(0), de.excerptLines, "must be a whole number of at least 0"),
      uiLocales: field("resultEvidence", e, "uiLocales", strs, de.uiLocales, "must be a list of locale names"),
    },
  };
}
