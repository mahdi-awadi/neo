import { expect, test } from "bun:test";
import { openInbox } from "../src/engine/inbox";
import { draftInboxReply } from "../src/engine/inbox-actions";
import { route } from "../src/engine/provider-router";
import type { IngressDeps } from "../src/engine/ingress";
import type { Order } from "../src/types";

const order: Order = { id:"x", source:"customer", task:"hello", folder:"", chatId:0, createdAt:1 };
function fixture() {
  const inbox = openInbox(":memory:");
  const item = inbox.record({ from:"a@example.invalid", text:"Hello", html:"hidden-html" });
  let workers = 0;
  const deps = { cfg:{ geminiEmailModel:"gemini-test", geminiApiKey:"fixture",
    providers:{ ownWork:"codex", customerWork:"gemini" } },
    run: () => { workers++; throw Error(); } } as unknown as IngressDeps;
  return { inbox, item, deps, workers: () => workers };
}
const answer = () => Response.json({ candidates:[{ finishReason:"STOP", content:{ parts:[{ text:"A reply" }] } }] });

test("only explicit Gemini email orders can use the customer route", async () => {
  const { inbox, item, deps, workers } = fixture();
  expect(route(order, deps.cfg)).toHaveProperty("refuse");
  expect(route(order, deps.cfg, "email-draft")).toEqual({ provider:"gemini" });
  let calls = 0;
  const draft = draftInboxReply(inbox, item.id, "", deps, async (url, init) => {
    calls++;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("x-goog-api-key")).toBe("fixture");
    expect(String(init.body)).toContain("Hello");
    expect(String(init.body)).not.toContain("hidden-html");
    expect(JSON.parse(String(init.body))).not.toHaveProperty("tools");
    return answer();
  });
  expect(inbox.get(item.id)?.status).toBe("with-agent");
  expect(await draftInboxReply(inbox, item.id, "", deps)).toBeUndefined();
  expect(await draft).toBe("A reply");
  expect(inbox.get(item.id)).toMatchObject({ status:"drafted", draftVersion:1 });
  expect(calls).toBe(1);
  expect(workers()).toBe(0);
});

test("Solo, wrong provider, missing key and malformed models refuse before any transport", async () => {
  for (const patch of [{solo:{enabled:true}}, {providers:{customerWork:"codex"}}, {providers:{customerWork:"subscription"}},
    {geminiApiKey:""}, {geminiEmailModel:"../foreign"}]) {
    const { inbox, item, deps, workers } = fixture();
    Object.assign(deps.cfg,patch);
    let calls = 0;
    await expect(draftInboxReply(inbox,item.id,"",deps, async () => { calls++; return answer(); })).rejects.toThrow("Gemini");
    expect(calls + workers()).toBe(0);
    expect(inbox.get(item.id)?.status).toBe("new");
  }
});

test("provider failures never leak text, retry or fall back and stale replies cannot overwrite edits", async () => {
  for (const response of [new Response("private",{status:429}), Response.json({candidates:[]}),
    Response.json({candidates:[{finishReason:"MAX_TOKENS",content:{parts:[{text:"private"}]}}]})]) {
    const { inbox, item, deps, workers } = fixture();
    let calls = 0;
    await expect(draftInboxReply(inbox,item.id,"",deps,async () => { calls++; return response; })).rejects.toThrow(/^Gemini draft failed\.$/);
    expect(calls).toBe(1);
    expect(workers()).toBe(0);
    expect(inbox.get(item.id)?.status).toBe("new");
  }
  const { inbox, item, deps } = fixture();
  expect(await draftInboxReply(inbox,item.id,"",deps,async () => {
    inbox.setDraft(item.id,"operator edit");
    return answer();
  })).toBeUndefined();
  expect(inbox.get(item.id)?.draft).toBe("operator edit");
});

test("the signed-in operator alone can request an email draft after gateway receipt", async () => {
  const { workspaceFixture } = await import("./workspace-fixture");
  const { createWebApp } = await import("../src/frontends/web");
  const f = workspaceFixture();
  const original = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = Object.assign(async () => { calls++; return answer(); }, original);
    const inbox = openInbox(":memory:");
    Object.assign(f.deps.engine.cfg, {solo:{enabled:false}, geminiEmailModel:"gemini-test", geminiApiKey:"fixture",
      providers:{ownWork:"codex",customerWork:"gemini"}});
    const app = createWebApp({...f.deps, inbox, inboxSecret:"test-gateway"});
    const headers = { cookie:"neo_session=" + f.token, "content-type":"application/json", "x-neo-csrf":f.deps.sessions.csrf(f.token) };
    const post = (path:string, body:object, h:Record<string,string>) =>
      app.fetch(new Request("https://console.invalid" + path,{method:"POST",headers:h,body:JSON.stringify(body)}));
    const received = await post("/inbox",{from:"customer@example.invalid",text:"hello"},{authorization:"Bearer test-gateway"});
    const {id} = await received.json() as {id:string};
    const list = await app.fetch(new Request("https://console.invalid/api/inbox",{headers}));
    expect((await list.json() as any).items[0].geminiEmail).toBe(true);
    const action = {kind:"inbox",id,action:"draft",stamp:"0"};
    expect((await post("/api/card-action",action,{authorization:"Bearer test-gateway"})).status).toBe(401);
    expect(calls).toBe(0);
    expect((await post("/api/card-action",action,headers)).status).toBe(200);
    for(let i=0;i<30 && inbox.get(id)?.status==="with-agent";i++) await Bun.sleep(10);
    expect(inbox.get(id)).toMatchObject({status:"drafted",draft:"A reply"});
    expect(calls).toBe(1);
  } finally { globalThis.fetch = original; f.stop(); }
});

test("a late failure cannot reset the status of a newer email draft", async () => {
  const { inbox, item, deps } = fixture();
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const previous = draftInboxReply(inbox, item.id, "", deps, () => first.promise);
  inbox.setDraft(item.id, "replacement");
  const current = draftInboxReply(inbox, item.id, "", deps, () => second.promise);
  first.resolve(new Response("", { status: 429 }));
  await expect(previous).rejects.toThrow("Gemini draft failed.");
  const pending = inbox.get(item.id);
  second.resolve(answer());
  const result = await current;
  expect(pending?.status).toBe("with-agent");
  expect(result).toBe("A reply");
  expect(inbox.get(item.id)?.draft).toBe("A reply");
});
