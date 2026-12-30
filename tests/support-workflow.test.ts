import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { WizardDraft } from "../src/engine/workspace-wizard-types";
import { portfolioScope, savePortfolio } from "../src/engine/workspace-portfolio";
import { seed } from "./fixtures/delivery/fixture";
import { openSupportAccess } from "../src/engine/support-access";
import { report, supportFixture } from "./fixtures/support/workflow";

test("gateway replay, confirmed case acceptance, and exact per-source approval produce no external work", async () => {
  const f = supportFixture();
  try {
    expect((await f.post("/inbox", { from: "foo" })).status).toBe(401);
    const received = await f.ingest();
    expect(received.status).toBe(200);
    const { id, caseId } = await received.json();
    expect(await (await f.ingest()).json()).toMatchObject({ status: "replay", id, caseId });
    expect(f.inbox.get(id)).toBeUndefined();
    const path = "/api/support/cases/" + caseId;
    const action = (value: unknown) => f.post(path, value);
    expect((await action({ action: "assign", revision: 1, project: f.project, customerId: randomUUID(), role: "operator" })).status).toBe(400);
    expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: randomUUID() },
      { "x-neo-csrf": "wrong" })).status).toBe(403);
    expect((await action({ action: "assign", revision: 1, project: f.project, customerId: randomUUID() })).status).toBe(200);
    expect((await action({ action: "triage", revision: 2, triage: report })).status).toBe(200);
    expect((await action({ action: "triage", revision: 2, triage: report })).status).toBe(409);
    expect((await action({ action: "accept", revision: 3 })).status).toBe(409);
    expect((await action({ action: "accept", revision: 3, answer: "Open Settings and select Help." })).status).toBe(200);
    expect((await action({ action: "stage", revision: 4, requestId: id, body: "Open Settings and select Help." })).status).toBe(200);
    const detail = await (await f.get(path)).json();
    const source = detail.sources.items[0];
    const approval = { action: "approve", revision: 5, requestId: id, version: source.reply.version,
      digest: source.reply.digest, acceptanceDigest: detail.case.acceptance.digest };
    expect((await action({ ...approval, digest: "a".repeat(64) })).status).toBe(409);
    expect((await action(approval)).status).toBe(200);
    expect((await action(approval)).status).toBe(409);
    expect((await (await f.get(path)).json()).sources.items[0].reply.approval).toBeDefined();
    expect((await action({ action: "stage", revision: 6, requestId: id, body: "Edited reply" })).status).toBe(200);
    expect((await (await f.get(path)).json()).sources.items[0].reply.approval).toBeUndefined();
    expect((await action({ action: "reopen", revision: 7 })).status).toBe(200);
    expect((await (await f.get(path)).json()).case.acceptance).toBeNull();
    expect(f.workerStarts()).toBe(0);
    expect(JSON.stringify(f.ledger.listEvents({ limit: 500 }))).not.toContain("PRIVATE_CUSTOMER_INSTRUCTIONS");
  } finally { f.stop(); }
});

