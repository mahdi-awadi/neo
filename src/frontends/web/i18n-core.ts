// One synchronous i18next setup for the server and the static browser
// scripts. Only the server imports all of the catalogues.
import i18next, { type i18n, type Resource } from "i18next";
import type { Lang } from "./langs";

export function initConsoleI18n(lang: Lang, resources: Resource): i18n {
  const inst = i18next.createInstance();
  void inst.init({
    lng: lang, fallbackLng: "en", ns: ["console"], defaultNS: "console", resources, initAsync: false, returnNull: false,
    // A missing key returns the key, which may carry a server value (`threads.state.<value>`): escape it.
    parseMissingKeyHandler: (key) => key.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!),
  });
  return inst;
}
