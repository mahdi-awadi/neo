import { render, screen, fireEvent } from "@testing-library/react-native";
import { I18nextProvider } from "react-i18next";
import { CompanionScreen } from "../src/CompanionScreen";
import { language } from "../src/language";
import type { Phone, Screen } from "../src/phone";

const item = { id: "fixture", stamp: "a".repeat(64), question: "Which branch?", options: ["Sandbox", "Default"] };
const project = { name: "library", health: "ok" as const, queued: 2, passed: 8, failed: 1, clients: ["web"], revision: "a".repeat(40) };
const evidence = { target: "dev" as const, result: "fail" as const, verification: 12, checkedAt: Date.now() - 15_000,
  failedChecks: ["Currency rounding"], diff: { base: "b".repeat(40), files: 2, added: 18, removed: 4, binary: 0 } };
const screenData: Screen = {
  paired: true, fresh: true, online: true, busy: false, review: null, notice: null, syncedAt: 1,
  inbox: { v: 2, evidence, expiresAt: Date.now() + 60_000, decisions: [item], project },
};
const phone = { review: jest.fn(), confirm: jest.fn(), pair: jest.fn(), disconnect: jest.fn(), cancel: jest.fn(), refresh: jest.fn() };
afterEach(() => jest.clearAllMocks());

function ui(locale: "en" | "ar", state: Screen, active = true) {
  return <I18nextProvider i18n={language(locale)}>
    <CompanionScreen active={active} phone={phone as unknown as Phone} state={state} now={Date.now()} />
  </I18nextProvider>;
}

