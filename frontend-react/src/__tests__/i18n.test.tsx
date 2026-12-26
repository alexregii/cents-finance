import {fireEvent, render, screen, waitFor} from "@testing-library/react";
import {AG_CHARTS_LOCALE_DE_DE, AG_CHARTS_LOCALE_EN_US, AG_CHARTS_LOCALE_ES_ES, AG_CHARTS_LOCALE_FR_FR} from "ag-charts-locale";
import {act} from "react";
import {describe, expect, it, vi} from "vitest";
import {compactEuro, euro, formatDate, formatDateTimeShort, formatMonth, parseMoneyInput} from "../format";
import {annualDueDate} from "../features/planning/planningDates";
import {agChartLocaleText} from "../features/statistics/charts/engines/ag/agChartSetup";
import {getCatalog, loadCatalog, t, useI18n} from "../shared/i18n/catalog";
import {LanguageSelector} from "../shared/i18n/LanguageSelector";
import {de} from "../shared/i18n/de";
import {fr} from "../shared/i18n/fr";
import {uiMessages} from "../ui/foundations/messages";
import {formatPercent, formatPercentagePoints} from "../features/statistics/statisticsFormatting";
import {en} from "../shared/i18n/en";
import {es} from "../shared/i18n/es";
import {
  detectBrowserLocale,
  getLocale,
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  setLocale,
  subscribeLocale,
} from "../shared/i18n/locale";
import {getUiLocale, subscribeUiLocale, transactionNoun, uiText} from "../ui/foundations/locale";
import {LedgerPagination} from "../ui/finance/LedgerPagination";

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
}

