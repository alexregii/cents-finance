import {describe, expect, it} from "vitest";
import {compactEuro, currency, dateInputValue, displayEuro, euro, euroAxisNumber, formatDate, formatDateTimeShort, parseMoneyInput, setPrivacyMode} from "../format";
import {formatMonthTitle} from "../ui/formatMonthTitle";

describe("format helpers", () => {
  it("formats euro/compact/redacted amounts, localized money inputs, dates, and Spanish month titles", () => {
    setPrivacyMode(false);
    expect(euro(1234.5)).toContain("1234,50");
    const compact = new Intl.NumberFormat("es-ES", {notation: "compact", compactDisplay: "short", maximumFractionDigits: 0});
    expect(compactEuro(1200)).toBe(compact.format(1200) + " €");

    setPrivacyMode(true);
    expect(euro(1234.5)).toBe("•••• €");
    expect(compactEuro(1234.5)).toBe("•••• €");
    expect(currency(1234.5, "USD")).toBe("•••• USD");
    expect(euroAxisNumber(1234.5)).toBe("••••");
    expect(displayEuro(1234.5, false)).toContain("1234,50");
    expect(displayEuro(1234.5, true)).toBe("••••••");
    setPrivacyMode(false);

    for (const [raw, expected] of [
      ["12,50", 12.5],
      ["12.50", 12.5],
      ["1.234,56", 1234.56],
    ] as const) {
      expect(parseMoneyInput(raw)).toBe(expected);
    }

    for (const raw of ["", "abc", "12,50,00"]) {
      expect(parseMoneyInput(raw)).toBeNull();
    }

    // Pacific/Apia skipped this local day. A ledger date still denotes the written day.
    expect(formatDate("2011-12-30")).toBe("30/12/2011");
    expect(formatDate("2026-06-30")).toBe("30/06/2026");
    const timestamp = "2026-06-30T12:00:00+02:00";
    const value = new Date(timestamp);
    expect(formatDate(timestamp)).toBe(value.toLocaleDateString("es-ES", {day: "2-digit", month: "2-digit", year: "numeric"}));
    expect(formatDate("not-a-date")).toBe("Fecha no disponible");

    const expected = new Intl.DateTimeFormat("es-ES", {dateStyle: "short", timeStyle: "short"}).format(value);
    expect(formatDateTimeShort(value)).toBe(expected);
    expect(dateInputValue(new Date(2026, 0, 2, 23, 59))).toBe("2026-01-02");
    expect(formatMonthTitle(new Date(2026, 8, 1, 12))).toBe("Septiembre de 2026");
  });
});
