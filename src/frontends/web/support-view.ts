import { SUPPORT_MEDIA_MIME, supportMediaByteLimit } from "../../engine/support-media-limits";
import type { SupportAudit, SupportCase, SupportCaseSummary, SupportPage, SupportSource, SupportTriage } from "../../engine/support-types";
import type { SupportOutcome } from "../../engine/support-proof";
import { post } from "./composer";
import { element, ltrNode } from "./console-nodes";

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type Detail = { case: SupportCase; outcome: SupportOutcome; sources: SupportPage<SupportSource>; staffEnabled: boolean };
type Audit = SupportAudit & { grants: { issued: number; revoked: number; active: number } | null };
type FormValue = string | File;
const api = "/api/support";
const kinds = ["bug", "feature", "incident", "question"];
const priorities = ["high", "normal", "low"];

export function mountSupport(container: HTMLElement, tx: Translate) {
  const box = element("section", "card support-case");
  box.id = "support-cases";
  const toolbar = element("header", "support-toolbar");
  const title = element("h3", "", tx("support.title"));
  const body = element("div", "support-case");
  const notice = element("p", "support-notice");
  notice.setAttribute("role", "status");
  const t = (key: string, vars?: Record<string, string | number>) => tx("support." + key, vars);
  const number = new Intl.NumberFormat(document.documentElement.lang);
  const formatter = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: "medium", timeStyle: "short" });
  const button = (label: string, act: (button: HTMLButtonElement) => unknown) => {
    const node = element("button", "run", t(label));
    node.type = "button";
    node.onclick = () => void act(node);
    return node;
  };
  const atom = (value: string | number) => typeof value === "number" ? number.format(value) : ltrNode(value);
  let generation = 0;
  let writing = false;

  toolbar.append(title, button("queue", () => queue()), button("audit", () => audit()));
  box.append(toolbar, notice, body);
  container.prepend(box);

  async function fetchView<T>(url: string): Promise<T> {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error("unavailable");
    return response.json();
  }

  async function navigate<T>(url: string, draw: (data: T) => void) {
    const request = ++generation;
    body.setAttribute("aria-busy", "true");
    notice.textContent = "";
    try {
      const data = await fetchView<T>(url);
      if (request === generation) draw(data);
    } catch {
      if (request === generation) notice.textContent = t("error");
    } finally {
      if (request === generation) body.removeAttribute("aria-busy");
    }
  }

  async function write(url: string, value: unknown, done: (data: unknown) => void | Promise<void>) {
    if (writing) return;
    writing = true;
    const request = generation;
    notice.textContent = "";
    try {
      const result = await post(url, value);
      if (request !== generation) return;
      if (!result.ok) {
        const error = await result.json().catch(() => null);
        const reason = error?.code;
        notice.textContent = t(reason === "stale" ? "stale" : reason === "held" ? "held" :
          reason === "scope" ? "scope" : reason === "media" || reason === "too-large" ? "mediaError" : "error");
        return;
      }
      await done(await result.json());
    } catch {
      if (request === generation) notice.textContent = t("error");
    } finally {
      writing = false;
    }
  }

  function facts(rows: [string, string | number][]) {
    const dl = element("dl", "support-facts");
    for (const [label, value] of rows) {
      const item = element("div");
      const data = element("dd");
      data.append(typeof value === "number" ? atom(value) : value);
      item.append(element("dt", "", t(label)), data);
      dl.append(item);
    }
    return dl;
  }

  function panel(label: string, content: Node, open = false) {
    const node = element("details");
    node.open = open;
    node.append(element("summary", "", t(label)), content);
    return node;
  }

  function form(label: string, submit: (values: FormData) => unknown) {
    const node = element("form");
    const fields = element("div", "support-fields");
    const send = element("button", "run", t(label));
    send.type = "submit";
    node.append(fields, send);
    node.onsubmit = event => {
      event.preventDefault();
      if (send.disabled) return;
      send.disabled = true;
      void Promise.resolve().then(() => submit(new FormData(node))).catch(() => {
        notice.textContent = t("error");
      }).finally(() => { send.disabled = false; });
    };
    return { node, fields };
  }

  function field(key: string, options: { value?: string; choices?: string[]; type?: string; multi?: boolean; optional?: boolean } = {}) {
    const name = t("field." + key);
    const label = element("label", "", name);
    const input = options.choices ? element("select", "iinp") :
      options.multi ? element("textarea", "itx") : element("input", "iinp");
    input.name = key;
    input.setAttribute("aria-label", name);
    input.dir = "auto";
    input.required = !options.optional;
    if (input instanceof HTMLInputElement) input.type = options.type ?? "text";
    if (input instanceof HTMLTextAreaElement) input.rows = 3;
    if (input instanceof HTMLSelectElement) {
      for (const choice of options.choices ?? []) {
        const option = element("option", "", t("value." + choice));
        option.value = choice;
        input.append(option);
      }
    }
    if (options.value !== undefined) input.value = options.value;
    label.append(input);
    return label;
  }

  function queue(cursor?: string) {
    return navigate<SupportPage<SupportCaseSummary>>(api + "/cases" + page(cursor), ({ items, next }) => {
      const list = element("ol", "support-cases");
      for (const row of items) {
        const summary = button("view", () => detail(row.id));
        summary.dataset.case = row.id;
        const main = element("span");
        const kind = row.triage?.kind;
        main.append(element("strong", "", t(kind ? "value." + kind : "unclassified")));
        main.append(element("small", "", t("requests", { count: row.requestCount }) + " · " + formatter.format(row.createdAt)));
        const aside = element("span");
        aside.append(row.scope ? ltrNode(row.scope.project) : t("unassigned"),
          element("small", "", t(row.triage ? "value." + row.triage.priority : "needsTriage")));
        summary.replaceChildren(main, aside);
        const entry = element("li");
        entry.append(summary);
        list.append(entry);
      }
      const adoption = form("adopt", values => write(api + "/adopt", { inboxId: value(values, "inboxId") }, async receipt => {
        await detail((receipt as { caseId: string }).caseId);
      }));
      adoption.fields.append(field("inboxId"));
      body.replaceChildren(element("h4", "", t("ranked")), items.length ? list : element("p", "", t("empty")));
      if (next) body.append(button("next", () => queue(next)));
      if (cursor) body.append(button("first", () => queue()));
      body.append(panel("adoptPanel", adoption.node));
    });
  }

  function audit() {
    return navigate<Audit>(api + "/audit", data => {
      const counts: [string, number | string][] = [
        ["cases", data.cases], ["unassigned", data.unassigned], ["needsTriage", data.untriaged],
        ["pendingApprovals", data.pendingReplies], ["awaitingAcceptance", data.awaitingAcceptance],
        ["stagedAwaitingApproval", data.stagedAwaitingApproval], ["conflicts", data.conflicts],
        ["oldest", data.oldestAt === null ? t("none") : formatter.format(data.oldestAt)],
      ];
      if (data.grants) counts.push(["activeGrants", data.grants.active], ["issuedGrants", data.grants.issued], ["revokedGrants", data.grants.revoked]);
      const actions = element("ul");
      for (const row of data.actions) {
        const item = element("li");
        item.append(t("value." + row.role), " · ", ltrNode(row.id), " · ", t("action." + row.action), " · ", atom(row.count));
        actions.append(item);
      }
      body.replaceChildren(element("h4", "", t("audit")), facts(counts), panel("workByActor", actions));
    });
  }

  function detail(id: string, cursor?: string) {
    const url = api + "/cases/" + id;
    return navigate<Detail>(url + page(cursor), data => {
      const record = data.case;
      const writeCase = (change: object, suffix = "") =>
        write(url + suffix, { ...change, revision: record.revision }, () => detail(id, cursor));
      const labels: [string, string | number][] = [["requestsLabel", record.requestCount], ["conflicts", record.conflictCount],
        ["revision", record.revision], ["project", record.scope?.project ?? t("unassigned")]];
      if (record.triage) labels.push(["classification", t("value." + record.triage.kind)], ["priority", t("value." + record.triage.priority)],
        ["owner", record.triage.owner]);
      if (record.triage?.environment) labels.push(["recoveryTarget", t("value." + record.triage.environment)]);
      if (record.scope?.customerId) labels.push(["customer", record.scope.customerId]);
      if (record.link) labels.push(["task", record.link.taskId]);
      const heading = element("h4", "", t("report"));
      heading.append(" ", ltrNode(record.id));
      body.replaceChildren(heading, button("reload", () => detail(id, cursor)), facts(labels));

      if (!record.scope) {
        const assign = form("assign", values => writeCase({ action: "assign", project: value(values, "project"), customerId: value(values, "customer") }));
        assign.fields.append(field("project"), field("customer"));
        body.append(panel("assign", assign.node, true));
      } else if (data.outcome.state !== "scope-changed") {
        body.append(triagePanel(record, writeCase), outcomePanel(data, writeCase));
        if (record.scope.customerId) {
          const grouping = form("group", values => writeCase({ action: "group", duplicateId: value(values, "duplicate"),
            duplicateRevision: Number(value(values, "duplicateRevision")) }));
          grouping.fields.append(field("duplicate"), field("duplicateRevision", { type: "number" }));
          body.append(panel("group", grouping.node));
        }
        if (data.staffEnabled && record.scope.customerId) body.append(grantPanel(record, url));
      } else {
        body.append(element("p", "", t("state.scope-changed")));
      }
      const sources = element("section");
      sources.append(element("h4", "", t("sources")));
      for (const source of data.sources.items) sources.append(sourcePanel(data, source, writeCase));
      if (data.sources.next) sources.append(button("next", () => detail(id, data.sources.next!)));
      if (cursor) sources.append(button("first", () => detail(id)));
      body.append(sources);
    });
  }

  type WriteCase = (change: object, suffix?: string) => Promise<void>;
  function triagePanel(record: SupportCase, writeCase: WriteCase) {
    const saved = record.triageProposal?.value ?? record.triage;
    const editor = form("confirmTriage", values => {
      const triage = Object.fromEntries([...values].map(([key, val]) => [key, val.toString()]));
      if (triage.environment === "unspecified") delete triage.environment;
      return writeCase({ action: "triage", triage });
    });
    const kind = field("kind", { choices: kinds, value: saved?.kind ?? record.suggestion ?? undefined });
    const selector = kind.querySelector("select")!;
    if (!saved && !record.suggestion) selector.selectedIndex = -1;
    const target = field("recoveryTarget", { choices: ["unspecified", "dev", "prod"], value: saved?.environment ?? "unspecified" });
    const targetSelect = target.querySelector("select")!;
    targetSelect.name = "environment";
    const toggleTarget = () => {
      target.hidden = selector.value !== "incident";
      targetSelect.disabled = target.hidden;
    };
    selector.addEventListener("change", toggleTarget);
    toggleTarget();
    editor.fields.append(kind, target, field("priority", { choices: priorities, value: saved?.priority ?? "normal" }),
      field("owner", { value: saved?.owner }));
    const prose = ["impact", "expected", "observed", "steps", "fixture", "nextAction"] as const satisfies readonly (keyof SupportTriage)[];
    for (const key of prose) editor.fields.append(field(key, { value: saved?.[key], multi: key !== "fixture", optional: key !== "impact" && key !== "nextAction" }));
    const section = panel("triage", editor.node, !record.triage);
    if (record.triageProposal) {
      const source = element("p", "", t("staffTriage"));
      source.append(" ", ltrNode(record.triageProposal.actorId));
      editor.node.prepend(source);
    }
    return section;
  }

  function outcomePanel({ case: record, outcome }: Detail, writeCase: WriteCase) {
    const review = element("section");
    review.append(element("h4", "", t("resolution")), element("p", "", t("state." + outcome.state)));
    if ("head" in outcome) {
      if (outcome.reproduced && outcome.state === "verified-dev") review.append(element("p", "", t("regressionReproduced")));
      review.append(facts([["verifiedRevision", outcome.head], ["verification", outcome.verification], ["verifiedAt", formatter.format(outcome.at)]]));
    }
    if (outcome.state === "observed-recovery") {
      review.append(facts([["environment", t("value." + outcome.recovery.environment)], ["deployment", outcome.recovery.deployment],
        ["sampledAt", formatter.format(outcome.recovery.observedAt)]]));
    }
    if (record.acceptance) {
      review.append(element("p", "", t("accepted")));
      if (record.acceptance.answer) review.append(element("p", "ibody", record.acceptance.answer));
    } else if (outcome.state === "review-answer") {
      const answer = form("acceptAnswer", values => writeCase({ action: "accept", answer: value(values, "answer") }));
      answer.fields.append(field("answer", { multi: true }));
      review.append(answer.node);
    } else if (outcome.state === "verified-dev" || outcome.state === "observed-recovery") {
      review.append(button("acceptEvidence", () => writeCase({ action: "accept", evidenceDigest: outcome.digest })));
    }
    if (record.triage && record.triage.kind !== "question" && !record.link) {
      const link = form("link", values => writeCase({ action: "link", taskId: value(values, "task") }));
      link.fields.append(field("task"));
      link.node.prepend(element("p", "", t("independentTask")));
      review.append(link.node);
    }
    if (record.acceptance || record.link) {
      const actions = element("div", "support-tools");
      actions.append(button("reopen", () => writeCase({ action: "reopen" })));
      if (record.link) actions.append(button("unlink", () => writeCase({ action: "reopen", unlink: true })));
      review.append(actions);
    }
    return review;
  }

  function sourcePanel(data: Detail, source: SupportSource, writeCase: WriteCase) {
    const record = data.case;
    const block = element("article", "support-source");
    const header = element("h5", "", t("value." + source.channel));
    header.append(" · ", ltrNode(source.id));
    block.append(header, element("p", "rfo", formatter.format(source.receivedAt)));
    if (source.conflictOf) {
      const warning = element("p", "", t("conflictSource"));
      warning.append(" ", ltrNode(source.conflictOf));
      block.append(warning);
    }
    if (source.issue) {
      block.append(facts([["issue", source.issue.repository + "#" + source.issue.number], ["verifiedRevision", source.issue.revision],
        ["digest", source.issue.digest], ["sampledAt", formatter.format(source.issue.observedAt)]]));
    }
    if (source.item) {
      const item = source.item;
      const subject = element("strong", "", item.subject || t("noSubject"));
      const text = element("p", "ibody", item.text);
      subject.dir = "auto";
      text.dir = "auto";
      const addresses = element("p", "rfo");
      addresses.append(t("recipient"), " ", ltrNode(item.from));
      if (item.messageId) addresses.append(" · ", ltrNode(item.messageId));
      block.append(subject, addresses, text);
    }
    for (const media of source.media) {
      const link = element("a", "run", t("attachment", { mime: media.mime, size: number.format(media.size) }));
      link.href = api + "/cases/" + record.id + "/media/" + media.id;
      const line = element("p");
      line.append(link, " ", ltrNode(media.digest));
      block.append(line);
    }
    if (source.item && record.scope?.customerId) {
      const upload = form("attach", async values => {
        const file = values.get("media");
        if (!(file instanceof File) || !file.size || file.size > supportMediaByteLimit(file.type)) {
          notice.textContent = t("mediaError");
          return;
        }
        const data = await encodeFile(file);
        return writeCase({ action: "attach", requestId: source.id, media: [{ name: file.name, mime: file.type, base64: data }] }, "/media");
      });
      const media = field("media", { type: "file" });
      media.querySelector("input")!.accept = SUPPORT_MEDIA_MIME.join(",");
      upload.fields.append(media);
      block.append(panel("attach", upload.node));

      if (record.triage) {
        const reply = source.reply;
        const draft = form("stage", values => writeCase({ action: "stage", requestId: source.id, body: value(values, "reply") }));
        draft.fields.append(field("reply", { multi: true, value: source.draftProposal?.value ?? reply?.body ?? record.acceptance?.answer }));
        if (source.draftProposal) draft.node.prepend(element("p", "", t("staffDraft")));
        block.append(panel("reply", draft.node, !reply || !!source.draftProposal));
        if (reply) {
          const reviewed = element("div");
          const text = element("p", "ibody", reply.body);
          text.dir = "auto";
          reviewed.append(element("p", "", t("draftVersion", { version: reply.version })), text);
          if (reply.approval) reviewed.append(element("p", "", t("approved")));
          if (record.acceptance && !reply.approval) reviewed.append(button("approve", () => writeCase({
            action: "approve", requestId: source.id, version: reply.version, digest: reply.digest, acceptanceDigest: record.acceptance!.digest,
          })));
          block.append(reviewed);
        }
      }
    }
    return block;
  }

  function grantPanel(record: SupportCase, url: string) {
    const access = element("div", "support-case");
    const receive = element("div", "support-case");
    const issue = form("issueGrant", values => write(url, {
      action: "grant", revision: record.revision, subject: value(values, "employee"),
      role: value(values, "role"), ttlMinutes: Number(value(values, "minutes")),
    }, issued => {
      const { id, token, expiresAt } = issued as { id: string; token: string; expiresAt: number };
      const credential = field("token", { value: token });
      const tokenInput = credential.querySelector("input")!;
      tokenInput.readOnly = true;
      tokenInput.autocomplete = "off";
      tokenInput.className += " support-token";
      receive.replaceChildren(element("p", "", t("copyToken")), credential, facts([["grantId", id], ["expires", formatter.format(expiresAt)]]));
      tokenInput.focus();
      tokenInput.select();
    }));
    issue.fields.append(field("employee"), field("role", { choices: ["viewer", "triager"] }), field("minutes", { type: "number", value: "30" }));
    const revoke = form("revoke", values => write(api + "/grants/revoke", { id: value(values, "grantId") },
      () => { receive.replaceChildren(); notice.textContent = t("revoked"); }));
    revoke.fields.append(field("grantId"));
    access.append(issue.node, receive, revoke.node);
    return panel("staff", access);
  }

  return () => queue();
}

function value(data: FormData, key: string) {
  return String(data.get(key) ?? "");
}
function page(cursor?: string) {
  return cursor ? "?" + new URLSearchParams({ cursor }).toString() : "";
}

async function encodeFile(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const block = 16384;
  for (let at = 0; at < bytes.length; at += block) binary += String.fromCharCode(...bytes.subarray(at, at + block));
  return btoa(binary);
}
