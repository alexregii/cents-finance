import {getUiIntlLocale as getIntlLocale, uiText} from "./ui/foundations/locale";

export const euroNumberFormat = {
  style: "currency",
  currency: "EUR",
  maximumFractionDigits: 2,
} satisfies Intl.NumberFormatOptions;

export const compactEuroNumberFormat = {
  maximumFractionDigits: 0,
  notation: "compact",
  compactDisplay: "short",
} satisfies Intl.NumberFormatOptions;

const dateFields = {day: "2-digit", month: "2-digit", year: "numeric"} as const;

type LocaleFormatters = {
  euro: Intl.NumberFormat;
  compactEuro: Intl.NumberFormat;
  axisNumber: Intl.NumberFormat;
  date: Intl.DateTimeFormat;
  civilDate: Intl.DateTimeFormat;
  month: Intl.DateTimeFormat;
  shortDateTime: Intl.DateTimeFormat;
  ledgerTime?: Intl.DateTimeFormat;
  dateTime: Intl.DateTimeFormat;
};

const formatterCache = new Map<string, LocaleFormatters>();

function formatters(): LocaleFormatters {
  const intl = getIntlLocale();
  let cached = formatterCache.get(intl);
  if (!cached) {
    cached = {
      euro: new Intl.NumberFormat(intl, euroNumberFormat),
      compactEuro: new Intl.NumberFormat(intl, compactEuroNumberFormat),
      // An axis needs distinct adjacent labels, even when every tick rounds to the same thousand.
      axisNumber: new Intl.NumberFormat(intl, {maximumFractionDigits: 4}),
      date: new Intl.DateTimeFormat(intl, dateFields),
      civilDate: new Intl.DateTimeFormat(intl, {...dateFields, timeZone: "UTC"}),
      month: new Intl.DateTimeFormat(intl, {month: "long", year: "numeric"}),
      shortDateTime: new Intl.DateTimeFormat(intl, {dateStyle: "short", timeStyle: "short"}),
      dateTime: new Intl.DateTimeFormat(intl, {dateStyle: "short", timeStyle: "medium"}),
    };
    formatterCache.set(intl, cached);
  }
  return cached;
}

const visibleEuro = (value: number) => formatters().euro.format(value);

let privacyMode = false;

export const areAmountsPrivate = () => privacyMode;

export const setPrivacyMode = (enabled: boolean) => {
  privacyMode = enabled;
};

const redactMoney = (formatted: string, currency = "€") => areAmountsPrivate() ? `•••• ${currency}` : formatted;

export const euro = (value: number) => redactMoney(visibleEuro(value));
export const euroSuffix = " €";
export const maskedEuro = `••••${euroSuffix}`;
/** Shared visible-money formatter for surfaces that receive privacy explicitly. */
export const displayEuro = (value: number, privateAmounts: boolean) => privateAmounts ? "••••••" : visibleEuro(value);
/** File totals can exceed Number.MAX_SAFE_INTEGER even when each entry fits. */
export function displayEuroCents(cents: bigint, privateAmounts: boolean) {
  if (privateAmounts || areAmountsPrivate()) return maskedEuro;
  if (cents > -100n && cents < 100n) return visibleEuro(Number(cents) / 100);
  const fraction = String((cents < 0n ? -cents : cents) % 100n).padStart(2, "0");
  return formatters().euro.formatToParts(cents / 100n).map(p => p.type === "fraction" ? fraction : p.value).join("");
}

export const parseMoneyInput = (raw: string): number | null => {
  const value = raw.trim().replace(/\s/g, "");
  if (!value) return null;
  let normalized = value;
  const lastComma = value.lastIndexOf(",");
  const lastDot = value.lastIndexOf(".");
  if (lastComma !== -1 && lastDot !== -1) {
    normalized = lastComma > lastDot
      ? value.replace(/\./g, "").replace(",", ".")
      : value.replace(/,/g, "");
  } else if (lastComma !== -1) {
    normalized = value.replace(/\./g, "").replace(",", ".");
  }
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};
export const displayCompactEuro = (value: number) => formatters().compactEuro.format(value) + euroSuffix;
export const compactEuro = (value: number) => redactMoney(displayCompactEuro(value));
export const euroAxisNumber = (value: number) => redactMoney(formatters().axisNumber.format(value), "").trim();
export const currency = (value: number, currencyCode: string, options: Intl.NumberFormatOptions = {}) => redactMoney(
  new Intl.NumberFormat(getIntlLocale(), {style: "currency", currency: currencyCode, ...options}).format(value),
  currencyCode === "EUR" ? "€" : currencyCode,
);

export const formatDate = (value: string) => {
  if (!value) return uiText("never");
  const timestamp = value.includes("T");
  const date = new Date(timestamp ? value : `${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return uiText("dateUnavailable");
  const cached = formatters();
  return (timestamp ? cached.date : cached.civilDate).format(date);
};

export const formatMonth = (value: string) => {
  if (!value) return "";
  const date = new Date(value.includes("T") ? value : `${value}T00:00:00`);
  return Number.isFinite(date.getTime())
    ? formatters().month.format(date)
    : uiText("periodUnavailable");
};

export const formatDateTimeShort = (value: Date) => formatters().shortDateTime.format(value);
export const formatDateTime = (value: Date) => formatters().dateTime.format(value);

export const dateInputValue = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

// New entries and relative reporting periods share the ledger's calendar when travelling.
export function supportedTimeZone(timeZone?: string | null) {
  if (timeZone) {
    try {
      new Intl.DateTimeFormat("en", {timeZone});
      return timeZone;
    } catch { /* Older browsers can lack a newer IANA zone. */ }
  }
  return "Europe/Madrid";
}

let ledgerCalendar = new Intl.DateTimeFormat("sv-SE", {timeZone: supportedTimeZone()});
export function formatBankTime(value: string) {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return "";
  const time = formatters().ledgerTime ??= new Intl.DateTimeFormat(getIntlLocale(), {
    timeZone: ledgerCalendar.resolvedOptions().timeZone, dateStyle: "short", timeStyle: "short",
  });
  return time.format(instant);
}
export function setLedgerTimeZone(timeZone?: string | null) {
  ledgerCalendar = new Intl.DateTimeFormat("sv-SE", {timeZone: supportedTimeZone(timeZone)});
  for (const cached of formatterCache.values()) cached.ledgerTime = undefined;
}
export const ledgerDate = (date = new Date()) => ledgerCalendar.format(date);
export const todayInputValue = () => ledgerDate();
export const ledgerMonth = (date?: Date) => ledgerDate(date).slice(0, 7);
