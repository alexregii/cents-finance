import "./offscreen-canvas-polyfill";
import {
  DonutSeriesModule,
  LocaleModule,
  ModuleRegistry,
  PolarChartModule,
} from "ag-charts-community";
import {AG_CHARTS_LOCALE_EN_US, AG_CHARTS_LOCALE_ES_ES} from "ag-charts-locale";
import {getLocale, type AppLocale} from "../../../../../shared/i18n/locale";

export {AgCharts} from "ag-charts-react";

ModuleRegistry.registerModules([
  LocaleModule,
  PolarChartModule,
  DonutSeriesModule,
]);

export function agChartLocaleText(locale: AppLocale = getLocale()) {
  return locale === "en" ? AG_CHARTS_LOCALE_EN_US : AG_CHARTS_LOCALE_ES_ES;
}

export function agChartLocale(locale: AppLocale = getLocale()) {
  return {localeText: agChartLocaleText(locale)};
}

export const agChartDefaults = {
  minHeight: 0,
  minWidth: 0,
  background: {visible: false},
  locale: {localeText: AG_CHARTS_LOCALE_ES_ES},
  animation: {enabled: false},
  highlight: {enabled: true},
  keyboard: {enabled: true, tabIndex: 0},
  legend: {enabled: false},
  touch: {dragAction: "none"},
} as const;

export const agChartStyle = {width: "100%", height: "100%"};
