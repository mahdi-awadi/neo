// The server uses all languages. The versioned browser script gets the page's
// own catalogue from the same resources (ADR-0017 and ADR-0023).
import { initConsoleI18n } from "./i18n-core";
import en from "./locales/en/console.json";
import ar from "./locales/ar/console.json";
import type { Lang } from "./langs";

export { LANGS, isLang, type Lang } from "./langs";

/** The catalogues, keyed by language then namespace (i18next's resource shape). */
export const RESOURCES = { en: { console: en }, ar: { console: ar } } as const;

/** A ready instance for one language (synchronous: the catalogues are bundled, nothing is fetched).
 *  Interpolated values and missing keys are HTML-escaped — `t()` output goes into markup. */
export function createConsoleI18n(lang: Lang) {
  return initConsoleI18n(lang, RESOURCES);
}
