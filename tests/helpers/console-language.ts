import type { Page } from "playwright-core";

/** Use the operator's language switch. A still-visible English panel must
 * not satisfy a selector meant for the translated page. */
export async function switchToArabic(page: Page): Promise<void> {
  await page.locator("#lang").click();
  await page.locator('html[lang="ar"][dir="rtl"]').waitFor({ state: "attached", timeout: 10_000 });
}
