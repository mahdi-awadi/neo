import { z } from "zod";
import type { SupportKind } from "./support-types";

export const supportEnvironment = z.enum(["dev", "prod"]);
export const supportKind = z.enum(["bug", "feature", "incident", "question"]);
export const supportTriage = z.strictObject({
  kind: supportKind,
  priority: z.enum(["high", "normal", "low"]),
  owner: z.string().trim().min(1).max(160),
  impact: z.string().trim().min(1).max(2048),
  expected: z.string().trim().max(2048),
  observed: z.string().trim().max(2048),
  steps: z.string().trim().max(4096),
  fixture: z.string().trim().max(512),
  nextAction: z.string().trim().min(1).max(2048),
  environment: supportEnvironment.optional(),
}).refine(value => !value.environment || value.kind === "incident");

// Suggestions are a small, deliberately conservative hint. The operator owns
// classification, priority and the private report; mixed signals stay pending.
const cues: Record<SupportKind, RegExp> = {
  incident: /\b(outage|unavailable for everyone|service down|all users)\b|انقطاع|الخدمة متوقفة|جميع المستخدمين/u,
  bug: /\b(crash(?:es)?|incorrect|wrong|cannot (?:save|submit)|does not work)\b|خطأ|لا يعمل|يتعطل/u,
  feature: /\b(feature request|please add|wish we could|would like to add)\b|ميزة جديدة|أضف|اقتراح ميزة/u,
  question: /\b(how (?:do|can|to)|where (?:do|can|is)|what is)\b|كيف|أين|ما هو/u,
};
export function suggestSupportKind(subject: string, text: string): SupportKind | null {
  const whole = (subject + "\n" + text.slice(0, 2048)).toLowerCase();
  const matches = (Object.keys(cues) as SupportKind[]).filter(kind => cues[kind].test(whole));
  return matches.length === 1 ? matches[0]! : null;
}
