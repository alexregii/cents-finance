import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {Account} from "../shared/model/accounts";
import type {Category} from "../shared/model/categories";
import {emptyTransaction} from "../features/transactions/transactionModel";
import {TransactionForm} from "../features/transactions/TransactionForm";
import {setPrivacyMode} from "../format";

const account = {id: 1, name: "Principal", kind: "checking", active: true, color: "#3478F6", balance: 1000} as Account;
const categories = [
  {id: 1, name: "Alimentación", display_name: "Alimentación", kind: "expense", color: "#3478F6", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 0, is_favorite: false},
  {id: 2, name: "Transporte", display_name: "Transporte", kind: "expense", color: "#18A572", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false},
] as Category[];

afterEach(() => {
  setPrivacyMode(false);
  cleanup();
  vi.clearAllMocks();
});

describe("TransactionForm category allocations", () => {
  it("prevents two long tags from silently becoming one and accepts 40 characters per tag", async () => {
    const submit = vi.fn();
    const prefix = "🚆".repeat(40);
    render(<TransactionForm title="Movimiento manual" submitLabel="Guardar movimiento"
      accounts={[account]} categories={categories} refundCandidates={[]}
      initial={{...emptyTransaction("1"), amount: "20", description: "Viaje"}} onSubmit={submit} />);
    const tags = screen.getByRole("textbox", {name: "Etiquetas"});
    const save = screen.getByRole("button", {name: "Guardar movimiento"});
    fireEvent.change(tags, {target: {value: `${prefix}1, ${prefix}2`}});
    fireEvent.click(save);
    expect(submit).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent("40 caracteres");
    await waitFor(() => expect(tags).toHaveFocus());
    const valid = `viaje,  ${prefix}  `;
    fireEvent.change(tags, {target: {value: valid}});
    fireEvent.click(save);
    await waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({tag_names: valid})));
  });

  it("keeps the account balances in the sheet selector, masks them in private and reports invalid cents before saving", async () => {
    const submit = vi.fn();
    const form = () => <TransactionForm title="Movimiento manual" submitLabel="Guardar movimiento" onCancel={vi.fn()}
      accounts={[account, {...account, id: 2, name: "Otra", balance: 908.56}]} categories={categories} refundCandidates={[]}
      initial={{...emptyTransaction("1"), amount: "24.759", description: "Mercado"}} onSubmit={submit} />;
    const {rerender} = render(form());
    const accounts = screen.getByRole("combobox", {name: "Cuenta"});
    expect(accounts).toHaveTextContent(/Principal.*1000,00/);
    expect(accounts).toHaveTextContent(/Otra.*908,56/);
    expect(screen.queryByRole("group", {name: "Cuentas rápidas"})).toBeNull();
    setPrivacyMode(true);
    rerender(form());
    expect(accounts).not.toHaveTextContent(/1000,00|908,56/);
    fireEvent.click(screen.getByRole("button", {name: "Guardar movimiento"}));
    const amount = screen.getByRole("textbox", {name: /^Importe/});
    expect(await screen.findByRole("alert")).toHaveTextContent("dos decimales");
    expect(amount).toHaveAccessibleDescription(/dos decimales/);
    await waitFor(() => expect(amount).toHaveFocus());
    expect(submit).not.toHaveBeenCalled();
    fireEvent.change(amount, {target: {value: "24,75"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar movimiento"}));
    await waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({amount: "24.75", account: "1"})));
  });

  it("keeps the manual draft when a bootstrap refresh changes the default account", () => {
    const props = {
      title: "Movimiento manual", submitLabel: "Guardar movimiento",
      accounts: [account, {...account, id: 2, name: "Otra"}], categories, refundCandidates: [], onSubmit: vi.fn(),
    };
    const {rerender} = render(<TransactionForm {...props} initial={{...emptyTransaction(), account: "1"}} />);
    fireEvent.change(screen.getByLabelText("Concepto"), {target: {value: "Borrador pendiente"}});
    rerender(<TransactionForm {...props} initial={{...emptyTransaction(), account: "2"}} />);
    expect(screen.getByLabelText("Concepto")).toHaveValue("Borrador pendiente");
    expect(screen.getByLabelText("Cuenta")).toHaveValue("1");
  });

  it("preserves legacy categories unless explicitly changed and retains explicit allocation revisions", async () => {
    const legacySubmit = vi.fn().mockResolvedValue(undefined);
    render(<TransactionForm
      title="Editar movimiento"
      submitLabel="Guardar cambios"
      accounts={[account]}
      categories={categories}
      refundCandidates={[]}
      initial={{...emptyTransaction(), amount: "42.35", account: "1", date: "2026-10-23", description: "Compra semanal", category: "1", expected_allocation_revision: 0}}
      onSubmit={legacySubmit}
    />);
    fireEvent.change(screen.getByLabelText("Concepto"), {target: {value: "Compra actualizada"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar cambios"}));
    await waitFor(() => expect(legacySubmit).toHaveBeenCalled());
    const submitted = legacySubmit.mock.calls[0]?.[0];
    expect(submitted).toMatchObject({description: "Compra actualizada", category: "1"});
    expect(submitted.allocations).toBeUndefined();
    expect(submitted.expected_allocation_revision).toBeUndefined();

    cleanup();
    const recatSubmit = vi.fn().mockResolvedValue(undefined);
    render(<TransactionForm
      title="Editar movimiento"
      submitLabel="Guardar cambios"
      accounts={[account]}
      categories={categories}
      refundCandidates={[]}
      initial={{...emptyTransaction(), amount: "42.35", account: "1", date: "2026-10-23", description: "Compra semanal", category: "1", expected_allocation_revision: 0}}
      onSubmit={recatSubmit}
    />);
    fireEvent.change(screen.getByLabelText("Categoría de la partida 1"), {target: {value: "2"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar cambios"}));
    await waitFor(() => expect(recatSubmit).toHaveBeenCalled());
    expect(recatSubmit.mock.calls[0]?.[0]).toMatchObject({
      category: "2",
      allocations: [{category_id: 2, amount: "42.35"}],
      expected_allocation_revision: 0,
    });

    cleanup();
    const explicitSubmit = vi.fn().mockResolvedValue(undefined);
    const editor = (revision: number) => <TransactionForm
      title="Editar movimiento"
      submitLabel="Guardar cambios"
      accounts={[account]}
      categories={categories}
      refundCandidates={[]}
      initial={{
        ...emptyTransaction(),
        amount: "100.00",
        account: "1",
        date: "2026-10-23",
        description: "Compra semanal",
        allocations: [{category_id: 1, amount: "60.00"}, {category_id: 2, amount: "40.00"}],
        expected_allocation_revision: revision,
      }}
      onSubmit={explicitSubmit}
    />;
    const {rerender} = render(editor(4));
    fireEvent.change(screen.getByLabelText("Concepto"), {target: {value: "Compra actualizada"}});
    rerender(editor(5));
    fireEvent.click(screen.getByRole("button", {name: "Guardar cambios"}));
    await waitFor(() => expect(explicitSubmit).toHaveBeenCalled());
    expect(explicitSubmit.mock.calls[0]?.[0]).toMatchObject({
      description: "Compra actualizada",
      allocations: [{category_id: 1, amount: "60.00"}, {category_id: 2, amount: "40.00"}],
      expected_allocation_revision: 4,
    });
  });

  it("enforces exact cent allocation totals and allows linked refunds to split excess across income categories", async () => {
    const splitSubmit = vi.fn().mockResolvedValue(undefined);
    render(<TransactionForm
      title="Añadir ingreso o gasto"
      submitLabel="Guardar movimiento"
      accounts={[account]}
      categories={categories}
      refundCandidates={[]}
      initial={{...emptyTransaction(), amount: "100.00", account: "1", date: "2026-10-23", description: "Compra semanal"}}
      onSubmit={splitSubmit}
    />);
    fireEvent.change(screen.getByLabelText("Categoría de la partida 1"), {target: {value: "1"}});
    fireEvent.click(screen.getByRole("button", {name: "Añadir partida"}));
    expect(screen.getByLabelText("Categoría de la partida 2")).toHaveFocus();
    fireEvent.change(screen.getByLabelText("Categoría de la partida 2"), {target: {value: "2"}});
    fireEvent.change(screen.getByLabelText("Importe de la partida 2"), {target: {value: "40.00"}});
    expect(screen.getByRole("alert")).toHaveTextContent("debe coincidir con el importe");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", {name: "Guardar movimiento"}));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("debe coincidir con el importe"));
    expect(splitSubmit).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Importe de la partida 1"), {target: {value: "60.00"}});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", {name: "Guardar movimiento"}));
      await Promise.resolve();
    });
    await waitFor(() => expect(splitSubmit).toHaveBeenCalledWith(expect.objectContaining({
      amount: "100.00",
      category: "",
      allocations: [
        {category_id: 1, amount: "60.00"},
        {category_id: 2, amount: "40.00"},
      ],
    })));

    cleanup();
    const refundSubmit = vi.fn().mockResolvedValue(undefined);
    const incomeCategories = [
      {id: 3, name: "Reembolso", display_name: "Reembolso", kind: "income", color: "#3478F6", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 2, is_favorite: false},
      {id: 4, name: "Compensación", display_name: "Compensación", kind: "income", color: "#18A572", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 3, is_favorite: false},
    ] as Category[];
    render(<TransactionForm
      title="Añadir ingreso o gasto"
      submitLabel="Guardar movimiento"
      accounts={[account]}
      categories={[...categories, ...incomeCategories]}
      refundCandidates={[]}
      initial={{...emptyTransaction(), kind: "income", amount: "100.00", account: "1", date: "2026-10-23", description: "Reembolso", refund_for: "41"}}
      onSubmit={refundSubmit}
    />);
    const editor = screen.getByRole("region", {name: "Distribución por categorías"});
    expect(editor).toHaveTextContent("Lo aplicado reduce primero el gasto original");
    fireEvent.change(screen.getByLabelText("Categoría de la partida 1"), {target: {value: "3"}});
    fireEvent.click(screen.getByRole("button", {name: "Añadir partida"}));
    fireEvent.change(screen.getByLabelText("Categoría de la partida 2"), {target: {value: "4"}});
    fireEvent.change(screen.getByLabelText("Importe de la partida 2"), {target: {value: "40.00"}});
    fireEvent.change(screen.getByLabelText("Importe de la partida 1"), {target: {value: "60.00"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar movimiento"}));
    await waitFor(() => expect(refundSubmit).toHaveBeenCalledWith(expect.objectContaining({
      refund_for: "41",
      category: "",
      allocations: [{category_id: 3, amount: "60.00"}, {category_id: 4, amount: "40.00"}],
    })));
  });
});
