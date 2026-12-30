import * as LocalAuthentication from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import { fetch } from "expo/fetch";
import { AppState } from "react-native";
import type { i18n } from "i18next";
import type { Device } from "./phone";

const key = "neo.companion.session.v1";
const storeOptions = {
  keychainService: key,
  keychainAccessible: SecureStore.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY,
};

export function device(i18n: i18n): Device {
  return {
    now: Date.now,
    fetch: (url, { method, headers, body, signal, redirect, credentials }) =>
      fetch(url, { method, headers, body, signal, redirect, credentials }),
    store: {
      get: () => SecureStore.getItemAsync(key, storeOptions),
      set: value => SecureStore.setItemAsync(key, value, storeOptions),
      remove: () => SecureStore.deleteItemAsync(key, storeOptions),
    },
    async authenticate() {
      try {
        if (AppState.currentState !== "active") return false;
        const level = await LocalAuthentication.getEnrolledLevelAsync();
        if (level === LocalAuthentication.SecurityLevel.NONE) return false;
        const result = await LocalAuthentication.authenticateAsync({
          promptMessage: i18n.t("review.auth"),
          cancelLabel: i18n.t("review.cancel"),
          biometricsSecurityLevel: "strong",
          requireConfirmation: true,
        });
        if (!result.success) return false;
        // The system prompt can briefly make an iOS application inactive.
        for (let i = 0; i < 10 && AppState.currentState !== "active"; i++) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return AppState.currentState === "active";
      } catch { return false; }
    },
  };
}
