// No store SDK or remote endpoint. These are simulated channel choices for the shop rehearsal.
import { DEFAULT_DEPLOY_CFG } from "../../src/engine/deploy-cfg";
import { canonicalJson } from "../../src/engine/deploy-manifest";
import { checkPromotion } from "../../tools/rehearsal/promotion";
import { runShopDeploy } from "./shop-deploy";
import { fixture, hash } from "./shop-promotion";

type Channel = "staging" | "play-internal" | "testflight";
interface Artifact {
  project: string; channel: Channel; revision: string; digest: string; signed: boolean;
}
const routes = new Map<string, Channel>([["shop", "staging"], ["shop-android", "play-internal"], ["shop-ios", "testflight"]]);

function candidate(project: string, digest: string, revision: string, at: number, fields: string[]) {
  const build: Artifact = { project, channel: routes.get(project)!, digest, revision, signed: true };
  return {
    build, verified: { revision, digest, fields },
    approval: { subject: hash(canonicalJson(build)), expiresAt: at + DEFAULT_DEPLOY_CFG.startWithinMs },
  };
}

function refuse(input: ReturnType<typeof candidate>, now: number, staged: boolean) {
  const { build, verified, approval } = input;
  if (!build.signed) return "unsigned";
  if (!["price", "amount"].every(field => verified.fields.includes(field))) return "incompatible";
  if (now >= approval.expiresAt) return "expired";
  if (build.channel !== routes.get(build.project)) return "wrong_channel";
  if (verified.revision !== build.revision) return "revision";
  if (verified.digest !== build.digest) return "digest";
  if (approval.subject !== hash(canonicalJson(build))) return "scope";
  if (!staged) return "staging";
}

export function channelDrill() {
  const dev = fixture("dev");
  if (checkPromotion(dev.request, dev.deps, dev.tap) !== "ready") throw new Error("dev held");
  const prior = { ...runShopDeploy(dev.request, dev.deps.now), manifest: dev.request.manifest };
  const stage = fixture("staging", undefined, prior.sample.at);
  if (checkPromotion(stage.request, stage.deps, stage.tap, prior) !== "ready") throw new Error("staging held");
  const staged = runShopDeploy(stage.request, stage.deps.now);
  const at = staged.sample.at;
  const fields = Object.keys(staged.fields);
  const server = candidate("shop", staged.image, stage.request.manifest.sha, at, fields);
  const phone = (project: string) => candidate(project, hash(project + "-app"), hash(project + "-revision").slice(0, 40), at, fields);
  const android = phone("shop-android"), ios = phone("shop-ios");
  const { build, verified, approval } = android;
  const refused = [
    refuse({ ...android, build: { ...build, signed: false } }, at, true),
    refuse({ ...android, verified: { ...verified, fields: ["amount"] } }, at, true),
    refuse(android, approval.expiresAt, true),
    refuse({ ...android, build: { ...build, channel: "testflight" } }, at, true),
    refuse({ ...android, verified: { ...verified, revision: "wrong" } }, at, true),
    refuse({ ...android, verified: { ...verified, digest: "wrong" } }, at, true),
    refuse({ ...android, approval: ios.approval }, at, true),
    refuse(android, at, false),
  ];
  const releases = [server, android, ios].map(input => {
    const blocked = refuse(input, at, staged.state === "live");
    if (blocked) throw new Error(blocked);
    return { ...input.build, approval: input.approval, verified: input.verified, status: "simulated" };
  });
  // Rehearse the unhealthy cohort separately. The real health judge decides when to roll back the server.
  const rollback = runShopDeploy(stage.request, stage.deps.now, "health");
  const halted = rollback.state !== "live";
  const featureEnabled = !halted;
  const response = featureEnabled ? rollback.fields : { price: rollback.fields.price };
  const read = (item: { price: number; amount?: number }) => item.amount ?? item.price;
  // Keep the installed version in place. A replacement must pass the same
  // channel checks, even when the previous authorization has time remaining.
  const forwardFixes = halted ? [android, ios].map(original => {
    const { project, revision: installed } = original.build;
    const revision = hash(installed + "-fix").slice(0, 40);
    const now = rollback.sample.at;
    const fix = candidate(project, hash(project + revision), revision, now, fields);
    const refused = {
      priorApproval: refuse({ ...fix, approval: original.approval }, now, true),
      priorTests: refuse({ ...fix, verified: original.verified }, now, true),
      unsigned: refuse({ ...fix, build: { ...fix.build, signed: false } }, now, true),
      unstaged: refuse(fix, now, false),
    };
    const oldApiRead = read(response), newApiRead = read(staged.fields);
    const compatible = oldApiRead === response.price && newApiRead === response.price;
    const blocked = refuse(fix, now, staged.state === "live" && rollback.state === "rolled_back" && compatible);
    if (blocked) throw new Error(blocked);
    return { ...fix.build, installed, approval: fix.approval, verified: fix.verified,
      oldApiRead, newApiRead, refused, status: "simulated-only" };
  }) : [];
  const breach = {
    halted, featureEnabled: "amount" in response, server: rollback.state, mobile: halted ? "forward-fix" : "hold",
    image: rollback.image, unhealthySamples: rollback.unhealthySamples, threshold: DEFAULT_DEPLOY_CFG.verify.severeConsecutive,
    legacyRead: response.price, forwardFixes,
  };
  return {
    releases, refused, breach, costs: { cloud: "unknown", play: "unknown", testflight: "unknown" },
    liveActions: releases.filter(r => r.status !== "simulated").length,
  };
}