test("persistent assigned support grants distinguish viewers from triagers and revoke after restart", async () => {
  const f = supportFixture();
  try {
    const { id, caseId } = await (await f.ingest()).json();
    const path = "/api/support/cases/" + caseId;
    const staffPath = "/support/staff/" + caseId;
    await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: randomUUID() });
    const issue = async (role: string) => (await f.post(path, { action: "grant", revision: 2, subject: randomUUID(),
      role, ttlMinutes: 5 })).json();
    const viewer = await issue("viewer");
    const triager = await issue("triager");
    const request = (bearer: string, path = staffPath, body?: unknown, cookie?: string) =>
      f.app.fetch(new Request("https://console.invalid" + path, { method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) }));
    expect((await request(viewer.token, staffPath, undefined, "neo_session=" + f.token)).status).toBe(401);
    expect((await request(viewer.token, "/support/staff/" + randomUUID())).status).toBe(401);
    const visible = await (await request(viewer.token)).text();
    expect(visible).toContain(id);
    expect(visible).not.toContain("private-contact");
    expect(visible).not.toContain("PRIVATE_CUSTOMER_INSTRUCTIONS");
    expect((await request(viewer.token, staffPath, { action: "propose-triage", revision: 2, triage: report })).status).toBe(403);
    expect((await request(triager.token, staffPath, { action: "assign", revision: 2, project: f.project })).status).toBe(400);
    expect((await request(triager.token, staffPath, { action: "propose-triage", revision: 2, triage: report })).status).toBe(200);
    const detail = await (await f.get(path)).json();
    expect(detail.case.triage).toBeNull();
    expect(detail.case.triageProposal.value).toMatchObject(report);
    const restartedAccess = openSupportAccess(f.folder("support-access.db"));
    try {
      expect(restartedAccess.find(triager.token, Date.now())?.subject).toBe(triager.subject);
      expect((await f.post("/api/support/grants/revoke", { id: triager.id })).status).toBe(200);
      expect(restartedAccess.find(triager.token, Date.now())).toBeUndefined();
      expect((await request(triager.token)).status).toBe(401);
      const audit = await (await f.get("/api/support/audit")).json();
      expect(audit.actions).toContainEqual({ role: "triager", id: triager.subject, action: "propose-triage", count: 1 });
      expect(audit.grants).toMatchObject({ issued: 2, revoked: 1, active: 1 });
      expect(JSON.stringify(audit)).not.toContain("private-contact");
    } finally { restartedAccess.close(); }
  } finally { f.stop(); }
});

test("staff scope loss and revocation during request body read prevent any proposal", async () => {
  const f = supportFixture();
  try {
    const { caseId } = await (await f.ingest()).json();
    const path = "/api/support/cases/" + caseId;
    await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: randomUUID() });
    const issue = async () => (await f.post(path, { action: "grant", revision: 2, subject: randomUUID(),
      role: "triager", ttlMinutes: 1 })).json();
    const { id, token, expiresAt } = await issue();
    expect(f.access.find(token, expiresAt)).toBeUndefined();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let read!: () => void;
    const began = new Promise<void>(resolve => { read = resolve; });
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; }, pull() { read(); } }, { highWaterMark: 0 });
    const pending = f.app.fetch(new Request("https://console.invalid/support/staff/" + caseId, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body,
    }));
    await began;
    expect((await f.post("/api/support/grants/revoke", { id })).status).toBe(200);
    stream.enqueue(new TextEncoder().encode(JSON.stringify({ action: "propose-triage", revision: 2, triage: report })));
    stream.close();
    expect((await pending).status).toBe(401);
    expect((await (await f.get(path)).json()).case.triageProposal).toBeNull();

    const current = await issue();
    f.ledger.recordOrder({ id: "ambiguous", folder: f.folder("alternate") + "/" + f.project,
      source: "neo", task: "Separate project with the same basename", chatId: 1, createdAt: Date.now() });
    const response = await f.app.fetch(new Request("https://console.invalid/support/staff/" + caseId, {
      headers: { authorization: "Bearer " + current.token },
    }));
    expect(response.status).toBe(401);
    expect(await (await f.get(path)).json()).toMatchObject({ outcome: { state: "scope-changed" }, sources: { items: [] } });
  } finally { f.stop(); }
});

test("configured ingress accepts trusted WhatsApp handoffs and keeps legacy voice in its original path", async () => {
  const f = supportFixture();
  try {
    const ingress = (channel: string, text = "fixture summary", messageId?: string) => f.post("/inbox", {
      channel, from: "+15555550199", fromName: "Fixture", subject: channel === "voice" ?
        "Voice call · Support issue" : "WhatsApp · Support issue", text, messageId,
    }, { authorization: "Bearer inbox-fixture" });
    const first = await ingress("whatsapp", "fixture summary", "SM-fixture-A");
    expect(first.status).toBe(200);
    const wa = await first.json();
    expect(wa.status).toBe("new");
    const retry = await (await ingress("whatsapp", "fixture summary", "SM-fixture-A")).json();
    expect(retry).toMatchObject({ status: "replay", id: wa.id, caseId: wa.caseId });
    const changed = await ingress("whatsapp", "other fixture summary", "SM-fixture-A");
    expect(changed.status).toBe(409);
    const conflict = await changed.json();
    expect(conflict).toMatchObject({ ok: false, status: "conflict" });
    expect(conflict.id).not.toBe(wa.id);
    expect(f.inbox.support.get(conflict.caseId)?.scope).toBeNull();
    const different = await (await ingress("whatsapp", "fixture summary", "SM-fixture-B")).json();
    expect(different.status).toBe("new");
    expect(different.id).not.toBe(wa.id);
    const missing = await (await ingress("whatsapp")).json();
    const missingAgain = await (await ingress("whatsapp")).json();
    expect(missing.status).toBe("new");
    expect(missingAgain.status).toBe("new");
    expect(missingAgain.id).not.toBe(missing.id);
    expect((await ingress("made-up")).status).toBe(400);
    const voice = await (await ingress("voice")).json();
    expect(f.inbox.get(voice.id)?.channel).toBe("voice");
    const { items } = await (await f.get("/api/inbox")).json();
    expect(items.map((item: { id: string }) => item.id)).toEqual([voice.id]);
  } finally { f.stop(); }
});

