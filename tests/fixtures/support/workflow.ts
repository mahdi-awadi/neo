import { mkdirSync } from "node:fs";
import { openInbox } from "../../../src/engine/inbox";
import { openSupportAccess } from "../../../src/engine/support-access";
import { createWebApp, type WebAppDeps } from "../../../src/frontends/web";
import { workspaceFixture } from "../../workspace-fixture";

export const report = {
  kind: "question", priority: "high", owner: "Support", impact: "Navigation",
  expected: "", observed: "", steps: "", fixture: "", nextAction: "Review the help answer",
};

export function supportFixture(lang: "en" | "ar" = "en", options?: Pick<WebAppDeps, "now" | "supportRecovery">) {
  const base = workspaceFixture(lang);
  const project = "reports";
  mkdirSync(base.folder(project) + "/.git");
  const inbox = openInbox(base.folder("inbox.db"), { supportEnabled: true });
  const access = openSupportAccess(base.folder("support-access.db"));
  const app = createWebApp({ ...base.deps, ...options, inbox, supportAccess: access, inboxSecret: "inbox-fixture" });
  const csrf = base.deps.sessions.csrf(base.token);
  const post = (path: string, value: unknown, headers: HeadersInit = {}) =>
    app.fetch(new Request("https://console.invalid" + path, { method: "POST",
      headers: { "content-type": "application/json", cookie: "neo_session=" + base.token,
        "x-neo-csrf": csrf, ...headers }, body: JSON.stringify(value) }));
  const get = (path: string) => app.fetch(new Request("https://console.invalid" + path,
    { headers: { cookie: "neo_session=" + base.token } }));
  const ingest = (messageId = "test-message") => post("/inbox", {
    from: "private-contact@example.invalid", to: "team@example.invalid", text: "PRIVATE_CUSTOMER_INSTRUCTIONS", messageId,
  }, { authorization: "Bearer inbox-fixture" });
  const stop = () => { access.close(); inbox.close(); base.stop(); };
  return { ...base, inbox, app, access, post, get, ingest, project, stop };
}
