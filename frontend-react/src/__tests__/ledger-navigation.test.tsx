import {cleanup, fireEvent, render, screen, within} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {LedgerFilterStrip, type LedgerFilterValues} from "../ui/finance/LedgerFilterStrip";
import {getLedgerPaginationItems, LedgerPagination} from "../ui/finance/LedgerPagination";

const values: LedgerFilterValues = {
  query: "", month: "", dateFrom: "", dateTo: "", kind: "", account: "", category: "", source: "", analytics: "all",
};
const props = {
  values, options: {kinds: [], accounts: [], categories: [], sources: []}, activeFilters: [],
  onChange: vi.fn(), onClear: vi.fn(), onRemoveFilter: vi.fn(),
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Ledger filter controls", () => {
  it("keeps inactive options disabled, closes on lock and restores focus after either sheet", () => {
    const fields = [
      {key: "note", label: "Nota", value: "Texto"},
      {key: "owner", label: "Titular", value: "", options: [{value: "A", label: "Inactivo", disabled: true}]},
    ];
    const {rerender} = render(<LedgerFilterStrip {...props} fields={fields} />);
    const period = screen.getByRole("button", {name: /Periodo:/});
    const filters = screen.getByRole("button", {name: "Filtros"});
    fireEvent.click(period);
    const dialog = screen.getByRole("dialog", {name: "Periodo"});
    expect(dialog).toBeVisible();
    fireEvent(dialog, new Event("cancel", {cancelable: true}));
    expect(period).toHaveFocus();
    fireEvent.click(filters);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    const note = screen.getByLabelText("Nota");
    fireEvent.change(note, {target: {value: "Nueva"}});
    expect(props.onChange).toHaveBeenLastCalledWith("note", "Nueva");
    expect(within(screen.getByLabelText("Titular")).getByRole("option")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    expect(filters).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(filters);
    rerender(<LedgerFilterStrip {...props} fields={fields} locked />);
    expect(filters).toBeDisabled();
    expect(period).toBeDisabled();
    expect(screen.queryByLabelText("Nota")).toBeNull();
    fireEvent.click(period);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("region")).toHaveAccessibleDescription("Los filtros se bloquean durante la selección.");
  });

  it("returns keyboard focus to search when the clear button disappears", () => {
    const {rerender} = render(<LedgerFilterStrip {...props} values={{...values, query: "Prueba"}} />);
    const clear = screen.getByRole("button", {name: "Limpiar búsqueda"});
    clear.focus();
    fireEvent.click(clear, {detail: 0});
    expect(props.onChange).toHaveBeenCalledExactlyOnceWith("query", "");
    rerender(<LedgerFilterStrip {...props} />);
    expect(screen.getByRole("searchbox")).toHaveFocus();
  });

  it("allows an empty custom period and tracks changes supplied by the parent", () => {
    const strip = (patch: Partial<LedgerFilterValues>) => <LedgerFilterStrip {...props} values={{...values, ...patch}} />;
    const {rerender} = render(strip({month: "2026-10"}));
    fireEvent.click(screen.getByRole("button", {name: /Periodo:/}));
    fireEvent.click(screen.getByRole("button", {name: "Rango personalizado"}));
    expect(props.onChange).toHaveBeenLastCalledWith("month", "");
    rerender(strip({}));
    expect(screen.getByLabelText("Desde")).toHaveValue("");
    rerender(strip({dateTo: "2026-11-02"}));
    fireEvent.click(screen.getByRole("button", {name: /Quitar filtro hasta/}));
    expect(props.onChange.mock.calls.slice(-2)).toEqual([["dateFrom", ""], ["dateTo", ""]]);
    rerender(strip({}));
    expect(screen.queryByLabelText("Desde")).toBeNull();
    rerender(strip({dateFrom: "2026-12-01", dateTo: "2027-01-05"}));
    expect(screen.getByLabelText("Hasta")).toHaveValue("2027-01-05");
    fireEvent.change(screen.getByLabelText("Mes"), {target: {value: "2027-01"}});
    expect(props.onChange.mock.calls.slice(-3)).toEqual([["month", "2027-01"], ["dateFrom", ""], ["dateTo", ""]]);
  });
});

describe("Ledger pagination", () => {
  it("fills single-page gaps and bounds the visible numbers at both ends", () => {
    expect(getLedgerPaginationItems(0, -1)).toEqual([1]);
    expect(getLedgerPaginationItems(8, 4)).toEqual([1, 2, 3, 4, 5, "ellipsis", 8]);
    expect(getLedgerPaginationItems(8, 5)).toEqual([1, "ellipsis", 4, 5, 6, 7, 8]);
    expect(getLedgerPaginationItems(125000, 125001)).toEqual([1, "ellipsis", 124998, 124999, 125000]);
  });

  it("announces the complete range once, independently of the animated digits", () => {
    const pager = (page: number, itemFrom: number, totalItems: number) => (
      <LedgerPagination page={page} numPages={page} itemFrom={itemFrom} itemTo={totalItems} totalItems={totalItems}
        hasPrevious={page > 1} hasNext={false} onPrevious={vi.fn()} onNext={vi.fn()} onPageChange={vi.fn()} />
    );
    const {rerender} = render(pager(1, 1, 1));
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-atomic", "true");
    expect(status).toHaveTextContent(/^1–1 de 1 movimiento$/);
    expect(status.querySelector("number-flow-react, [aria-hidden]")).toBeNull();
    rerender(pager(125000, 999993, 1000000));
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent(/^999993–1000000 de 1000000 movimientos$/);
  });

  it("waits for the requested page through a loading state unless focus has left the pager", () => {
    const pager = (page: number, loading = false) => <>
      <input aria-label="Fuera" />
      <LedgerPagination page={page} numPages={24} itemFrom={1} itemTo={8} totalItems={192}
        hasPrevious={!loading} hasNext={!loading} onPrevious={vi.fn()} onNext={vi.fn()} onPageChange={vi.fn()} />
    </>;
    const {rerender} = render(pager(2));
    const pageTwo = screen.getByRole("button", {name: "Ir a página 2"});
    pageTwo.focus();
    fireEvent.keyDown(pageTwo, {key: "PageDown"});
    rerender(pager(2, true));
    rerender(pager(3));
    const pageThree = screen.getByRole("button", {name: "Ir a página 3"});
    expect(pageThree).toHaveFocus();
    fireEvent.keyDown(pageThree, {key: "PageDown"});
    screen.getByLabelText("Fuera").focus();
    rerender(pager(4));
    expect(screen.getByLabelText("Fuera")).toHaveFocus();
  });

  it("focuses the requested page without taking focus on later external updates", () => {
    const onPageChange = vi.fn();
    const pager = (page: number) => <>
      <input aria-label="Búsqueda" />
      <LedgerPagination page={page} numPages={24} itemFrom={1} itemTo={8} totalItems={192}
        hasPrevious={page > 1} hasNext={page < 24} onPrevious={vi.fn()} onNext={vi.fn()} onPageChange={onPageChange} />
    </>;
    const {rerender} = render(pager(2));
    fireEvent.keyDown(screen.getByRole("button", {name: "Ir a página 2"}), {key: "End"});
    expect(onPageChange).toHaveBeenCalledWith(24);
    rerender(pager(24));
    expect(screen.getByRole("button", {name: "Ir a página 24"})).toHaveFocus();
    screen.getByLabelText("Búsqueda").focus();
    rerender(pager(1));
    expect(screen.getByLabelText("Búsqueda")).toHaveFocus();
  });
});
