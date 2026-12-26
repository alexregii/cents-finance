import {Activity, useState} from "react";
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {BootstrapPayload} from "../shared/model/bootstrap";
import {SavedTransactionViewsPanel} from "../features/transactions/SavedTransactionViewsPanel";
import {readSavedTransactionViews, savedTransactionViewFilters, SAVED_TRANSACTION_VIEWS_KEY, writeSavedTransactionViews} from "../features/transactions/savedTransactionViews";
import type {TransactionUrlFilters} from "../features/transactions/transactionModel";

const filters: TransactionUrlFilters = {
  query: "supermercado",
  month: "2026-08",
  dateFrom: "",
  dateTo: "",
  kind: "expense",
  account: "4",
  category: "8",
  categoryFamily: "",
  source: "manual",
  analytics: "included",
  statisticsAttribution: "",
  page: 4,
};

const bootstrap = {
  accounts: [{id: 4, name: "Principal", active: true}],
  categories: [{id: 8, display_name: "Hogar", active: true, merged_into: null}],
} as unknown as BootstrapPayload;

function PanelHost(props: Omit<Parameters<typeof SavedTransactionViewsPanel>[0], "open" | "onClose">) {
  const [open, setOpen] = useState(false);
  return <Activity mode={props.isActive === false ? "hidden" : "visible"}>
    <button aria-expanded={open} onClick={(event) => {
      event.currentTarget.focus();
      setOpen(true);
    }}>Vistas guardadas</button>
    <SavedTransactionViewsPanel {...props} open={open} onClose={() => setOpen(false)} />
  </Activity>;
}

const renderPanel = (overrides: Partial<Parameters<typeof SavedTransactionViewsPanel>[0]> = {}) => render(
  <PanelHost filters={filters} bootstrap={bootstrap} onOpenView={vi.fn()} {...overrides} />,
);

function menuClick(name: string) {
  const trigger = screen.getByRole("button", {name: "Vistas guardadas"});
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", {name}));
}

function resetScenario() {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
}

