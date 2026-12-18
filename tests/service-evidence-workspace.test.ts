import { expect, test } from "bun:test";
import { openConnectionStore } from "../src/engine/connection-store";
import { servicePlan } from "../src/engine/service-adapters";
import { captureService } from "../src/engine/service-evidence";
import type { WorkspaceView } from "../src/engine/workspace";
import { revision, workspaceFixture } from "./workspace-fixture";

test("operator workspace isolates an imported Play rollout by project, environment and active connection", async () => {
  const f = workspaceFixture();
  const directory = f.folder("operator-connections");
  const store = openConnectionStore(directory);
  try {
    f.deps.serviceDirectory = directory;
    const project = "shop-android";
    const selection = { project, environment: "production", name: "rollout", account: "shop", credentialRef: "SHOP_RELEASE",
      scope: "release.read", revision: revision(project), target: { service: "play", package: "example.shop", edit: "40", track: "production", versionCode: "41" } };
    const plan = servicePlan(selection);
    expect(store.configure(plan.connection).ok).toBe(true);
    const receipt = { ...plan.identity, account: selection.account, url: plan.url, revision: selection.revision, observedAt: f.now - 2000 };
    const response = { track: "production", releases: [{ versionCodes: ["41"], status: "halted", userFraction: 0.125, releaseNotes: [{ text: "private export" }] }] };
    await captureService({ root: f.deps.neoFolder!, directory, selection, revision: 1 }, { receipt, response });
    const request = async (env: string) => {
      const result = await f.request("/api/workspace?environment=" + env);
      expect(result.status).toBe(200);
      const text = await result.text();
      expect(text).not.toMatch(/private export|example\.shop|SHOP_RELEASE|androidpublisher/);
      return (JSON.parse(text) as WorkspaceView).projects;
    };
    expect((await request("dev")).flatMap(p => p.services)).toEqual([]);
    const production = await request("prod");
    expect(production.flatMap(p => p.services)).toHaveLength(1);
    expect(production.find(p => p.name === project)?.services[0]).toMatchObject({
      service: "play", environment: "production", source: "import", binding: "mapped", revision: revision(project), state: "halted", versionCode: "41", rolloutFraction: .125,
    });
    expect(store.revoke(plan.identity).ok).toBe(true);
    expect((await request("prod")).flatMap(p => p.services)).toEqual([]);
  } finally { store.close(); f.stop(); }
});