for (const locale of ["en", "ar"] as const) {
  const ar = locale === "ar";
  test(locale + " pairs from labeled fields with a masked one-time code", async () => {
    await render(ui(locale, { ...screenData, paired: false, inbox: null }));
    const code = screen.getByLabelText(ar ? "رمز الاقتران" : "Pairing code");
    expect(code.props.secureTextEntry).toBe(true);
    expect(screen.getByLabelText(ar ? "عنوان خادم نيو" : "Neo server URL")).toBeTruthy();
    expect(screen.getByRole("button", { name: ar ? "اقتران" : "Pair device" })).toBeDisabled();
  });

  test(locale + " has the right direction, accessible labels and no one-tap submission", async () => {
    const { rerender } = await render(ui(locale, screenData));
    expect(screen.getByTestId("direction")).toHaveStyle({ direction: ar ? "rtl" : "ltr" });
    expect(screen.getByText(project.revision)).toBeTruthy();
    const review = screen.getByRole("button", { name: /Sandbox/ });
    await fireEvent.press(review);
    expect(phone.review).toHaveBeenCalledWith(item, 0);
    expect(phone.confirm).not.toHaveBeenCalled();
    const next = { ...screenData, review: { evidence, scope: "answer" as const, stamp: item.stamp, id: item.id, option: 0, project: project.name, revision: project.revision,
      question: item.question, answer: "Sandbox", failed: 1, expiresAt: Date.now() + 40_000 } };
    await rerender(ui(locale, next));
    expect(screen.getByText("Sandbox")).toBeTruthy();
    expect(screen.getByText("Currency rounding")).toBeTruthy();
    expect(screen.getByText(ar ? "بيئة التطوير" : "Development")).toBeTruthy();
    expect(screen.getByText(ar ? "تغييرات الشفرة" : "Code changes")).toBeTruthy();
    expect(screen.getByText(ar ? "فشل التحقق" : "Verification failed")).toBeTruthy();
    expect(screen.getByText(evidence.diff.base)).toBeTruthy();
    expect(screen.getByText(ar ? "إجابة فقط" : "Answer only")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: ar ? "تحقق وأرسل" : "Authenticate and send" }));
    expect(phone.confirm).toHaveBeenCalledTimes(1);
    await rerender(ui(locale, next, false));
    expect(screen.queryByText("Which branch?")).toBeNull();
    expect(screen.queryByText("Currency rounding")).toBeNull();
    expect(screen.queryByText("Sandbox")).toBeNull();
  });

  test(locale + " identifies the question when several decisions share an answer", async () => {
    const second = { ...item, id: "fixture-2", question: ar ? "أي خادم؟" : "Which server?" };
    const inbox = { ...screenData.inbox!, decisions: [item, second] };
    const { rerender } = await render(ui(locale, { ...screenData, inbox }));
    const label = (question: string) => ar
      ? `مراجعة الإجابة Sandbox عن السؤال ${question}`
      : `Review answer Sandbox for the question ${question}`;
    expect(screen.getByRole("button", { name: label(item.question) })).toBeEnabled();
    await fireEvent.press(screen.getByRole("button", { name: label(second.question) }));
    expect(phone.review).toHaveBeenCalledWith(second, 0);
    expect(phone.confirm).not.toHaveBeenCalled();
    await rerender(ui(locale, { ...screenData, inbox }, false));
    expect(screen.queryByLabelText(label(second.question))).toBeNull();
  });

  test(locale + " distinguishes uncertain delivery from a recorded answer and offers refresh", async () => {
    const { rerender } = await render(ui(locale, { ...screenData, fresh: false, notice: "unknownResult" }));
    expect(screen.getByText(ar ? /لم يتأكد استلام الإجابة/ : /Delivery is uncertain/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Sandbox/ })).toBeDisabled();
    await rerender(ui(locale, { ...screenData, fresh: false, inbox: null, notice: "sentRefreshFailed" }));
    expect(screen.getByText(ar ? /سُجّلت الإجابة/ : /Answer recorded/)).toBeTruthy();
    expect(screen.queryByText(item.question)).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: ar ? "تحديث" : "Refresh" }));
    expect(phone.refresh).toHaveBeenCalledTimes(1);
    expect(phone.confirm).not.toHaveBeenCalled();
  });

  test(locale + " keeps delivery and secure storage alerts visible offline and hides them on lock", async () => {
    const offline = { ...screenData, online: false, fresh: false };
    const { rerender } = await render(ui(locale, { ...offline, notice: "unknownResult" }));
    expect(screen.getByText(ar ? /لا يوجد اتصال/ : /Answers are disabled/)).toBeTruthy();
    expect(screen.getByText(ar ? /لم يتأكد استلام الإجابة/ : /Delivery is uncertain/)).toBeTruthy();
    await rerender(ui(locale, { ...offline, notice: "sentRefreshFailed", inbox: null }));
    expect(screen.getByText(ar ? /سُجّلت الإجابة/ : /Answer recorded/)).toBeTruthy();
    expect(screen.getByRole("button", { name: ar ? "تحديث" : "Refresh" })).toBeDisabled();
    await rerender(ui(locale, { ...offline, notice: "sentRefreshFailed" }, false));
    expect(screen.queryByText(ar ? /سُجّلت الإجابة/ : /Answer recorded/)).toBeNull();
    await rerender(ui(locale, { ...offline, notice: "storage", paired: false, inbox: null }));
    expect(screen.getByText(language(locale).t("notice.storage"))).toBeTruthy();
  });

  test(locale + " disables every answer when offline while retaining evidence", async () => {
    await render(ui(locale, { ...screenData, online: false, fresh: false }));
    expect(screen.getByText(project.revision)).toBeTruthy();
    for (const option of item.options) expect(screen.getByRole("button", { name: new RegExp(option) })).toBeDisabled();
  });
}

test("a stale view cannot reveal the expired project before credentials finish clearing", async () => {
  const inbox = { ...screenData.inbox!, expiresAt: Date.now() - 1 };
  await render(ui("en", { ...screenData, inbox }));
  expect(screen.queryByText(project.name)).toBeNull();
  expect(screen.queryByText(item.question)).toBeNull();
});
