import {fireEvent, render, screen} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {TransferForm} from "../features/transactions/TransferForm";
import {emptyTransaction} from "../features/transactions/transactionModel";
import {setLedgerTimeZone} from "../format";
import {t} from "../shared/i18n/catalog";

describe("new transactions while travelling", () => {
  afterEach(() => {
    vi.useRealTimers();
    setLedgerTimeZone();
  });

  it("uses the ledger's calendar day for a manual movement", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T04:59:59Z"));
    setLedgerTimeZone("America/New_York");
    expect(emptyTransaction().date).toBe("2026-12-31");
    setLedgerTimeZone("Pacific/Auckland");
    expect(emptyTransaction().date).toBe("2027-01-01");
  });

  it("defaults a transfer to the same day and keeps an edited date across midnight", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T04:59:59Z"));
    setLedgerTimeZone("America/New_York");
    const form = () => <TransferForm accounts={[]} onCancel={vi.fn()} onSubmit={vi.fn()} />;
    const {rerender} = render(form());
    const date = screen.getByLabelText<HTMLInputElement>(t("tx.date"));
    expect(date.value).toBe("2026-12-31");
    fireEvent.change(date, {target: {value: "2026-12-20"}});
    vi.setSystemTime(new Date("2027-01-01T05:00:00Z"));
    rerender(form());
    expect(date.value).toBe("2026-12-20");
  });
});
