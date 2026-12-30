// Use throwaway login, pairing code and cookie in memory. Never log them.
import { startSoloDemo } from "./demo";

function check(ok: unknown, step: string): asserts ok {
  if (!ok) throw new Error("Demo check failed at " + step);
}

async function checkWorkspace(lang: "ar" | "en") {
  const demo = startSoloDemo(0, lang);
  try {
    const origin = new URL(demo.loginUrl).origin;
    const session = await fetch(demo.loginUrl, { redirect:"manual" });
    const cookie = session.headers.get("set-cookie")?.split(";")[0];
    check(session.status === 302 && cookie, "login");
    const get = (path:string) => fetch(origin + path, { headers: { cookie } });
    const page = await get("/workspace");
    const content = await page.text();
    const csrf = content.match(/name="neo-csrf" content="([^"]+)"/)?.[1];
    check(page.ok && csrf && !csrf.includes("%"), "workspace");
    const app = await get("/workspace/app.js");
    check(app.ok && (await app.text()).length > 1000, "bundle");
    const projects = (await (await get("/api/workspace")).json() as { projects:{ name:string }[] }).projects;
    check(projects.length === 10 && projects.some(p => p.name === "P01"), "roster");
    const operations = await get("/api/workspace/operations?project=P01&environment=dev");
    const state = await operations.json() as {connections:{status:string;rows:unknown[]};trial:unknown;solo:boolean};
    const enabled = process.env.NEO_WORKSPACE_CONNECTIONS === "1";
    check(operations.ok && state.solo && state.trial === null && !state.connections.rows.length &&
      state.connections.status === (enabled ? "configured" : "disabled"), "isolated operations");
    const admin = (op:string, data:object) => fetch(origin + "/api/companion/" + op, { method:"POST",
      headers:{cookie, "x-neo-csrf": csrf, "content-type":"application/json"}, body:JSON.stringify(data) });
    const response = await admin("code", { project:"P01" });
    check(response.ok, "grant");
    const { code } = await response.json() as { code:string };
    const pair = await fetch(origin+"/companion/pair", { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({code}) });
    check(pair.ok, "pair");
    const { token } = await pair.json() as { token:string };
    const view = () => fetch(origin+"/companion/view", { headers:{authorization:"Bearer " + token} });
    const phone = await (await view()).json() as { project:{ name:string }; decisions:unknown[] };
    check(phone.project.name === "P01" && phone.decisions.length === 0, "read-only");
    check((await admin("revoke", {})).ok && (await view()).status === 401, "revoke");
    console.log(JSON.stringify({lang, projects:projects.length, bundle:true, operations:state.connections.status, pairedReadOnly:true, revoked:true}));
  } finally { await demo.stop(); }
}
if (import.meta.main) {
  for (const lang of ["en", "ar"] as const) await checkWorkspace(lang);
}
