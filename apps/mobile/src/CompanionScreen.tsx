import { useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import {
  AccessibilityInfo, ActivityIndicator, Image, KeyboardAvoidingView, Platform, Pressable,
  ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type TextStyle,
} from "react-native";
import { useTranslation } from "react-i18next";
import type { MobileEvidence } from "../../../contracts/ui";
import type { Phone, Screen } from "./phone";
import { serverOrigin, visibleInbox } from "./privacy";

const palette = {
  background: "#080b10", panel: "#111923", border: "#2c3b4e", ink: "#f4f7f9", muted: "#b4c3d1",
  green: "#3fe0a2", amber: "#ffcc80", red: "#ff9789", soft: "#162c29",
};

function Label({ children, style, title, ltr }: {
  children: ReactNode; style?: StyleProp<TextStyle>; title?: boolean; ltr?: boolean;
}) {
  const { i18n } = useTranslation();
  const rtl = !ltr && i18n.dir() === "rtl";
  return <Text accessibilityRole={title ? "header" : undefined}
    style={[s.body, { writingDirection: rtl ? "rtl" : "ltr", textAlign: rtl ? "right" : "left" }, style]}>
    {children}
  </Text>;
}

function Button({ text, label, hint, onPress, disabled = false, primary = false }: {
  text: string; label?: string; hint?: string; onPress(): void; disabled?: boolean; primary?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label ?? text} accessibilityHint={hint}
    disabled={disabled} accessibilityState={{ disabled }} onPress={onPress}
    style={({ pressed }) => [s.button, primary && s.primary, pressed && s.pressed, disabled && s.disabled]}>
    <Label style={[s.buttonText, primary && s.dark]}>{text}</Label>
  </Pressable>;
}

function Pair({ phone, state }: { phone: Phone; state: Screen }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const disabled = state.busy || !state.online || !serverOrigin(url) || !/^[A-Za-z0-9_-]{24}$/.test(code);
  const submit = () => {
    if (disabled) return;
    setCode("");
    void phone.pair(url, code);
  };
  const inputProps = { autoCapitalize: "none", autoCorrect: false, spellCheck: false, autoComplete: "off",
    importantForAutofill: "no", editable: !state.busy, style: s.input, selectionColor: palette.green } as const;
  return <>
    <View style={s.intro}>
      <Label title style={s.title}>{t("pair.title")}</Label>
      <Label style={s.muted}>{t("pair.description")}</Label>
    </View>
    <View style={s.panel}>
      <Label style={s.strong}>{t("pair.server")}</Label>
      <TextInput {...inputProps} accessibilityLabel={t("pair.server")} keyboardType="url" maxLength={512}
        value={url} onChangeText={setUrl} placeholder={t("pair.example")} placeholderTextColor={palette.muted} />
      <Label style={s.strong}>{t("pair.code")}</Label>
      <TextInput {...inputProps} accessibilityLabel={t("pair.code")} secureTextEntry
        value={code} onChangeText={setCode} onSubmitEditing={submit} returnKeyType="done" />
      <Label style={s.note}>{t("pair.hint")}</Label>
      <Button primary text={t("pair.submit")} disabled={disabled} onPress={submit} />
    </View>
    <Label style={s.note}>{t("pair.scope")}</Label>
  </>;
}

function Field({ label, value, code }: { label: string; value: string; code?: boolean }) {
  return <View style={s.field}>
    <Label style={s.note}>{label}</Label>
    <Label style={code ? s.code : s.strong} ltr={code}>{value}</Label>
  </View>;
}

function Proof({ evidence, failed, review = false }: { evidence: MobileEvidence; failed: number; review?: boolean }) {
  const { t, i18n } = useTranslation();
  const count = useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language]);
  const time = useMemo(() => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }), [i18n.language]);
  const { diff, result, checkedAt, verification, failedChecks } = evidence;
  const risk = failed || result === "fail" ? "check" : result !== "pass" || !diff ? "unknown" : "answer";
  return <View style={s.panel}>
    <View style={s.row}>
      <Label title style={[s.strong, risk === "check" ? s.bad : result === "pass" ? s.good : s.warning]}>{t("proof.result." + result)}</Label>
      <Label style={s.note}>{t("proof.target")}</Label>
    </View>
    {checkedAt !== undefined && verification !== undefined &&
      <Label style={s.note}>{t("proof.stamp", { id: count.format(verification), time: time.format(checkedAt) })}</Label>}
    {failed > 0 && <View style={s.field}>
      <Label style={s.note}>{t("proof.failures")} · {count.format(failed)}</Label>
      {failedChecks.map((name, i) => <Label key={i} style={s.bad}>{name}</Label>)}
      {failed > failedChecks.length && <Label style={s.note}>
        {t("proof.hidden", { number: count.format(failed - failedChecks.length) })}
      </Label>}
    </View>}
    <View style={s.field}>
      <Label title style={s.strong}>{t("proof.diff")}</Label>
      {diff ? <>
        <Label style={s.muted}>{t("proof.stats", { files: count.format(diff.files), added: count.format(diff.added),
          removed: count.format(diff.removed) })}</Label>
        {diff.binary > 0 && <Label style={s.note}>{t("proof.binary", { countText: count.format(diff.binary) })}</Label>}
        <Field code label={t("proof.base")} value={diff.base} />
      </> : <Label style={s.note}>{t("proof.noDiff")}</Label>}
    </View>
    {review && <Label style={risk === "answer" ? s.muted : s.warning}>{t("proof.risk." + risk)}</Label>}
  </View>;
}

