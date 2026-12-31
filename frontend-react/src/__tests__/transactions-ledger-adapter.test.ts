import {describe, expect, it} from "vitest";
import type {Transaction} from "../shared/model/transactions";
import {transactionToInput} from "../features/transactions/transactionModel";
import {toLedgerCapabilities} from "../features/transactions/ledgerAdapter";
import {toLedgerItem} from "../shared/adapters/transactionLedgerItem";

const account = {id: 7, name: "Cuenta principal", color: "#245"} as Transaction["account"];
const category = {id: 9, name: "Alimentación", display_name: "Alimentación", kind: "expense", color: "#678"} as NonNullable<Transaction["category"]>;
const baseTransaction = {
  id: 41,
  kind: "expense",
  kind_display: "Gasto",
  amount: 12.5,
  signed_amount: -12.5,
  date: "2026-09-08",
  description: "Compra semanal",
  notes: "interno",
  account,
  category,
  source: "manual",
  source_display: "Manual",
  refund_for_id: null,
  is_refund: false,
  is_transfer: false,
  tags: ["casa"],
  attachments: [],
} as unknown as Transaction;

const makeTransaction = (overrides: Partial<Transaction> = {}) => ({...baseTransaction, ...overrides});

describe("adapter de transacciones a Ledger UI", () => {
  it("recognizes activities before falling back to the health category", () => {
    const gym = {...category, display_name: "Salud · Gimnasio"};
    const icon = (description: string) => toLedgerItem(makeTransaction({description, category: gym})).illustration;
    expect(icon("Piscina")).toBe("pool");
    expect(icon("Clases de natación")).toBe("pool");
    expect(icon("Yoga")).toBe("yoga");
    expect(icon("Farmacia")).toBe("pill");
  });

  it("keeps cents in the editor and distinguishes a returned purchase from a shop", () => {
    expect(transactionToInput(makeTransaction()).amount).toBe("12.50");
    expect(toLedgerItem(makeTransaction()).illustration).toBe("shop");
    expect(toLedgerItem(makeTransaction({description: "Devolución de compra", kind: "income"})).illustration).toBe("back");
  });

  it("normalizes kinds/amounts, strips domain fields, formats allocations privately, and keeps absent labels clean", () => {
    for (const [kind, expectedKind, signedAmount] of [
      ["income", "income", 12.5],
      ["expense", "expense", -12.5],
      ["transfer_in", "transfer", 300],
      ["transfer_out", "transfer", -300],
    ] as const) {
      const item = toLedgerItem(makeTransaction({kind, is_transfer: expectedKind === "transfer", signed_amount: signedAmount}));
      expect(item).toMatchObject({kind: expectedKind, signedAmount});
    }

    const stripped = toLedgerItem(makeTransaction({id: 99, category: null, description: "Descripción larga ".repeat(20)}));
    expect(stripped).toMatchObject({
      id: "99",
      date: "2026-09-08",
      description: "Descripción larga ".repeat(20),
      signedAmount: -12.5,
      kind: "expense",
      account: {name: "Cuenta principal", color: "#245"},
      category: null,
      isRefund: false,
      attachmentCount: 0,
    });
    expect(stripped).not.toHaveProperty("notes");
    expect(stripped).not.toHaveProperty("tags");
    expect(stripped).not.toHaveProperty("statistics_attribution");
    expect(stripped).not.toHaveProperty("refund_for_id");
    expect(stripped).not.toHaveProperty("attachments");
    expect(stripped).not.toHaveProperty("permissions");
    expect(stripped).not.toHaveProperty("callbacks");
    expect(stripped).not.toHaveProperty("transaction");

    const refund = makeTransaction({
      source: "csv", source_display: "Importación CSV", kind: "income", signed_amount: 12.5,
      is_refund: true, refund_for_id: 17, statistics_attribution: {applied_amount: 10, extra_income: 2.5},
      attachments: [
        {id: 1, name: "factura.pdf", url: "/privado/factura.pdf"},
        {id: 2, name: "ticket.pdf", url: "/privado/ticket.pdf"},
      ],
    });
    const refundItem = toLedgerItem(refund);
    expect(refundItem).toMatchObject({sourceLabel: "Importación CSV", isRefund: true, attachmentCount: 2});
    expect(toLedgerCapabilities(refund).allocate).toBe(true);
    expect(refundItem).not.toHaveProperty("attachments");
    expect(refundItem).not.toHaveProperty("attachmentUrls");
    expect(refundItem).not.toHaveProperty("refund_for_id");
    expect(refundItem).not.toHaveProperty("statistics_attribution");

    expect(toLedgerItem(makeTransaction({source: "unknown_future_source", source_display: ""}))).not.toHaveProperty("sourceLabel");

    const withCategory = toLedgerItem(makeTransaction({category}));
    expect(withCategory.category).toEqual({name: "Alimentación", color: "#678"});
    expect(withCategory.account).toEqual({name: "Cuenta principal", color: "#245"});
    expect(toLedgerItem(makeTransaction({category: null})).category).toBeNull();

    const splitItem = toLedgerItem(makeTransaction({
      category: null,
      allocations: [
        {category, amount: 60, position: 0},
        {category: {...category, id: 10, name: "Transporte", display_name: "Transporte", color: "#abc"}, amount: 40, position: 1},
      ],
    }));
    expect(splitItem.category).toEqual({name: "Alimentación · Transporte", color: "#678"});
  });

  it("enforces source, transfer, bank reopen, and partial/total actionPolicy capabilities", () => {
    for (const [source, expected] of [
      ["manual", {edit: true, archive: true, reopen: false, allocate: true, repeat: true}],
      ["csv", {edit: false, repeat: false, archive: true, reopen: true, allocate: true}],
      ["enable_banking", {edit: false, repeat: false, archive: true, reopen: true, allocate: true}],
      ["recurring", {edit: false, repeat: false, archive: true, reopen: false, allocate: true}],
      ["unknown_future_source", {edit: false, repeat: false, archive: true, reopen: false, allocate: true}],
    ] as const) {
      expect(toLedgerCapabilities(makeTransaction({source}))).toEqual(expected);
    }

    for (const kind of ["transfer_in", "transfer_out"] as const) {
      const transaction = makeTransaction({kind, is_transfer: true, category: null, signed_amount: kind === "transfer_in" ? 300 : -300});
      expect(toLedgerItem(transaction)).toMatchObject({kind: "transfer", category: null});
      expect(toLedgerCapabilities(transaction)).toEqual({edit: false, repeat: false, archive: true, reopen: false, allocate: false});
    }

    expect(toLedgerCapabilities(makeTransaction({kind: "transfer_out", is_transfer: true, can_reopen: true}))).toEqual({
      edit: false, repeat: false, archive: true, reopen: true, allocate: false,
    });

    expect(toLedgerCapabilities(makeTransaction({source: "manual"}), {actionPolicy: {edit: false}})).toEqual({edit: false, repeat: false, archive: true, reopen: false, allocate: true});
    expect(toLedgerCapabilities(makeTransaction({source: "unknown_future_source"}), {actionPolicy: {reopen: true}})).toEqual({edit: false, repeat: false, archive: true, reopen: false, allocate: true});
    expect(toLedgerCapabilities(makeTransaction(), {actionPolicy: {edit: false, archive: false, reopen: false}})).toEqual({edit: false, repeat: false, archive: false, reopen: false, allocate: true});
  });
});
