import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en/mobile.json";
import ar from "./locales/ar/mobile.json";

export function language(locale: string) {
  const instance = createInstance();
  void instance.use(initReactI18next).init({
    lng: locale === "ar" ? "ar" : "en", fallbackLng: "en", defaultNS: "mobile",
    resources: { en: { mobile: en }, ar: { mobile: ar } },
    initAsync: false, interpolation: { escapeValue: false },
  });
  return instance;
}
