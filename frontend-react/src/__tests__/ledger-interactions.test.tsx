import {act, fireEvent, render, screen} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import {displayCompactEuro, displayEuro, formatDate} from "../format";
import {setLocale} from "../shared/i18n/locale";
import {ledgerFixtures} from "../test-fixtures/ledger";
import {CategoryCombobox} from "../ui/finance/CategoryCombobox";
import {LedgerArchetype} from "../ui/finance/LedgerArchetype";
import {LedgerFilterStrip} from "../ui/finance/LedgerFilterStrip";
import {LedgerPagination} from "../ui/finance/LedgerPagination";
import {ReviewChanges} from "../ui/finance/ReviewChanges";
import {StatementLedger} from "../ui/finance/StatementLedger";
import {MoneyAmountPrivacy, TransactionAmount} from "../ui/finance/TransactionAmount";
import {TransactionCategory} from "../ui/finance/TransactionCategory";
import {TransactionEditor} from "../ui/finance/TransactionEditor";
import {TransactionIdentity} from "../ui/finance/TransactionIdentity";
import {TransactionMetadata} from "../ui/finance/TransactionMetadata";

afterEach(() => { vi.restoreAllMocks(); });

it("keeps an impossible month removable and the full picker usable", () => {
  const values = {month: "2026-99", query: "", dateFrom: "", dateTo: "", kind: "", account: "", category: "", source: "", analytics: "all"};
  const props = {values, options: {kinds: [], accounts: [], categories: [], sources: []}, onChange: vi.fn(), onRemoveFilter: vi.fn(), onClear: vi.fn()};
  const {rerender} = render(<LedgerFilterStrip {...props} activeOnly activeFilters={[{key: "month", label: "Mes", value: "Periodo no disponible"}]} />);
  fireEvent.click(screen.getByRole("button", {name: "Quitar filtro Mes: Periodo no disponible"}));
  expect(props.onRemoveFilter).toHaveBeenCalledWith("month");
  act(() => { setLocale("en", {persist: false}); });
  rerender(<LedgerFilterStrip {...props} activeFilters={[]} />);
  fireEvent.click(screen.getByRole("button", {name: "Period: Period unavailable"}));
  fireEvent.change(screen.getByLabelText("Month"), {target: {value: "2026-01"}});
  expect(props.onChange).toHaveBeenCalledWith("month", "2026-01");
  rerender(<LedgerFilterStrip {...props} activeFilters={[]} locked />);
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<LedgerFilterStrip {...props} activeFilters={[]} values={{...values, month: "2026-01"}} />);
  expect(screen.getByRole("button", {name: "Period: January 2026"})).toBeEnabled();
});

it("keeps all seven page destinations and both navigation shortcuts", () => {
  const onPageChange = vi.fn();
  render(<LedgerPagination page={4} numPages={7} itemFrom={151} itemTo={200} totalItems={303}
    hasPrevious hasNext onPrevious={vi.fn()} onNext={vi.fn()} onPageChange={onPageChange} />);
  const pages = screen.getAllByRole("button", {name: /^Ir a página/});
  pages.forEach((button) => fireEvent.click(button));
  expect(onPageChange.mock.calls.flat()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(pages[3]).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("button", {name: "Página anterior"})).toHaveAttribute("aria-keyshortcuts", "PageUp Home");
  expect(screen.getByRole("button", {name: "Página siguiente"})).toHaveAttribute("aria-keyshortcuts", "PageDown End");
});

it("references only mounted category options, including an empty search", () => {
  render(<CategoryCombobox categories={[{id: 1, label: "Casa"}]} value="1" onChange={vi.fn()} />);
  const input = screen.getByRole("combobox");
  expect(input).not.toHaveAttribute("aria-controls");
  fireEvent.focus(input);
  expect(input).toHaveAttribute("aria-activedescendant", screen.getByRole("option", {selected: true}).id);
  fireEvent.change(input, {target: {value: "zzz"}});
  expect(input).toHaveAttribute("aria-controls", screen.getByRole("listbox").id);
  expect(input).not.toHaveAttribute("aria-activedescendant");
  fireEvent.keyDown(input, {key: "Escape"});
  expect(input).not.toHaveAttribute("aria-controls");
  fireEvent.keyDown(input, {key: "ArrowDown"});
  fireEvent.click(screen.getByRole("option", {name: "Casa"}));
  expect(input).not.toHaveAttribute("aria-controls");
});

