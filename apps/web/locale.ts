import en from "./en.json";
import ar from "./ar.json";

export const lang = document.documentElement.lang === "ar" ? "ar" : "en";
export const t: typeof en = lang === "ar" ? ar : en;
export const time = (at: number) => new Date(at).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
export const stamp = (at: number) => new Date(at).toLocaleString(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