describe("saved transaction views panel", () => {
  beforeEach(resetScenario);
  afterEach(resetScenario);

  it("saves/opens/renames/deletes criteria, resets empty views, and defaults current month to relative", () => {
    vi.setSystemTime(new Date("2026-09-15T12:00:00Z"));
    const openView = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    renderPanel({onOpenView: openView});
    menuClick("Guardar filtros actuales");
    const name = screen.getByRole("textbox", {name: "Nombre de la vista"});
    expect(name).toHaveFocus();
    fireEvent.change(name, {target: {value: "Cierre mensual"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar vista"}));
    expect(screen.getByRole("status")).toHaveTextContent("Vista guardada.");
    const saved = readSavedTransactionViews()[0];
    expect(saved).toMatchObject({name: "Cierre mensual", dateMode: "fixed"});
    expect(saved.filters).toEqual(savedTransactionViewFilters(filters));
    const raw = window.localStorage.getItem("miscuentas.session.transactions.saved-views.v1");
    expect(raw).toContain("Cierre mensual");
    expect(raw).not.toMatch(/"amount"|"results"|"summary"|"total"/i);
    menuClick("Cierre mensual");
    expect(openView).toHaveBeenCalledOnce();
    const search = openView.mock.calls[0][0] as URLSearchParams;
    expect(Object.fromEntries(search)).toMatchObject({q: "supermercado", month: "2026-08", kind: "expense", account: "4", category: "8", source: "manual", analytics: "included"});
    expect(search.has("page")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    resetScenario();
    renderPanel();
    menuClick("Guardar filtros actuales");
    fireEvent.change(screen.getByRole("textbox", {name: "Nombre de la vista"}), {target: {value: "Gastos"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar vista"}));
    menuClick("Gestionar vistas");
    fireEvent.click(screen.getByRole("button", {name: "Renombrar"}));
    fireEvent.change(screen.getByRole("textbox", {name: "Nombre de la vista"}), {target: {value: "Gastos fijos"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar nombre"}));
    expect(readSavedTransactionViews()[0].name).toBe("Gastos fijos");
    menuClick("Gestionar vistas");
    fireEvent.click(screen.getByRole("button", {name: "Eliminar vista"}));
    expect(readSavedTransactionViews()).toEqual([]);

    resetScenario();
    const openReset = vi.fn();
    renderPanel({filters: {...filters, query: "", month: "", kind: "", account: "", category: "", source: "", analytics: "all", page: 8}, onOpenView: openReset});
    menuClick("Guardar filtros actuales");
    fireEvent.change(screen.getByRole("textbox", {name: "Nombre de la vista"}), {target: {value: "Todos"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar vista"}));
    menuClick("Todos");
    const resetSearch = openReset.mock.calls[0][0] as URLSearchParams;
    expect(Object.fromEntries(resetSearch)).toEqual({analytics: "all", page: "1"});

    resetScenario();
    vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
    const openRelative = vi.fn();
    renderPanel({filters: {...filters, month: "2026-12"}, onOpenView: openRelative});
    menuClick("Guardar filtros actuales");
    expect(screen.getByRole("checkbox", {name: "Usar el mes actual cuando abra esta vista"})).toBeChecked();
    fireEvent.change(screen.getByRole("textbox", {name: "Nombre de la vista"}), {target: {value: "Este mes"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar vista"}));
    expect(readSavedTransactionViews()[0]).toMatchObject({dateMode: "current-month", filters: {month: "2026-12"}});
    vi.setSystemTime(new Date("2026-12-31T23:30:00Z")); // January in Madrid.
    menuClick("Este mes");
    expect(openRelative).toHaveBeenCalledOnce();
    expect(Object.fromEntries(openRelative.mock.calls[0][0] as URLSearchParams)).toMatchObject({month: "2027-01"});
  });

  it("reads storage once on entry, never during prefetch or while away", () => {
    const get = vi.spyOn(Storage.prototype, "getItem");
    const reads = () => get.mock.calls.filter(([key]) => key === SAVED_TRANSACTION_VIEWS_KEY);
    const props = {filters, bootstrap, onOpenView: vi.fn()};
    const {rerender} = renderPanel({...props, isActive: false});
    expect(reads()).toHaveLength(0);
    rerender(<PanelHost {...props} />);
    expect(reads()).toHaveLength(1);
    rerender(<PanelHost {...props} isActive={false} />);
    fireEvent(window, new StorageEvent("storage", {key: SAVED_TRANSACTION_VIEWS_KEY}));
    expect(reads()).toHaveLength(1);
    rerender(<PanelHost {...props} />);
    fireEvent(window, new StorageEvent("storage", {key: SAVED_TRANSACTION_VIEWS_KEY}));
    expect(reads()).toHaveLength(3);
  });

  it("keeps the name draft across tab switches and rereads views changed while hidden", () => {
    const props = {filters, bootstrap, onOpenView: vi.fn()};
    const {rerender} = renderPanel(props);
    menuClick("Guardar filtros actuales");
    const name = screen.getByRole("textbox", {name: "Nombre de la vista"});
    fireEvent.change(name, {target: {value: "Borrador"}});
    rerender(<PanelHost {...props} isActive={false} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    writeSavedTransactionViews([{id: "other", name: "Otra vista", filters: savedTransactionViewFilters(filters), dateMode: "fixed"}]);
    rerender(<PanelHost {...props} />);
    expect(screen.getByRole("textbox", {name: "Nombre de la vista"})).toHaveValue("Borrador");
    fireEvent.click(screen.getByRole("button", {name: "Guardar vista"}));
    expect(readSavedTransactionViews().map(({name}) => name)).toEqual(["Borrador", "Otra vista"]);
  });

  it("explains retired references, restores focus on Escape, and locks rename target selector", async () => {
    const view = {
      id: "retired",
      name: "Cuenta retirada",
      filters: {...savedTransactionViewFilters(filters), account: "99", category: "98", categoryFamily: "97"},
      dateMode: "fixed" as const,
    };
    writeSavedTransactionViews([view]);
    const retired = {...bootstrap, accounts: [{id: 99, name: "Archivada", active: false}]} as BootstrapPayload;
    const onOpenView = vi.fn();
    const {rerender} = renderPanel({bootstrap: retired, onOpenView});
    menuClick("Cuenta retirada");
    const opened = {...view.filters, page: 1};
    expect(Object.fromEntries(onOpenView.mock.calls[0][0])).toMatchObject({account: "99", category: "98", category_family: "97"});
    rerender(<PanelHost filters={opened} bootstrap={retired} onOpenView={onOpenView} />);
    expect(screen.getByRole("alert")).toHaveTextContent("cuenta #99");
    expect(screen.getByRole("alert")).toHaveTextContent("categoría #98");
    expect(screen.getByRole("alert")).toHaveTextContent("familia de categoría #97");

    rerender(<PanelHost filters={{...opened, account: ""}} bootstrap={retired} onOpenView={onOpenView} />);
    expect(screen.getByRole("alert")).not.toHaveTextContent("cuenta #99");
    expect(screen.getByRole("alert")).toHaveTextContent("categoría #98");
    rerender(<PanelHost filters={filters} bootstrap={bootstrap} onOpenView={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
    const trigger = screen.getByRole("button", {name: "Vistas guardadas"});
    menuClick("Guardar filtros actuales");
    const input = screen.getByRole("textbox", {name: "Nombre de la vista"});
    expect(input).toHaveFocus();
    fireEvent(screen.getByRole("dialog"), new Event("cancel", {cancelable: true}));
    await waitFor(() => expect(trigger).toHaveFocus());

    resetScenario();
    writeSavedTransactionViews([
      {id: "view-a", name: "Vista A", filters: savedTransactionViewFilters(filters), dateMode: "fixed" as const},
      {id: "view-b", name: "Vista B", filters: savedTransactionViewFilters({...filters, query: "otra"}), dateMode: "fixed" as const},
    ]);
    renderPanel();
    menuClick("Gestionar vistas");
    const selector = screen.getByRole("combobox", {name: "Vista"});
    fireEvent.change(selector, {target: {value: "view-a"}});
    fireEvent.click(screen.getByRole("button", {name: "Renombrar"}));
    expect(screen.queryByRole("combobox", {name: "Vista"})).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", {name: "Nombre de la vista"}), {target: {value: "Vista A renombrada"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar nombre"}));
    expect(readSavedTransactionViews().map(({id, name}) => [id, name])).toEqual([
      ["view-a", "Vista A renombrada"],
      ["view-b", "Vista B"],
    ]);
    menuClick("Gestionar vistas");
    fireEvent.click(screen.getByRole("button", {name: "Eliminar vista"}));
    const manage = screen.getByRole("dialog", {name: "Gestionar vistas"});
    expect(manage).toContainElement(screen.getByText("Vista eliminada."));
    expect(screen.getByRole("combobox", {name: "Vista"})).toHaveFocus();
    expect(readSavedTransactionViews().map(({name}) => name)).toEqual(["Vista B"]);
  });
});