it("translates ledger regions, details and private descriptions on locale changes", () => {
  const item = {...ledgerFixtures[0], description: "Taxi", account: {name: "", color: "red"}, isRefund: true};
  const ledger = (selectionMode: boolean, ariaLabel?: string) => <LedgerArchetype ariaLabel={ariaLabel} filterSlot={null} results={
    <StatementLedger items={[item]} capabilitiesFor={() => ({edit: true, archive: false, reopen: false})}
      privateAmounts={selectionMode} selectionMode={selectionMode} selectedIds={[]} onSelect={vi.fn()}
      onAction={vi.fn()} contextDetailFor={() => "Context"} />
  } />;
  const {rerender} = render(ledger(false));
  const trigger = screen.getByRole("button", {name: "Acciones para Taxi"});
  fireEvent.click(trigger);
  expect(screen.getByText("Reembolso · Context")).toBeVisible();
  act(() => { setLocale("en", {persist: false}); });
  expect(screen.getByRole("region", {name: "Transaction ledger"})).toBeVisible();
  expect(screen.getByRole("region", {name: "Ledger results"})).toBeVisible();
  expect(trigger).toHaveAccessibleDescription(/account unnamed, amount €1,955\.00, reference ledger-1/);
  expect(screen.getByText("Refund · Context")).toBeVisible();
  expect(screen.getByLabelText("Amount: +€1,955.00")).toBeVisible();
  expect(screen.getByRole("button", {name: "Edit Taxi"})).toHaveAccessibleDescription(trigger.getAttribute("aria-description")!);
  rerender(ledger(true, "Custom"));
  expect(screen.getByRole("region", {name: "Custom"})).toBeVisible();
  expect(screen.getByLabelText("Hidden amount")).toBeVisible();
  expect(screen.getByRole("checkbox")).toHaveAccessibleDescription(/account unnamed, hidden amount, reference ledger-1/);
  rerender(<MoneyAmountPrivacy value>{ledger(false)}</MoneyAmountPrivacy>);
  expect(screen.getByRole("button", {name: "Actions for Taxi"})).toHaveAccessibleDescription(/hidden amount, reference/);
});

it("distinguishes a missing account from an omitted one and localizes transfer metadata", () => {
  const {rerender} = render(<TransactionIdentity description="Taxi" />);
  expect(screen.queryByText("Cuenta pendiente")).toBeNull();
  rerender(<TransactionIdentity description="Taxi" account={null} />);
  expect(screen.getByText("Cuenta pendiente")).toBeVisible();
  act(() => { setLocale("en", {persist: false}); });
  expect(screen.getByText("Account pending")).toBeVisible();
  rerender(<TransactionIdentity description="Taxi" account={ledgerFixtures[0].account} />);
  expect(screen.getByText(ledgerFixtures[0].account.name)).toBeVisible();
  rerender(<TransactionMetadata isTransfer transferFrom="A" transferTo="B" attachmentCount={1} />);
  expect(screen.getByText("Transfer · A → B · 1 attachment")).toBeVisible();
  rerender(<TransactionMetadata isTransfer attachmentCount={2} />);
  expect(screen.getByText("Transfer · 2 attachments")).toBeVisible();
});

it("retains field-specific empty values, dates and named accounts in review history", () => {
  const {rerender} = render(<ReviewChanges changes={[
    {field: "account", previous: null, current: {name: "Casa"}},
    {field: "category", previous: null, current: {name: "Taxi"}},
    {field: "description", previous: "", current: "Compra"},
    {field: "date", previous: "", current: 0},
  ]} />);
  expect(screen.getByLabelText("Cuenta. Valor anterior: Sin cuenta. Valor actual: Casa.")).toBeVisible();
  expect(screen.getByLabelText("Categoría. Valor anterior: Sin categoría. Valor actual: Taxi.")).toBeVisible();
  expect(screen.getByLabelText("Descripción. Valor anterior: Sin dato. Valor actual: Compra.")).toBeVisible();
  expect(screen.getByLabelText(`Fecha. Valor anterior: Sin dato. Valor actual: ${formatDate("0")}.`)).toBeVisible();
  rerender(<TransactionCategory category={null} />);
  expect(screen.getByText("Sin categoría")).toBeVisible();
  act(() => { setLocale("en", {persist: false}); });
  expect(screen.getByText("Uncategorized")).toBeVisible();
  rerender(<TransactionCategory category={ledgerFixtures[0].category} />);
  expect(screen.getByText("Nómina")).toBeVisible();
});

it("keeps the visible sign in sync with the label for both amount formats", () => {
  vi.spyOn(customElements, "get").mockReturnValue(undefined);
  const {container, rerender} = render(<></>);
  for (const compact of [false, true]) for (const value of [25, 0, -25]) {
    const expected = (value > 0 ? "+" : "") + (compact ? displayCompactEuro(value) : displayEuro(value, false));
    for (const animated of [true, false]) {
      rerender(<TransactionAmount value={value} compact={compact} showPlus animated={animated} />);
      expect(container.textContent).toBe(expected);
      expect(container.firstChild).toHaveAttribute("aria-label", `Importe: ${expected}`);
    }
  }
});

it("restores category controls when switching from a transfer back to an expense", () => {
  const editor = (kind: "transfer" | "expense") => <TransactionEditor title="Editar" submitLabel="Guardar"
    input={{kind, source_account: "1", target_account: "2", amount: "", account: "", date: "", description: "", category: "", refund_for: "", notes: "", tag_names: ""}}
    allowedKinds={["transfer", "expense"]} accounts={[{id: 1, name: "A"}, {id: 2, name: "B"}]}
    categoriesByKind={{expense: [{id: 3, kind: "expense", display_name: "Casa", color: "red"}], income: []}}
    onChange={vi.fn()} onSubmit={vi.fn()} />;
  const {rerender} = render(editor("transfer"));
  expect(screen.getByLabelText("Origen")).toHaveValue("1");
  expect(screen.getByLabelText("Destino")).toHaveValue("2");
  expect(screen.queryByLabelText("Categoría")).toBeNull();
  expect(screen.queryByRole("group", {name: "Categorías rápidas"})).toBeNull();
  rerender(editor("expense"));
  expect(screen.getByLabelText("Categoría")).toBeVisible();
  expect(screen.getByRole("button", {name: "Casa"})).toBeVisible();
});