describe("i18n catalogs and locale behavior", () => {
  it.each(["es", "en", "fr", "de"] as const)("checks messages, placeholders and UI labels in %s", async (locale) => {
    const translations = {es, en, fr, de}[locale];
    await loadCatalog(locale);
    expect(getCatalog(locale)).toBe(translations);
    expect(Object.keys(translations).sort()).toEqual(Object.keys(es).sort());
    for (const key of Object.keys(es) as Array<keyof typeof es>) {
      const value = translations[key];
      expect(value.trim().length, key).toBeGreaterThan(0);
      expect(placeholders(value), key).toEqual(placeholders(es[key]));
    }
    for (const [key, values] of Object.entries(uiMessages)) {
      expect(values[locale].trim().length, key).toBeGreaterThan(0);
      expect(placeholders(values[locale]), key).toEqual(placeholders(values.es));
    }
  });

  it.each([
    {locale: "fr", label: "Français", date: "15/10/2026", month: "janvier 2026", never: "Jamais", amount: "1\u202f234,56", single: "opération", many: "opérations", chart: AG_CHARTS_LOCALE_FR_FR},
    {locale: "de", label: "Deutsch", date: "15.10.2026", month: "Januar 2026", never: "Nie", amount: "1.234,56", single: "Buchung", many: "Buchungen", chart: AG_CHARTS_LOCALE_DE_DE},
  ] as const)("changes the whole UI, dates, number formats and mobile shortcuts to $label", async ({locale, label, date, month, never, amount, single, many, chart}) => {
    const link = document.createElement("link");
    link.rel = "manifest";
    document.head.append(link);
    const changed = vi.fn();
    try {
      render(<LanguageSelector onChange={changed} />);
      const button = screen.getByRole("button", {name: label});
      expect(button).toHaveAttribute("lang", locale);
      fireEvent.click(button);
      await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "true"));
      expect(changed).toHaveBeenCalledWith(true);
      expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe(locale);
      expect(document.documentElement.lang).toBe(locale);
      expect(link.getAttribute("href")).toBe("/manifest." + locale + ".webmanifest");
      expect(screen.getByRole("group", {name: t("language.label")})).toBeVisible();
      expect(formatDate("2026-10-15")).toBe(date);
      expect(formatDate("")).toBe(never);
      expect(formatMonth("2026-01-01")).toBe(month);
      expect(euro(1234.56)).toContain(amount);
      expect(parseMoneyInput(amount)).toBe(1234.56);
      expect(formatPercent(12.5)).toBe("12,5 %");
      expect(formatPercentagePoints(null)).toBe(t("dashboard.noComparableBase"));
      expect(agChartLocaleText(locale)).toBe(chart);
      expect(transactionNoun(1, locale)).toBe(single);
      expect(transactionNoun(2, locale)).toBe(many);
      expect(uiText("removePeriod", locale, {from: "01", to: "31"})).toMatch(/01.*31/);
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
      link.remove();
    }
  });

  it("keeps the most recent selection if an earlier language is still loading", async () => {
    const changed = vi.fn();
    render(<LanguageSelector onChange={changed} />);
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", {name: "Deutsch"}));
        fireEvent.click(screen.getByRole("button", {name: "English"}));
        await loadCatalog("de");
      });
      expect(getLocale()).toBe("en");
      expect(changed).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it("switches the mobile shortcuts and annual payment date with the UI language", () => {
    const link = document.createElement("link");
    link.rel = "manifest";
    document.head.append(link);
    const observed: string[][] = [];
    const stopUi = subscribeUiLocale(() => observed.push([
      getLocale(), document.documentElement.lang, link.getAttribute("href") ?? "", formatDate("2026-10-15"), euro(12.5),
    ]));
    const notify = vi.fn();
    const stopApp = subscribeLocale(notify);
    const annual = {start_date: "2026-06-01", day_of_month: 31};
    try {
      expect(setLocale("en", {storage: null})).toBe(false);
      link.removeAttribute("href");
      document.documentElement.lang = "es";
      setLocale("en", {persist: false});
      expect(document.documentElement.lang).toBe("en");
      expect(link.getAttribute("href")).toBe("/manifest.webmanifest");
      expect(annualDueDate(annual)).toBe("June 30");
      setLocale("es", {persist: false});
      expect(link.getAttribute("href")).toBe("/manifest.es.webmanifest");
      expect(annualDueDate(annual)).toBe("30 de junio");
      expect(observed).toEqual([
        ["en", "en", "/manifest.webmanifest", "10/15/2026", expect.stringContaining("12.50")],
        ["es", "es", "/manifest.es.webmanifest", "15/10/2026", expect.stringContaining("12,50")],
      ]);
      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      stopUi();
      stopApp();
      link.remove();
    }
  });

  it("uses the first supported browser language and otherwise defaults to English", () => {
    expect(detectBrowserLocale({languages: ["en-US"]})).toBe("en");
    expect(detectBrowserLocale({languages: ["fr-FR"]})).toBe("fr");
    expect(detectBrowserLocale({languages: ["es-ES"]})).toBe("es");
    expect(detectBrowserLocale({languages: ["es-MX", "en-US"]})).toBe("es");
    expect(detectBrowserLocale({languages: ["en-US", "es-ES"]})).toBe("en");
    expect(detectBrowserLocale({language: "es"})).toBe("es");
    expect(detectBrowserLocale({language: "de-DE"})).toBe("de");
    expect(detectBrowserLocale({languages: ["it", "FR-ca", "es"]})).toBe("fr");
    expect(detectBrowserLocale({languages: ["esoteric", "de-AT"]})).toBe("de");
    expect(detectBrowserLocale({language: "frantic"})).toBe("en");
    expect(detectBrowserLocale({language: "pt-BR"})).toBe("en");
    expect(detectBrowserLocale({})).toBe("en");
    vi.stubGlobal("navigator", undefined);
    try {
      expect(detectBrowserLocale()).toBe("en");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prioritizes stored preference over browser language and handles storage errors", () => {
    const storage = createMemoryStorage({[LOCALE_STORAGE_KEY]: "en"});
    expect(resolveInitialLocale(storage, {languages: ["es-ES"]})).toBe("en");
    expect(resolveInitialLocale(createMemoryStorage({[LOCALE_STORAGE_KEY]: "fr"}), {languages: ["es-ES"]})).toBe("fr");
    expect(resolveInitialLocale(createMemoryStorage({[LOCALE_STORAGE_KEY]: "it"}), {languages: ["de-CH"]})).toBe("de");
    expect(resolveInitialLocale(createMemoryStorage(), {languages: ["fr-FR"]})).toBe("fr");

    const throwing = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    };
    expect(resolveInitialLocale(throwing, {languages: ["es-AR"]})).toBe("es");
    expect(setLocale("en", {storage: throwing})).toBe(false);
    expect(getLocale()).toBe("en");
    expect(getUiLocale()).toBe("en");
    expect(document.documentElement.lang).toBe("en");
  });

  it("formats currency, dates, and parses money inputs according to active locale", () => {
    setLocale("es", {persist: false});
    const instant = new Date("2026-10-15T14:30:00Z");
    const short = {dateStyle: "short", timeStyle: "short"} as const;
    expect(euro(1234.56)).toContain("1234,56");
    expect(formatDate("2026-10-15")).toBe("15/10/2026");
    expect(formatMonth("2026-01-01")).toBe("enero de 2026");
    expect(formatDateTimeShort(instant)).toBe(instant.toLocaleString("es-ES", short));
    expect(parseMoneyInput("1.234,56")).toBe(1234.56);
    expect(parseMoneyInput("1,234.56")).toBe(1234.56);
    expect(agChartLocaleText("es")).toBe(AG_CHARTS_LOCALE_ES_ES);

    setLocale("en", {persist: false});
    expect(euro(1234.56)).toContain("1,234.56");
    expect(compactEuro(1500)).toBe("2K €");
    expect(formatDate("2026-10-15")).toBe("10/15/2026");
    expect(formatMonth("2026-01-01")).toBe("January 2026");
    expect(formatDateTimeShort(instant)).toBe(instant.toLocaleString("en-US", short));
    expect(parseMoneyInput("1,234.56")).toBe(1234.56);
    expect(parseMoneyInput("1.234,56")).toBe(1234.56);
    expect(agChartLocaleText("en")).toBe(AG_CHARTS_LOCALE_EN_US);
  });

  it("updates the app and pagination together when the language changes", () => {
    function Title() {
      const {t} = useI18n();
      return <h1>{t("nav.transactions")}</h1>;
    }
    render(<>
      <Title />
      <LedgerPagination
        page={1}
        numPages={3}
        itemFrom={1}
        itemTo={25}
        totalItems={70}
        hasPrevious={false}
        hasNext
        onPrevious={() => undefined}
        onNext={() => undefined}
        onPageChange={() => undefined}
      />
    </>);
    expect(screen.getByRole("heading", {name: "Movimientos"})).toBeVisible();
    expect(screen.getByRole("navigation", {name: "Páginas de movimientos"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Página siguiente"})).toBeInTheDocument();

    act(() => { setLocale("en", {persist: false}); });
    expect(screen.getByRole("heading", {name: "Transactions"})).toBeVisible();
    expect(screen.getByRole("navigation", {name: "Transaction pages"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Next page"})).toBeInTheDocument();
  });
});
