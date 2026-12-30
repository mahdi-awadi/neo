import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, StyleSheet, Text, View } from "react-native";
import { getLocales } from "expo-localization";
import * as Network from "expo-network";
import * as Capture from "expo-screen-capture";
import { StatusBar } from "expo-status-bar";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { language } from "./src/language";
import { device } from "./src/device";
import { Phone } from "./src/phone";
import { inboxLink } from "./src/privacy";
import { CompanionScreen } from "./src/CompanionScreen";

const i18n = language(getLocales()[0].languageCode ?? "en");
const connected = (network: Network.NetworkState) => network.isConnected === true && network.isInternetReachable !== false;

export default function App() {
  const [phone] = useState(() => new Phone(device(i18n)));
  const state = useSyncExternalStore(phone.subscribe, phone.state);
  const [now, setNow] = useState(Date.now);
  const [privacy, setPrivacy] = useState<"checking" | "protected" | "failed">("checking");
  const [active, setActive] = useState(false);
  useEffect(() => {
    let mounted = true;
    let ready = false;
    let epoch = 0;
    async function change(status: string) {
      const generation = ++epoch;
      setActive(false);
      if (status === "background") phone.suspend();
      if (status !== "active" || !ready) return;
      const online = await Network.getNetworkStateAsync().then(connected, () => false);
      if (!mounted || generation !== epoch) return;
      await phone.checkExpiry();
      if (!mounted || generation !== epoch) return;
      setNow(Date.now());
      setActive(true);
      await phone.resume(online);
    }
    const appState = AppState.addEventListener("change", status => { void change(status); });
    const network = Network.addNetworkStateListener(status => { void phone.network(connected(status)); });
    const link = Linking.addEventListener("url", event => {
      // The cold start route is already the inbox. Never bind a link to a server or action.
      if (AppState.currentState === "active" && inboxLink(event.url) && !phone.state().busy) void phone.refresh();
    });
    void (async () => {
      try {
        await Capture.preventScreenCaptureAsync();
        if (Platform.OS === "ios") await Capture.enableAppSwitcherProtectionAsync(1);
      } catch {
        if (mounted) setPrivacy("failed");
        return;
      }
      if (!mounted) return;
      ready = true;
      setPrivacy("protected");
      await change(AppState.currentState ?? "background");
    })();
    return () => {
      mounted = false;
      appState.remove();
      network.remove();
      link.remove();
      phone.suspend();
    };
  }, [phone]);

  useEffect(() => {
    if (!active || !state.paired) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      void phone.checkExpiry();
    }, 1000);
    return () => clearInterval(timer);
  }, [active, state.paired, phone]);

  return <I18nextProvider i18n={i18n}>
    <SafeAreaProvider>
      <StatusBar style="light" />
      <SafeAreaView style={styles.page}>
        {privacy === "failed"
          ? <View style={styles.message}><Text accessibilityRole="alert" style={styles.text}>{i18n.t("protection")}</Text></View>
          : <CompanionScreen phone={phone} state={state} active={privacy === "protected" && active} now={now} />}
      </SafeAreaView>
    </SafeAreaProvider>
  </I18nextProvider>;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#080b10" },
  message: { flex: 1, padding: 24, justifyContent: "center" },
  text: { color: "#f4f7f9", fontSize: 18 },
});
