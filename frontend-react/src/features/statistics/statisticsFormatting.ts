import {compactEuro} from "../../format";
import {t} from "../../shared/i18n/catalog";
import {getIntlLocale, getLocale} from "../../shared/i18n/locale";
import type {Category} from "../../shared/model/categories";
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
  "--entity-2", "--entity-1", "--positive",
  // Alternate warm and cool hues, keeping similar blues and greens apart.
  ...[2, 1, 7, 4, 3, 9, 5, 6, 10, 8, 11, 12, 14, 13, 15, 16].map(n => `--stats-category-${String(n).padStart(2, "0")}`),
].map((token) => `var(${token})`);

const categorySlot = (id: number) => Math.abs(id - 1) % categoryPalette.length;

export const shortMonthLabel = (value: string) => {
  if (!value) return "";
  return statFormatters().shortMonth.format(new Date(`${value.slice(0, 7)}-01T00:00:00`)).replace(".", "");
};

export const shortDayLabel = (value: string) => {
  if (!value) return "";
  return statFormatters().day.format(new Date(`${value}T00:00:00`)).replace(".", "");
};

export const formatPercent = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return t("common.unavailable");
  return `${statFormatters().percent.format(value)}${getLocale() === "en" ? "" : " "}%`;
};

export const formatPercentagePoints = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return t("dashboard.noComparableBase");
  const sign = value > 0 ? "+" : "";
  return `${sign}${statFormatters().percent.format(value)} pp`;
};

type CategoryColorItem = Pick<StatisticsCategoryFamily, "family_id">;
export type StatisticsCategoryColorMap = ReadonlyMap<number, string>;

// Resolve palette collisions against the whole catalogue. Sorting by immutable
// ID keeps report order, display names and user-defined sorting out of the key.
export const categoryChartColorMap = (catalogue: readonly Pick<Category, "id" | "parent_id">[] = []): StatisticsCategoryColorMap => {
  const colors = new Map<number, string>();
  const used = new Set<number>();
  const families = catalogue.filter(item => item.parent_id === null).sort((a, b) => a.id - b.id);
  for (const {id} of families) {
    if (used.size === categoryPalette.length) used.clear();
    let slot = categorySlot(id);
    while (used.has(slot)) slot = (slot + 1) % categoryPalette.length;
    colors.set(id, categoryPalette[slot]);
    used.add(slot);
  }
  return colors;
};

export const categoryChartColor = ({family_id: id}: CategoryColorItem, colors?: StatisticsCategoryColorMap) => {
  if (id === null) return "var(--entity-8)";
  return colors?.get(id) ?? categoryPalette[categorySlot(id)];
};

export const categoryChartColors = (items: CategoryColorItem[], colors?: StatisticsCategoryColorMap) =>
  items.map((item) => categoryChartColor(item, colors));

export const signedCompactEuro = (value: number) => `${value > 0 ? "+" : ""}${compactEuro(value)}`;
