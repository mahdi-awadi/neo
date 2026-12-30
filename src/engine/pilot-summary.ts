// The web process reads this aggregate file only. It never opens a journal or invoice.
import { z } from "zod";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

const count = z.number().int().min(0).max(100);
const median = z.number().nonnegative().nullable();
const breakdown = z.strictObject({
  pairs: count, jointPasses: count, timedJointPasses: count.optional(),
  direct: z.strictObject({ verified: count, activeMedian: median, elapsedMedian: median }),
  neo: z.strictObject({ verified: count, activeMedian: median, elapsedMedian: median }),
  activeReduction: z.number().nullable(),
}).refine(m => m.jointPasses <= Math.min(m.direct.verified,m.neo.verified) && Math.max(m.direct.verified,m.neo.verified) <= m.pairs)
  .refine(m => m.timedJointPasses === undefined || (
    m.timedJointPasses <= m.jointPasses &&
    (m.direct.activeMedian !== null) === (m.timedJointPasses > 0) &&
    (m.neo.activeMedian !== null) === (m.timedJointPasses > 0) &&
    (m.timedJointPasses > 0 || m.activeReduction === null)
  ));
export const pilotSnapshot = z.strictObject({
  v: z.literal(1), at: z.number().int().positive(), pairs: count,
  decision: z.enum(["hold","pending","proceed","review"]), release: z.enum(["pending","review","revert","expand"]),
  releaseUntil: z.number().int().positive().optional(),
  operatingIncluded: z.literal(true).optional(),
  savings: z.number().positive().nullable(),
  byProvider: z.strictObject({ subscription: breakdown, codex: breakdown }).nullable(),
}).refine(s => s.release === "review" || s.release === "expand"
  ? s.decision === "proceed" && s.releaseUntil !== undefined && s.releaseUntil > s.at && s.releaseUntil <= s.at + 300_001
  : s.releaseUntil === undefined)
  .refine(s => s.savings === null || (s.operatingIncluded && s.decision === "proceed" && s.release !== "revert"))
  .refine(s => s.byProvider ? s.byProvider.subscription.pairs + s.byProvider.codex.pairs === s.pairs : s.pairs === 0);
export type PilotSnapshot = z.infer<typeof pilotSnapshot>;

export function readPilotSnapshot(path: string | undefined, now: number): PilotSnapshot | null {
  if (!path || !isAbsolute(path)) return null;
  try {
    if (realpathSync(path) !== path) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (st.uid !== process.getuid?.() || !st.isFile() || st.nlink !== 1 || (st.mode & 0o077) || st.size > 8192) return null;
      const snap = pilotSnapshot.parse(JSON.parse(readFileSync(fd,"utf8")));
      if (now < snap.at || now >= snap.at + 300_000 || (snap.releaseUntil !== undefined && now >= snap.releaseUntil)) return null;
      return snap;
    } finally { closeSync(fd); }
  } catch { return null; }
}