interface Props { phone: Phone; state: Screen; active: boolean; now: number }
export function CompanionScreen({ phone, state, active, now }: Props) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const rtl = i18n.dir() === "rtl";
  const formatTime = useMemo(() => new Intl.DateTimeFormat(locale, { timeStyle: "medium" }), [locale]);
  const count = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const inbox = visibleInbox(active, state.paired && (state.inbox?.expiresAt ?? 0) > now, state.inbox);
  const review = inbox ? state.review : null;
  const locked = !state.online || !state.fresh || state.busy || !inbox;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
    if (review) AccessibilityInfo.announceForAccessibility(t("review.title"));
  }, [review, state.paired, t]);
  const messages = new Set([state.notice, state.online ? null : "offline"]);
  const status = state.busy ? "loading" : !state.online ? "offline" : state.fresh ? "online" : "readonly";
  if (!active) return <View style={s.private}><Label style={s.muted}>{t("private")}</Label></View>;
  return <KeyboardAvoidingView style={s.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={s.content}>
      <View testID="direction" style={[s.main, { direction: rtl ? "rtl" : "ltr" }]}>
        <View style={s.row}>
          <View style={s.brand}>
            <Image accessible={false} source={require("../assets/neo.png")} style={s.mark} />
            <Label style={s.wordmark}>{t("brand")}</Label>
          </View>
          <Button text={t("language")} onPress={() => { void i18n.changeLanguage(rtl ? "en" : "ar"); }} />
        </View>
        {(state.paired || state.busy) && <View style={s.row}>
          <View style={s.brand}>
            {state.busy ? <ActivityIndicator color={palette.green} /> : <View style={[s.dot, locked && s.warnDot]} />}
            <Label style={s.strong}>{t("status." + status)}</Label>
          </View>
          {inbox && state.syncedAt && <Label style={s.note}>{t("status.sync", { time: formatTime.format(state.syncedAt) })}</Label>}
        </View>}
        {Array.from(messages, message => message && <View key={message} accessible accessibilityRole="alert" accessibilityLiveRegion="polite" style={s.banner}>
          <Label style={message === "sent" || message === "disconnected" ? s.good : s.warning}>{t("notice." + message)}</Label>
        </View>)}
        {!state.paired && <Pair phone={phone} state={state} />}
        {inbox && !review && <>
          <View style={s.intro}>
            <Label title style={s.title}>{inbox.project.name}</Label>
            <Label style={inbox.project.health === "ok" ? s.good : s.warning}>{t("project.health." + inbox.project.health)}</Label>
          </View>
          <View style={s.panel}>
            <Label title style={s.subtitle}>{t("project.evidence")}</Label>
            <View style={s.row}>
              {(["passed", "failed", "queued"] as const).map(key => <View style={s.stat} key={key}>
                <Label style={[s.figure, key === "passed" && s.good, key === "failed" && inbox.project.failed > 0 && s.bad]}>
                  {count.format(inbox.project[key])}
                </Label>
                <Label style={s.note}>{t("project." + key)}</Label>
              </View>)}
            </View>
            <Field code label={t("project.revision")} value={inbox.project.revision ?? t("project.unavailable")} />
            {inbox.project.clients.length > 0 &&
              <Field label={t("project.clients")} value={inbox.project.clients.join(" · ")} />}
          </View>
          <Proof evidence={inbox.evidence} failed={inbox.project.failed} />
          <View style={s.intro}>
            <Label title style={s.subtitle}>{t("project.inbox")} · {count.format(inbox.decisions.length)}</Label>
            <Label style={s.note}>{t("project.scope")}</Label>
          </View>
          {!inbox.decisions.length && <Label style={s.muted}>{t("project.empty")}</Label>}
          {inbox.decisions.map(item => <View key={item.id} style={s.panel}>
            <Label title style={s.strong}>{item.question}</Label>
            {item.options.map((option, i) => <Button key={i} text={option}
              label={t("project.answer", { option, question: item.question })} hint={t("project.hint")}
              disabled={locked} onPress={() => { void phone.review(item, i); }} />)}
          </View>)}
        </>}
        {review && <>
          <Label title style={s.title}>{t("review.title")}</Label>
          <View style={s.panel}>
            <Field label={t("review.target")} value={review.project} />
            <Field code label={t("project.revision")} value={review.revision ?? t("project.unavailable")} />
            <Field label={t("review.question")} value={review.question} />
            <View style={s.selection}><Field label={t("review.selected")} value={review.answer} /></View>
          </View>
          <Proof evidence={review.evidence} failed={review.failed} review />
          <View style={s.intro}>
            <Label title style={s.subtitle}>{t("review.scope")}</Label>
            <Label style={s.muted}>{t("review.explanation")}</Label>
            <Label style={s.warning}>{t("review.expires", { time: formatTime.format(review.expiresAt) })}</Label>
          </View>
          <Button primary text={t("review.submit")} disabled={locked || review.expiresAt <= now} onPress={() => { void phone.confirm(); }} />
          <Button text={t("review.cancel")} disabled={state.busy} onPress={() => phone.cancel()} />
        </>}
        {state.paired && !review && <>
          <Button text={t("project.refresh")} disabled={!state.online || state.busy} onPress={() => { void phone.refresh(); }} primary />
          {inbox && <Label style={s.note}>{t("status.expires", { time: formatTime.format(inbox.expiresAt) })}</Label>}
          <Button text={t(state.online ? "project.disconnect" : "project.forget")} disabled={state.busy} onPress={() => { void phone.disconnect(); }} />
        </>}
      </View>
    </ScrollView>
  </KeyboardAvoidingView>;
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: palette.background },
  private: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: palette.background },
  content: { flexGrow: 1, alignItems: "center" },
  main: { width: "100%", maxWidth: 640, paddingHorizontal: 22, paddingTop: 12, paddingBottom: 48, gap: 18 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 },
  brand: { flexDirection: "row", alignItems: "center", gap: 8 },
  wordmark: { color: palette.ink, fontSize: 23, fontWeight: "700" },
  mark: { height: 38, width: 38 },
  dot: { width: 9, height: 9, borderRadius: 6, backgroundColor: palette.green },
  warnDot: { backgroundColor: palette.amber },
  intro: { gap: 8, paddingTop: 8 },
  panel: { backgroundColor: palette.panel, padding: 18, borderRadius: 20, borderWidth: 1, borderColor: palette.border, gap: 16 },
  field: { gap: 4 },
  stat: { flexGrow: 1, flexBasis: 65, gap: 3 },
  body: { color: palette.ink, fontSize: 17, flexShrink: 1 },
  title: { fontSize: 32, fontWeight: "700" },
  subtitle: { fontSize: 21, fontWeight: "600" },
  figure: { fontSize: 28, fontWeight: "600", fontVariant: ["tabular-nums"] },
  code: { fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }), fontSize: 14 },
  muted: { color: palette.muted, lineHeight: 25 },
  note: { color: palette.muted, fontSize: 15, lineHeight: 22 },
  strong: { fontWeight: "600" },
  input: { backgroundColor: palette.background, color: palette.ink, borderColor: palette.border,
    borderWidth: 1, fontSize: 17, minHeight: 52, padding: 14, borderRadius: 12, textAlign: "left", writingDirection: "ltr" },
  button: { borderRadius: 14, minHeight: 48, paddingVertical: 12, paddingHorizontal: 16,
    justifyContent: "center", alignItems: "center", borderWidth: 1, borderColor: "#46576a" },
  buttonText: { color: palette.ink, fontSize: 16, fontWeight: "600", textAlign: "center" },
  primary: { backgroundColor: palette.green, borderColor: palette.green },
  dark: { color: palette.background },
  disabled: { opacity: 0.56 },
  pressed: { opacity: 0.75 },
  selection: { borderRadius: 12, backgroundColor: palette.soft, padding: 14 },
  good: { color: palette.green },
  bad: { color: palette.red },
  warning: { color: palette.amber },
  banner: { backgroundColor: palette.panel, padding: 16, borderRadius: 14 },
});
