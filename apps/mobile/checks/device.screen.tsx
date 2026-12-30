import * as Local from "expo-local-authentication";
import * as Secure from "expo-secure-store";
import { AppState } from "react-native";
import { device } from "../src/device";
import { language } from "../src/language";

jest.mock("expo/fetch", () => ({ fetch: jest.fn() }));
jest.mock("expo-secure-store", () => ({
  WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 6,
  setItemAsync: jest.fn(), getItemAsync: jest.fn(), deleteItemAsync: jest.fn(),
}));
jest.mock("expo-local-authentication", () => ({
  SecurityLevel: { NONE: 0, BIOMETRIC_STRONG: 3 },
  getEnrolledLevelAsync: jest.fn(), authenticateAsync: jest.fn(),
}));

afterEach(() => jest.clearAllMocks());

test("secure store uses a single device-only key for each operation and propagates failures", async () => {
  const { store } = device(language("en"));
  const key = "neo.companion.session.v1";
  const options = { keychainAccessible: Secure.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY, keychainService: key };
  await store.set("synthetic");
  await store.get();
  await store.remove();
  expect(Secure.setItemAsync).toHaveBeenCalledWith(key, "synthetic", options);
  expect(Secure.getItemAsync).toHaveBeenCalledWith(key, options);
  expect(Secure.deleteItemAsync).toHaveBeenCalledWith(key, options);
  jest.mocked(Secure.setItemAsync).mockRejectedValueOnce(new Error("no secure storage"));
  await expect(store.set("synthetic")).rejects.toThrow("no secure storage");
});

test("require an active device, configured unlock and successful prompt before answering", async () => {
  const i18n = language("ar");
  const d = device(i18n);
  const original = AppState.currentState;
  try {
    AppState.currentState = "background";
    expect(await d.authenticate()).toBe(false);
    expect(Local.getEnrolledLevelAsync).not.toHaveBeenCalled();
    AppState.currentState = "active";
    jest.mocked(Local.getEnrolledLevelAsync).mockResolvedValueOnce(Local.SecurityLevel.NONE);
    expect(await d.authenticate()).toBe(false);
    expect(Local.authenticateAsync).not.toHaveBeenCalled();
    jest.mocked(Local.getEnrolledLevelAsync).mockResolvedValue(Local.SecurityLevel.BIOMETRIC_STRONG);
    jest.mocked(Local.authenticateAsync).mockRejectedValueOnce(new Error("native module unavailable"))
      .mockResolvedValueOnce({ success: false, error: "user_cancel" })
      .mockResolvedValueOnce({ success: true });
    expect(await d.authenticate()).toBe(false);
    expect(await d.authenticate()).toBe(false);
    expect(await d.authenticate()).toBe(true);
    expect(Local.authenticateAsync).toHaveBeenCalledWith(expect.objectContaining({
      promptMessage: i18n.t("review.auth"), biometricsSecurityLevel: "strong", requireConfirmation: true,
    }));
  } finally { AppState.currentState = original; }
});
