/** Solo can reuse an independent review, never its verification verdict. A hit refers to a recorded,
 *  successful review of the same order. No prompts, command output or private digests leave this hub. */
import { createHash } from "node:crypto";
import type { NeoConfig } from "../config";
import type { Ledger } from "./ledger";
import type { ReviewInput } from "./review";
import type { Verification } from "./verdict";
import type { ProducerCtx, VerifyGit } from "./verify";
import type { HubVerifyInput } from "./verify-hub";

const LIMIT = 200;
const plainPass = (v: Verification): boolean => v.result === "pass" && v.evidence.some((e) =>
  e.kind === "review" && e.name === "review" && e.source === "engine" && e.ok && e.reusedFrom === undefined);

/** Only the last successful attempt of an order can be reused. Consume it at the start so even an early
 *  refusal, a failed check or a failed ledger write discards it. Scope and lifetime are one verifier hub. */
export function createReviewReuse(ledger: Pick<Ledger, "acceptedPolicy" | "verificationById">) {
  const recent = new Map<string, { key: string; id: number }>();
  return (i: HubVerifyInput, git: VerifyGit, live: () => NeoConfig) => {
    const previous = recent.get(i.orderId);
    recent.delete(i.orderId);
    let key: string | undefined;
    let source: number | undefined;

    async function lookup(ctx: ProducerCtx, input: ReviewInput): Promise<number | undefined> {
      const { frozen, signal, trigger, ...binding } = i;
      if (i.workspaceSource || (trigger !== "settle" && trigger !== "stop") || i.workKind !== "feature" || i.claim?.status !== "ready" ||
          i.leg || i.contract || i.revision || i.cell || signal?.aborted || !ctx.reviewFacts ||
          frozen.kind !== "frozen" || frozen.drift || frozen.invalid !== undefined || ctx.cfg.review.loadProjectRules ||
          ctx.findings.length || input.approvedCaptures || input.captures?.length ||
          (ctx.cfg.securitySignals.enabled && (!input.signals?.available || input.signals.incomplete)) ||
          !ctx.evidence.some((e) => e.kind === "check") ||
          (frozen.policy.heldOut && !ctx.evidence.some((e) => e.kind === "heldout" && e.private)) ||
          ctx.evidence.some((e) => !e.ok || e.source !== "engine" || !["setup", "check", "acceptance", "heldout", "trailers"].includes(e.kind))) {
        return undefined;
      }
      try {
        // Check the unpinned source for uncommitted inputs, including lockfiles. Commands can also
        // edit the independent reviewer's detached checkout, even when tests exit successfully.
        if (!i.endHead && (await git.dirtyOwn(i.folder))?.length !== 0) return undefined;
        if (await git.head(input.worktree) !== ctx.head || (await git.dirtyOwn(input.worktree))?.length !== 0) return undefined;
        const cfg = live();
        if (signal?.aborted || cfg.solo?.enabled !== true || cfg.verify?.review.reuseInSolo !== true ||
            ledger.acceptedPolicy(i.policyFolder ?? i.repoFolder)?.hash !== frozen.hash) return undefined;
        // Exclude volatile scratch paths and durations. Bind both streams, including private test results,
        // via reviewFacts and the complete diff, even when the prompt clips it.
        const evidence = ctx.evidence.map(({ durationMs, ...e }) => e);
        key = createHash("sha256").update(JSON.stringify([
          binding, ctx.head, ctx.baseSha, frozen.hash, ctx.reviewFacts, evidence, input.signals,
          ctx.cfg, cfg.verify.review, cfg.providers, cfg.workers?.review, cfg.models, cfg.governor, cfg.workerContext, cfg.workerEnv,
        ])).update(ctx.diff).digest("hex");
        if (previous?.key !== key) return undefined;
        const original = ledger.verificationById(previous.id);
        if (original && original.orderId === i.orderId && original.project === i.project && original.folder === (i.policyFolder ?? i.folder)
            && original.headSha === ctx.head && original.baseSha === ctx.baseSha && original.policyHash === frozen.hash && plainPass(original)) {
          source = previous.id;
          return source;
        }
      } catch { key = undefined; } // Missing facts never authorize a cache hit.
      return undefined;
    }

    function recorded(v: Verification, id: number): void {
      recent.delete(i.orderId);
      if (!key || v.result !== "pass" || i.signal?.aborted || (source === undefined && !plainPass(v))) return;
      if (recent.size >= LIMIT) recent.delete(recent.keys().next().value!);
      recent.set(i.orderId, { key, id: source ?? id });
    }
    return { lookup, recorded };
  };
}
