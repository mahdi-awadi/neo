import { element, ltrNode } from "./console-nodes";

interface Message {
  id: string;
  stamp: string;
  status: "new" | "with-agent" | "drafted" | "replied";
  from: string;
  fromName?: string;
  channel: string;
  subject?: string;
  text?: string;
  draft?: string;
  geminiEmail?: boolean;
}

type Translate = (key: string) => string;

function field(id: string, name: "instr" | "notes" | "draft", label: string) {
  const draft = name === "draft";
  const box = element("textarea", draft ? "itx" : "iinp");
  box.id = name + "-" + id;
  box.dir = "auto";
  box.dataset.compose = draft ? "text" : "send";
  box.setAttribute("aria-label", label);
  if (!draft) { box.rows = 1; box.placeholder = label; }
  return box;
}

function rowFor(item: Message, tx: Translate) {
  const { id, status } = item;
  const row = element("div", "irow");
  row.id = "ir-" + id;
  row.dataset.subject = "inbox:" + id;
  row.dataset.stamp = item.stamp;
  const button = (action: string, label: string, cls = "run") => {
    const b = element("button", cls, tx("inbox." + label));
    b.type = "button";
    b.dataset.act = "inbox-" + action;
    b.dataset.id = id;
    if (action === "agent" || action === "redraft") b.dataset.composeSubmit = "";
    return b;
  };
  const meta = element("div", "imeta");
  const source = element("span", "rfo");
  source.append("<", ltrNode(item.from), "> · ", item.channel);
  const remove = button("delete", "delete", "idel");
  remove.title = tx("inbox.deleteTitle");
  meta.append(element("span", "ist ist-" + status, tx("inbox.status." + status)), " ",
    element("b", "", item.fromName || item.from), " ", source, remove);
  const subject = element("div", "isubj", item.subject || tx("inbox.noSubject"));
  subject.dir = "auto";
  const body = element("div", "ibody", (item.text || "").slice(0, 800));
  body.dir = "auto";
  row.append(meta, subject, body);
  if (item.geminiEmail && status !== "replied") row.append(element("div", "rfo", tx("inbox.geminiEmail")));
  const actions = element("div", "iact");
  if (status === "new") {
    actions.append(field(id, "instr", tx("inbox.instructions")), button("agent", "sendToAgent"));
  } else if (status === "with-agent") {
    actions.append(element("span", "rfo", tx("inbox.drafting")));
  } else if (status === "drafted") {
    const hint = tx("inbox.draftHint");
    const draft = field(id, "draft", hint);
    draft.defaultValue = item.draft ?? "";
    row.append(element("div", "rfo", hint), draft);
    actions.append(button("send", "sendToCustomer", "run ok"), field(id, "notes", tx("inbox.notes")), button("redraft", "redraft"));
  } else {
    row.append(element("div", "rfo", tx("inbox.replied") + (item.draft ? ' — "' + item.draft.slice(0, 90) + '…"' : "")));
    return row;
  }
  row.append(actions);
  return row;
}

// A changed draft must be reviewed again. Never attach the new stamp to the old editable values.
function recoverEdits(previous: HTMLElement, next: HTMLElement, tx: Translate) {
  const edits = [...previous.querySelectorAll("textarea")]
    .filter(box => box.value && box.value !== box.defaultValue)
    .map(box => box.value);
  const earlier = previous.querySelector<HTMLElement>("[role=status]");
  if (!edits.length && !earlier) return;
  const notice = earlier ?? element("div", "rfo", tx("inbox.unsaved"));
  notice.setAttribute("role", "status");
  for (const edit of edits) {
    const copy = element("div", "ibody", edit);
    copy.dir = "auto";
    notice.append(copy);
  }
  next.append(notice);
}

export function inboxView(container: HTMLElement, badge: HTMLElement, tx: Translate) {
  const card = element("div", "card");
  const title = element("h3");
  const empty = element("div", "empty", tx("inbox.empty"));
  const rows = new Map<string, { node: HTMLElement; status: string; gemini: boolean }>();
  card.append(title);
  container.replaceChildren(card);
  return (items: Message[]) => {
    const count = items.filter(item => item.status === "new").length;
    badge.textContent = count ? " " + count : "";
    badge.className = count ? "ibadge on" : "ibadge";
    title.textContent = tx(items.length ? "inbox.title" : "inbox.titleEmpty");
    const ids = new Set(items.map(item => item.id));
    for (const [id, row] of rows) {
      if (!ids.has(id)) { row.node.remove(); rows.delete(id); }
    }
    if (!items.length) { card.append(empty); return; }
    empty.remove();
    let cursor: HTMLElement = title;
    for (const item of items) {
      const prior = rows.get(item.id);
      const gemini = !!item.geminiEmail;
      let node: HTMLElement;
      // The inbox store keeps sender and message immutable. Only the draft and its status change.
      if (prior && prior.status === item.status && prior.node.dataset.stamp === item.stamp && prior.gemini === gemini) {
        node = prior.node;
        node.style.opacity = "";
      } else {
        node = rowFor(item, tx);
        if (prior) {
          recoverEdits(prior.node, node, tx);
          prior.node.replaceWith(node);
        }
        rows.set(item.id, { node, status: item.status, gemini });
      }
      if (cursor.nextElementSibling !== node) cursor.after(node);
      cursor = node;
    }
  };
}