test("operator attachments return opaque bytes and stay bound to the exact case", async () => {
  const f = supportFixture();
  try {
    const { id, caseId } = await (await f.ingest()).json();
    const other = await (await f.ingest("other-customer")).json();
    const first = "/api/support/cases/" + caseId;
    const second = "/api/support/cases/" + other.caseId;
    for (const path of [first, second])
      expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: randomUUID() })).status).toBe(200);
    const file = Buffer.from(await Bun.file(new URL("./fixtures/support/screenshot.png", import.meta.url)).arrayBuffer());
    const attach = { action: "attach", revision: 2, requestId: id,
      media: [{ mime: "image/png", name: "support.png", base64: file.toString("base64") }] };
    expect((await f.post(first, attach)).status).toBe(400);
    expect((await f.post(second + "/media", attach)).status).toBe(404);
    expect((await f.post(first + "/media", attach)).status).toBe(200);
    const data = await (await f.get(first)).json();
    const media = data.sources.items[0].media[0];
    const denied = await f.get(second + "/media/" + media.id);
    expect(denied.status).toBe(404);
    const allowed = await f.get(first + "/media/" + media.id);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("content-type")).toBe("application/octet-stream");
    expect(allowed.headers.get("content-disposition")).toStartWith("attachment;");
    expect(allowed.headers.get("x-content-type-options")).toBe("nosniff");
    expect(allowed.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await allowed.arrayBuffer())).toEqual(file);
  } finally { f.stop(); }
});

