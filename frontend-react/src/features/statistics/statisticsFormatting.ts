import {compactEuro, euroAxisNumber} from "../../format";
import {getIntlLocale, getLocale} from "../../shared/i18n/locale";
import type {StatisticsCategoryFamily} from "./types";

const formatCache = new Map<string, {
  shortMonth: Intl.DateTimeFormat;
  day: Intl.DateTimeFormat;
  percent: Intl.NumberFormat;
}>();

function statFormatters() {
  const intl = getIntlLocale();
  let cached = formatCache.get(intl);
  if (!cached) {
    cached = {
      shortMonth: new Intl.DateTimeFormat(intl, {month: "short", year: "2-digit"}),
      day: new Intl.DateTimeFormat(intl, {day: "2-digit", month: "short"}),
      percent: new Intl.NumberFormat(intl, {maximumFractionDigits: 1}),
    };
    formatCache.set(intl, cached);
  }
  return cached;
}

const categoryPalette = [
  "--accent", "--entity-3", "--entity-6", "--entity-4", "--entity-7", "--entity-5",
  "--entity-2", "--entity-8", "--entity-1", "--positive",
  ...Array.from({length: 16}, (_, index) => `--stats-category-${String(index + 1).padStart(2, "0")}`),
].map((token) => `var(${token})`);

export const categoryColorAt = (index: number) => categoryPalette[index % categoryPalette.length];

export const shortMonthLabel = (value: string) => {
  if (!value) return "";
  return statFormatters().shortMonth.format(new Date(`${value.slice(0, 7)}-01T00:00:00`)).replace(".", "");
};

export const shortDayLabel = (value: string) => {
  if (!value) return "";
  return statFormatters().day.format(new Date(`${value}T00:00:00`)).replace(".", "");
};

export const formatPercent = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return getLocale() === "en" ? "Unavailable" : "No disponible";
  return `${statFormatters().percent.format(value)}${getLocale() === "es" ? " " : ""}%`;
};

export const formatPercentagePoints = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return getLocale() === "en" ? "No comparable baseline" : "Sin base comparable";
  const sign = value > 0 ? "+" : "";
  return `${sign}${statFormatters().percent.format(value)} pp`;
};

type CategoryColorItem = Pick<StatisticsCategoryFamily, "family_id" | "family_name">;
export type StatisticsCategoryColorMap = ReadonlyMap<string, string>;

const categoryColorKey = (item: CategoryColorItem) => item.family_id === null
  ? `name:${item.family_name}`
  : `id:${item.family_id}`;

const stableHash = (value: string) => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
};

export const categoryChartColorMap = (items: CategoryColorItem[]): StatisticsCategoryColorMap => {
  const colors = new Map<string, string>();
  for (const item of items) {
    const key = categoryColorKey(item);
    if (!colors.has(key)) colors.set(key, categoryColorAt(colors.size));
  }
  return colors;
};

export const categoryChartColor = (item: CategoryColorItem, colors?: StatisticsCategoryColorMap) => {
  const key = categoryColorKey(item);
  return colors?.get(key) ?? categoryColorAt(stableHash(key));
};

export const categoryChartColors = (items: CategoryColorItem[], colors?: StatisticsCategoryColorMap) =>
  items.map((item) => categoryChartColor(item, colors));

export const chartTickValue = (value: number) => euroAxisNumber(value);

export const signedCompactEuro = (value: number) => `${value > 0 ? "+" : ""}${compactEuro(value)}`;
