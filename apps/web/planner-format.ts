import type { PlannerMoney } from "../../src/engine/planner-types";

export function plannerFormats(lang: string) {
  const numberingSystem = lang === "ar" ? "arab" : undefined;
  const number = new Intl.NumberFormat(lang, { numberingSystem });
  const decimal = new Intl.NumberFormat(lang, { maximumFractionDigits: 2, numberingSystem });
  const percentage = new Intl.NumberFormat(lang, { style: "percent", maximumFractionDigits: 2, numberingSystem });
  const calendar = new Intl.DateTimeFormat(lang, { dateStyle: "medium", calendar: "gregory", numberingSystem, timeZone: "UTC" });
  const timestamp = new Intl.DateTimeFormat(lang, {
    dateStyle: "medium", timeStyle: "short", calendar: "gregory", numberingSystem, timeZone: "UTC",
  });
  const money = ({ currency, minor, exponent }: PlannerMoney) => {
    const absolute = Math.abs(minor);
    const digits = String(absolute).padStart(exponent + 1, "0");
    const whole = exponent ? digits.slice(0, -exponent) : digits;
    const fraction = exponent ? digits.slice(-exponent) : "";
    const localized = fraction.split("").map(digit => number.format(Number(digit))).join("");
    const formatter = new Intl.NumberFormat(lang, {
      style: "currency", currency, numberingSystem, minimumFractionDigits: exponent, maximumFractionDigits: exponent,
    });
    const sign = minor < 0 ? -1 : 1;
    const integer = Number(whole) * sign;
    return formatter.formatToParts(integer).map(part => part.type === "fraction" ? localized : part.value).join("");
  };
  return {
    money, percent: (value: number) => percentage.format(value / 100), number: (value: number) => number.format(value), decimal: (value: number) => decimal.format(value),
    day: (value: string | number) => calendar.format(typeof value === "number" ? value : Date.parse(value)),
    at: (value: number) => timestamp.format(value),
  };
}
export type PlannerFormats = ReturnType<typeof plannerFormats>;

export function plannerDecimal(value: FormDataEntryValue | null) {
  return typeof value === "string" ? value.trim().replace(/[٠-٩۰-۹]/g,
    digit => String(digit.charCodeAt(0) - (digit <= "٩" ? 0x660 : 0x6f0))).replace("٫", ".") : "";
}