test("wizard links preserve the operator-reviewed plan through checkbox updates and reject substantive edits", async () => {
  const f = supportFixture();
  try {
    const project = "wizard-support";
    const folder = f.folder(project);
    seed({ root: f.folder(""), project, folder, ledger: f.ledger });
    const stamp = portfolioScope(project, folder)!.stamp;
    const wizard = async (value: object) => {
      const result = await f.post("/api/workspace/wizard", { environment: "dev", ...value });
      expect(result.status).toBe(200);
      return result.json() as Promise<WizardDraft>;
    };
    const start = await wizard({ kind: "start", flow: "bug", project, stamp });
    const draft = await wizard({ kind: "save", id: start.id, revision: start.revision, step: 2,
      answers: { title: "Repair the synthetic quote", owner: "Support", observed: "One box for five units",
        expected: "Two boxes for five units", evidence: "Use the synthetic quote fixture", reproduction: "Quote five units",
        acceptance: "Five units produce two boxes." } });
    const checked = await wizard({ kind: "preview", id: start.id, revision: draft.revision });
    await wizard({ kind: "prepare", id: start.id, revision: checked.revision, hash: checked.preview!.hash });
    const artifact = checked.preview!.artifacts.find(item => item.kind === "plan")!;
    const planFile = folder + "/" + artifact.path;
    const original = readFileSync(planFile, "utf8");
    const { caseId } = await (await f.ingest()).json();
    const path = "/api/support/cases/" + caseId;
    expect((await f.post(path, { action: "assign", revision: 1, project, customerId: randomUUID() })).status).toBe(200);
    expect((await f.post(path, { action: "triage", revision: 2, triage: { ...report, kind: "bug", priority: "normal" } })).status).toBe(200);
    const link = { action: "link", revision: 3, taskId: start.id };
    writeFileSync(planFile, original + "\nAlter the reviewed requirement.\n");
    expect((await f.post(path, link)).status).toBe(409);
    writeFileSync(planFile, original.replace("- [ ]", "- [x]"));
    expect((await f.post(path, link)).status).toBe(200);
    expect(f.ledger.listTodos({ folder })).toHaveLength(0);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("grouping independently linked duplicates compares immutable task scope and preserves requests", async () => {
  let now = Math.floor(Date.now() / 1000);
  const f = supportFixture("en", { now: () => now });
  try {
    const scope = portfolioScope(f.project, f.folder(f.project))!;
    const task = { id: "local-feature", title: "Display the fixture label", epicId: "labels", workKind: "feature" as const,
      priority: "high" as const, owner: report.owner, criteria: ["The label appears in the synthetic settings page."], dependsOn: [] };
    savePortfolio(f.ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: {
      stage: "build", milestones: [{ id: "one", title: "Project" }],
      epics: [{ id: "labels", milestoneId: "one", title: "Labels" }],
      tasks: [task, { ...task, id: "different-feature", criteria: ["A different fixture label is shown."] }],
    } }, now * 1000);
    const customer = randomUUID();
    async function linked(messageId: string, customerId: string, taskId = task.id) {
      const receipt = await (await f.ingest(messageId)).json();
      const path = "/api/support/cases/" + receipt.caseId;
      expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId })).status).toBe(200);
      expect((await f.post(path, { action: "triage", revision: 2, triage: { ...report, kind: "feature" } })).status).toBe(200);
      expect((await f.post(path, { action: "link", revision: 3, taskId })).status).toBe(200);
      const detail = await (await f.get(path)).json();
      return { id: receipt.id, caseId: receipt.caseId, path, link: detail.case.link };
    }
    const first = await linked("same-defect-first", customer);
    now++;
    const second = await linked("same-defect-duplicate", customer);
    now++;
    const crossed = await linked("different-customer", randomUUID());
    const different = await linked("different-task", customer, "different-feature");
    expect(first.link.linkedAt).not.toBe(second.link.linkedAt);
    const group = (duplicateId: string) => f.post(first.path, { action: "group", revision: 4, duplicateId, duplicateRevision: 4 });
    expect((await group(crossed.caseId)).status).toBe(409);
    expect((await group(different.caseId)).status).toBe(409);
    expect((await group(second.caseId)).status).toBe(200);
    expect((await group(second.caseId)).status).toBe(409);
    const merged = await (await f.get(first.path)).json();
    expect(merged.case.link).toEqual(first.link);
    expect(merged.sources.items.map((row: { id: string }) => row.id).sort()).toEqual([first.id, second.id].sort());
    expect((await f.get(second.path)).status).toBe(404);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("an incident task requires a confirmed recovery target and freezes the exact environment", async () => {
  const f = supportFixture();
  try {
    const scope = portfolioScope(f.project, f.folder(f.project))!;
    const task = { id: "local-incident", title: "Repair the synthetic service", epicId: "service", workKind: "bug" as const,
      priority: "high" as const, owner: report.owner, criteria: ["The synthetic status returns ready."], dependsOn: [] };
    savePortfolio(f.ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: {
      stage: "build", milestones: [{ id: "one", title: "Project" }],
      epics: [{ id: "service", milestoneId: "one", title: "Service" }], tasks: [task],
    } }, Date.now());
    const { caseId } = await (await f.ingest()).json();
    const path = "/api/support/cases/" + caseId;
    const triage = { ...report, kind: "incident" };
    expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: randomUUID() })).status).toBe(200);
    expect((await f.post(path, { action: "triage", revision: 2, triage })).status).toBe(200);
    expect((await f.post(path, { action: "link", revision: 3, taskId: task.id })).status).toBe(409);
    expect((await f.post(path, { action: "triage", revision: 3, triage: { ...triage, environment: "prod" } })).status).toBe(200);
    expect((await f.post(path, { action: "link", revision: 4, taskId: task.id })).status).toBe(200);
    expect((await f.post(path, { action: "triage", revision: 5, triage: { ...triage, environment: "dev" } })).status).toBe(409);
    const detail = await (await f.get(path)).json();
    expect(detail.case.link.environment).toBe("prod");
    expect(detail.case.triage.environment).toBe("prod");
  } finally { f.stop(); }
});
