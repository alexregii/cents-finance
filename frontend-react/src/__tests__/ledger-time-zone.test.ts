import {afterEach, describe, expect, it, vi} from "vitest";
import {defaultStatisticsRange} from "../features/statistics/statisticsRoute";
import {resolveSavedTransactionView} from "../features/transactions/savedTransactionViews";
import {emptyTransactionFilters} from "../features/transactions/transactionModel";
import {formatDate, ledgerDate, setLedgerTimeZone} from "../format";
import {validateStatisticsRange} from "../shared/api/statisticsRange";

describe("ledger time zone", () => {
  afterEach(() => {
    vi.useRealTimers();
    setLedgerTimeZone();
  });

  it("changes reports, month filters and the future-date cutoff at New York midnight", () => {
    vi.useFakeTimers();
    setLedgerTimeZone("America/New_York");
    const range = {from: "2026-12-31", to: "2027-01-01"};
    const view = {id: "month", name: "This month", filters: emptyTransactionFilters, dateMode: "current-month"} as const;
    vi.setSystemTime(new Date("2027-01-01T04:59:59Z"));
    expect(defaultStatisticsRange()).toEqual({from: "2026-10-01", to: "2026-12-31"});
    expect(resolveSavedTransactionView(view).month).toBe("2026-12");
    expect(validateStatisticsRange(range)).not.toBe("");

    vi.setSystemTime(new Date("2027-01-01T05:00:00Z"));
    expect(defaultStatisticsRange()).toEqual({from: "2026-11-01", to: "2027-01-01"});
    expect(resolveSavedTransactionView(view).month).toBe("2027-01");
    expect(validateStatisticsRange(range)).toBe("");
  });

  it.each([
    ["2026-03-08T05:00:00Z", 23, "2026-03-08", "2026-03-09"],
    ["2026-11-01T04:00:00Z", 25, "2026-11-01", "2026-11-02"],
  ] as const)("rolls over the ledger day starting at %s after %i hours", (start, hours, today, tomorrow) => {
    setLedgerTimeZone("America/New_York");
    const midnight = Date.parse(start) + hours * 3_600_000;
    expect(ledgerDate(new Date(midnight - 1))).toBe(today);
    expect(ledgerDate(new Date(midnight))).toBe(tomorrow);
  });

  it("keeps the bank booking date on the written day on both sides of the date line", () => {
    const now = new Date("2026-11-01T10:00:00Z");
    for (const [zone, today] of [
      ["Pacific/Pago_Pago", "2026-10-31"],
      ["Pacific/Kiritimati", "2026-11-02"],
    ]) {
      setLedgerTimeZone(zone);
      expect(ledgerDate(now)).toBe(today);
      expect(formatDate("2026-11-01")).toBe("01/11/2026");
    }
  });

  it("uses Madrid for absent or unsupported zones after switching ledgers", () => {
    for (const zone of [undefined, "Invalid/Zone"]) {
      setLedgerTimeZone("America/New_York");
      setLedgerTimeZone(zone);
      expect(ledgerDate(new Date("2026-12-31T23:00:00Z"))).toBe("2027-01-01");
      expect(ledgerDate(new Date("2026-06-30T22:00:00Z"))).toBe("2026-07-01");
    }
  });
});
