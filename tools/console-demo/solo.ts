// Two independent projects have an issue numbered 42. The web app receives real ledger IDs only.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "../../src/engine/ledger";

export function seedSolo(ledger: Ledger, work: string, now: number, lang: "en" | "ar") {
  const hour = 3_600_000;
  const sample = (en: string, ar: string) => lang === "ar" ? ar : en;
  const projects = Array.from({ length: 10 }, (_, index) => {
    const name = "P" + String(index + 1).padStart(2, "0");
    const folder = join(work, name);
    mkdirSync(folder);
    const orderId = crypto.randomUUID();
    const task = sample("Check the latest build", "افحص آخر نسخة");
    ledger.recordOrder({ id: orderId, source: "neo", folder, task, chatId: 0, createdAt: now - 48 * hour });
    ledger.recordOutcome(orderId, "done", task, now - 47 * hour);
    const failed = name === "P04";
    const paused = name === "P03";
    const summary = failed ? sample("Search check failed on mobile", "فشل فحص البحث على الهاتف") : task;
    const todo = ledger.addTodo({ project: name, folder, brief: summary, summary, createdBy: "operator", workClass: "interactive" }, now - 40 * hour);
    if (paused) {
      const reason = sample("Waiting for sample data", "بانتظار بيانات تجريبية");
      const since = now - 7 * hour;
      ledger.setTodoPaused(folder, reason, since);
      ledger.insertAttention({ kind: "queue_paused", source: "engine", severity: "high", project: name, folder,
        key: folder, title: reason, facts: { reason, since } }, since);
    } else {
      ledger.updateTodo(todo.id, { status: failed ? "failed" : "done", endedAt: now - (failed ? 0.5 : 36) * hour, result: summary });
    }
    let decisionId: string | undefined;
    if (name === "P01" || name === "P02") {
      // The phone requires a full order revision. These IDs belong only to this fixture.
      ledger.setOrderEnd(orderId, { verdict: "unreported", headSha: (index + 1).toString(16).padStart(40, "0") });
      const first = name === "P01";
      const since = now - (first ? 26 : 2) * hour;
      const question = first ? sample("#42 · Which layout should we use?", "ما التخطيط المناسب للطلب #42؟")
        : sample("#42 · Which file format should we export?", "ما صيغة التصدير للطلب #42؟");
      const options = first ? [sample("List", "قائمة"), sample("Grid", "شبكة")] : ["CSV", "PDF"];
      // Project-only question. No folder is attached to a response, so nothing resumes.
      decisionId = ledger.openDecision({ kind: "decision", project: name, orderId, question, options }, since);
      if (first) ledger.insertAttention({ kind: "decision_stale", source: "engine", project: name, folder, key: decisionId,
        title: question, severity: "high", facts: { question, since, decision: decisionId.slice(0, 8) } }, now - 2 * hour);
    }
    return { name, folder, decisionId };
  });
  return { projects };
}
