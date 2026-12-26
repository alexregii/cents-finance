import {act, cleanup, fireEvent, render, screen, within} from "@testing-library/react";
import {describe, expect, it, vi} from "vitest";
import {euro} from "../format";
import {setLocale} from "../shared/i18n/locale";
import {LedgerArchetype} from "../ui/finance/LedgerArchetype";
import {LedgerHeader} from "../ui/finance/LedgerHeader";
import {getLedgerPaginationItems, LedgerPagination} from "../ui/finance/LedgerPagination";
import {LedgerEmptyState, LedgerErrorState, LedgerLoadingState} from "../ui/finance/LedgerStates";
import {SelectionToolbar} from "../ui/finance/SelectionToolbar";
import {TransactionRow} from "../ui/finance/TransactionRow";
import {StatementLedger} from "../ui/finance/StatementLedger";
import {useInputModality} from "../ui/foundations/useInputModality";
import {ledgerFixtures} from "../test-fixtures/ledger";

describe("Production ledger contracts", () => {
  it("describes unavailable actions only while their explanation is visible", () => {
    const archive = {id: "archive", label: "Archivar", available: false, onAction: vi.fn()};
    const edit = {id: "edit", label: "Editar", available: true, onAction: vi.fn()};
    const toolbar = (available: boolean, reason?: string, count = 2) => (
      <SelectionToolbar selectionMode onToggleSelection={vi.fn()} selectedCount={count}
        actions={[{...archive, available, reason}, edit]} />
    );
    const {rerender} = render(toolbar(false, "Cierra la edición."));
    const button = screen.getByRole("button", {name: "Archivar"});
    fireEvent.click(button);
    expect(archive.onAction).not.toHaveBeenCalled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Cierra la edición.");
    rerender(toolbar(true));
    expect(button).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText("Cierra la edición.")).toBeNull();
    fireEvent.click(button);
    expect(archive.onAction).toHaveBeenCalledOnce();
    rerender(toolbar(false));
    fireEvent.click(button);
    expect(archive.onAction).toHaveBeenCalledOnce();
    expect(button).not.toHaveAccessibleDescription();
    expect(button).not.toHaveAttribute("aria-describedby");
    rerender(toolbar(false, "Acción pendiente."));
    fireEvent.click(button);
    expect(button).toHaveAccessibleDescription("Acción pendiente.");
    rerender(toolbar(false, "Acción pendiente.", 0));
    expect(screen.queryByText("Acción pendiente.")).toBeNull();
  });

  it("enforces LedgerArchetype slots, SelectionToolbar lock/focus, and touch input modality across editors", () => {
    const {container} = render(
      <LedgerArchetype
        header={<div>header</div>}
        selection={<div>selection</div>}
        filterSlot={<div>filter</div>}
        results={<div>results</div>}
        pagination={<div>pagination</div>}
      />,
    );
    const archetype = container.querySelector("[data-ledger-archetype]");
    expect(archetype).not.toBeNull();
    expect([...archetype!.children].map((child) => child.getAttribute("data-ledger-slot"))).toEqual([
      "header",
      "selection",
      "filter",
      "results",
    ]);
    expect(archetype!.querySelector(".panel")).not.toBeInTheDocument();
    expect(within(archetype as HTMLElement).getByRole("region", {name: "Resultados del ledger"})).toHaveTextContent("results");
    expect(archetype).toHaveTextContent("pagination");

    cleanup();
    render(<SelectionToolbar selectionMode onToggleSelection={() => undefined} selectedCount={1} actions={[]} />);
    const toolbar = screen.getByRole("region", {name: "Acciones de selección"});
    expect(toolbar).toHaveTextContent("1 seleccionado · No hay acciones disponibles.");
    expect(within(toolbar).queryAllByRole("button")).toHaveLength(1);
    expect(within(toolbar).getByRole("button", {name: "Cancelar selección"})).toBeInTheDocument();

    cleanup();
    const toolbarProps = {selectionMode: false, selectedCount: 0, actions: [], onToggleSelection: vi.fn()};
    const {rerender} = render(<SelectionToolbar {...toolbarProps} />);
    const button = screen.getByRole("button", {name: "Seleccionar"});
    const boundary = button.closest("section")!;
    expect(boundary).toHaveClass("ui-input-modality");
    fireEvent.pointerDown(button, {pointerType: "touch"});
    fireEvent.click(button, {detail: 1});
    expect(button).toHaveFocus();
    expect(boundary).toHaveAttribute("data-input-modality", "pointer");
    rerender(<SelectionToolbar {...toolbarProps} selectionMode />);
    expect(screen.getByRole("button", {name: "Cancelar selección"})).toBe(button);
    expect(button).toHaveFocus();
    fireEvent.keyDown(button, {key: "Tab"});
    expect(boundary).toHaveAttribute("data-input-modality", "keyboard");
    fireEvent.click(button, {detail: 0});
    rerender(<SelectionToolbar {...toolbarProps} />);
    expect(screen.getByRole("button", {name: "Seleccionar"})).toBe(button);
    expect(button).toHaveFocus();
    expect(toolbarProps.onToggleSelection).toHaveBeenCalledTimes(2);

    for (const kind of ["textarea", "contenteditable", "number", "month"] as const) {
      cleanup();
      function Editor() {
        const ref = useInputModality();
        return <main ref={ref}>{kind === "textarea" ? <textarea aria-label="Editor" /> : kind === "contenteditable" ? <div contentEditable suppressContentEditableWarning><span>Editor</span></div> : <input type={kind} aria-label="Editor" />}</main>;
      }
      render(<Editor />);
      const root = screen.getByRole("main");
      const editor = kind === "contenteditable" ? screen.getByText("Editor") : screen.getByLabelText("Editor");
      fireEvent.pointerDown(editor, {pointerType: "touch"});
      for (const key of ["x", "Enter", "ArrowUp", "Home", "Backspace"]) {
        fireEvent.keyDown(editor, {key});
        expect(root).toHaveAttribute("data-input-modality", "pointer");
      }
      fireEvent.keyDown(editor, {key: "Escape", isComposing: true});
      expect(root).toHaveAttribute("data-input-modality", "pointer");
      fireEvent.keyDown(editor, {key: "Tab", shiftKey: true});
      expect(root).toHaveAttribute("data-input-modality", "keyboard");
    }
  });

  it("enforces StatementLedger overflow menus/action dispatch and LedgerHeader prepared aggregates", () => {
    const props = {
      items: ledgerFixtures.slice(0, 3),
      capabilitiesFor: () => ({edit: true, archive: true, reopen: true}),
      privateAmounts: false,
      selectionMode: false,
      selectedIds: [],
      onSelect: vi.fn(),
      onAction: vi.fn(),
    };
    const {container, rerender} = render(<StatementLedger {...props} />);
    const triggers = () => container.querySelectorAll<HTMLButtonElement>(".ui-overflow-menu__trigger");
    const opened = () => container.querySelectorAll<HTMLDivElement>(".ui-overflow-menu.is-open");
    fireEvent.click(triggers()[0]);
    expect(opened()).toHaveLength(1);
    fireEvent.click(triggers()[1]);
    expect(opened()).toHaveLength(1);
    expect(opened()[0]).toContainElement(triggers()[1]);
    fireEvent.pointerDown(document.body);
    expect(opened()).toHaveLength(0);
    fireEvent.click(triggers()[0]);
    fireEvent.keyDown(within(opened()[0] as HTMLElement).getByRole("button", {name: /^Editar /}), {key: "Escape"});
    expect(opened()).toHaveLength(0);
    expect(triggers()[0]).toHaveFocus();
    fireEvent.click(triggers()[0]);
    rerender(<StatementLedger {...props} selectionMode />);
    expect(container.querySelectorAll(".ui-overflow-menu.is-open")).toHaveLength(0);
    expect(within(container).queryByRole("button", {name: /^Editar /})).not.toBeInTheDocument();
    rerender(<StatementLedger {...props} />);
    expect(opened()).toHaveLength(0);
    fireEvent.click(triggers()[0]);
    const trigger = triggers()[0];
    trigger.focus();
    rerender(<StatementLedger {...props} items={props.items.map((item) => ({...item}))} />);
    expect(opened()).toHaveLength(1);
    expect(triggers()[0]).toBe(trigger);
    expect(trigger).toHaveFocus();
    rerender(<StatementLedger {...props} privateAmounts items={props.items.map((item) => ({...item, description: item.description + " actualizado"}))} />);
    expect(opened()).toHaveLength(1);
    const firstRow = container.querySelector(`[data-ledger-item-id="${props.items[0].id}"]`);
    rerender(<StatementLedger {...props} items={[...props.items].reverse()} />);
    expect(opened()).toHaveLength(1);
    expect(opened()[0]).toContainElement(trigger);
    expect(container.querySelector(`[data-ledger-item-id="${props.items[0].id}"]`)).toBe(firstRow);
    expect(trigger).toHaveFocus();
    rerender(<StatementLedger {...props} />);
    expect(opened()).toHaveLength(1);
    expect(triggers()[0]).toBe(trigger);
    rerender(<StatementLedger {...props} items={props.items.slice(1)} />);
    expect(opened()).toHaveLength(0);

    cleanup();
    const noAction = render(<StatementLedger items={ledgerFixtures.slice(0, 1)} capabilitiesFor={() => ({edit: true, archive: true, reopen: true})} privateAmounts={false} selectionMode={false} selectedIds={[]} onSelect={() => undefined} />);
    expect(noAction.container.querySelector(".ui-statement-ledger__menu")).not.toBeInTheDocument();
    expect(noAction.container.querySelector(".ui-overflow-menu__trigger")).not.toBeInTheDocument();

    for (const [label, action] of [["Editar", "edit"], ["Archivar", "archive"], ["Reabrir", "reopen"]] as const) {
      cleanup();
      let renderedContainer!: HTMLElement;
      const onAction = vi.fn(() => expect(renderedContainer.querySelector(".ui-overflow-menu.is-open")).toBeNull());
      const rendered = render(<StatementLedger items={ledgerFixtures.slice(0, 1)} capabilitiesFor={() => ({edit: true, archive: true, reopen: true})} privateAmounts={false} selectionMode={false} selectedIds={[]} onSelect={() => undefined} onAction={onAction} />);
      renderedContainer = rendered.container;
      fireEvent.click(renderedContainer.querySelector(".ui-overflow-menu__trigger")!);
      fireEvent.click(screen.getByRole("button", {name: new RegExp(`^${label} `)}));
      expect(onAction).toHaveBeenCalledExactlyOnceWith(ledgerFixtures[0].id, action);
    }

    cleanup();
    const headerProps = {summary: {income: 10, expense: -5, net: 999}, privateAmounts: false};
    const header = render(<LedgerHeader {...headerProps} />);
    expect(screen.getByText("Neto operativo")).toBeInTheDocument();
    expect(screen.getByLabelText(`Neto operativo: ${euro(999)}`, {normalizer: (value) => value})).toBeInTheDocument();
    expect(header.container.querySelectorAll("h1")).toHaveLength(0);
    header.rerender(<LedgerHeader {...headerProps} privateAmounts />);
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(3);
    expect(header.container.textContent).not.toContain(euro(999));
    expect(header.container.innerHTML).not.toContain(euro(10));
    header.rerender(<LedgerHeader {...headerProps} summary={{income: 0, expense: 0, net: 0}} />);
    expect(screen.getByLabelText(`Neto operativo: ${euro(0)}`, {normalizer: (value) => value})).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    for (const summary of [{income: 123, expense: -45, net: 999}, {income: -10, expense: 20, net: -999}]) {
      cleanup();
      render(<LedgerHeader summary={summary} privateAmounts={false} />);
      for (const [label, value] of [["Ingresos", summary.income], ["Gastos", summary.expense], ["Neto operativo", summary.net]] as const) {
        expect(screen.getByLabelText(`${label}: ${euro(value)}`, {normalizer: (text) => text}).textContent).toBe(euro(value));
      }
    }
  });

  it("only offers attachments when there is no dispatcher for row actions", () => {
    const item = {...ledgerFixtures[0], attachmentCount: 1};
    const onOpenAttachments = vi.fn();
    render(<StatementLedger
      items={[item]}
      capabilitiesFor={() => ({edit: true, archive: true, reopen: true, allocate: true})}
      privateAmounts
      selectionMode={false}
      selectedIds={[]}
      onSelect={vi.fn()}
      onOpenAttachments={onOpenAttachments}
    />);
    const trigger = screen.getByRole("button", {name: `Acciones para ${item.description}`});
    fireEvent.click(trigger);
    const attachment = within(screen.getByRole("group")).getByRole("button");
    expect(attachment).toHaveAccessibleName(`Ver adjuntos de ${item.description}`);
    fireEvent.click(attachment);
    expect(onOpenAttachments).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(trigger).toHaveFocus();
  });

  it("keeps recent account rows read-only and updates the amount label when the language changes", () => {
    const transfer = {...ledgerFixtures[2], kind: "transfer", category: null} as const;
    const {rerender} = render(<TransactionRow item={transfer} />);
    expect(screen.getByLabelText(/^Traspaso: -63,42/)).toBeVisible();
    expect(screen.getByText("Enable Banking")).toBeVisible();
    act(() => { setLocale("en", {persist: false}); });
    expect(screen.getByLabelText(/^Transfer: /)).toHaveTextContent("63.42");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    rerender(<TransactionRow item={transfer} privateAmounts />);
    expect(screen.getByLabelText("Hidden amount")).toBeVisible();
    expect(screen.getByRole("article").outerHTML).not.toContain("63.42");
  });

  it("preserves statement action order, privacy and focus when an action keeps the menu open", () => {
    const item = {...ledgerFixtures[0], attachmentCount: 1};
    const capabilities = {edit: true, archive: true, reopen: true, allocate: true};
    const onAction = vi.fn();
    const onOpenAttachments = vi.fn();
    const open = () => {
      const trigger = screen.getByRole("button", {name: `Acciones para ${item.description}`});
      fireEvent.click(trigger);
      return trigger;
    };
    const labels = () => within(screen.getByRole("group")).getAllByRole("button").map((button) => button.textContent);
    render(<StatementLedger items={[item]} capabilitiesFor={() => capabilities} privateAmounts selectionMode={false}
      selectedIds={[]} onSelect={vi.fn()} onAction={onAction} keepActionMenuOpen onOpenAttachments={onOpenAttachments} />);
    const trigger = open();
    expect(labels()).toEqual(["Editar", "Archivar", "Reabrir", "Distribuir categorías", "1 adjunto"]);
    fireEvent.click(screen.getByRole("button", {name: /^Distribuir categorías /}));
    expect(onAction).toHaveBeenLastCalledWith(item.id, "allocate");
    const archive = screen.getByRole("button", {name: /^Archivar /});
    expect(archive).toHaveAccessibleDescription(/importe oculto/);
    fireEvent.click(archive);
    expect(archive).toHaveFocus();
    expect(onAction).toHaveBeenLastCalledWith(item.id, "archive");
    fireEvent.click(screen.getByRole("button", {name: /^Ver adjuntos de /}));
    expect(onOpenAttachments).toHaveBeenCalledWith(item.id);
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("enforces LedgerStates (empty/loading/error) and LedgerPagination contracts", () => {
    for (const {detail, action} of [
      {detail: undefined, action: false},
      {detail: "Cambia los filtros.", action: false},
      {detail: undefined, action: true},
      {detail: "Cambia los filtros.", action: true},
    ]) {
      cleanup();
      const onAction = vi.fn();
      const {container} = render(<LedgerEmptyState title="Sin movimientos" detail={detail} action={action ? {label: "Volver", onAction} : undefined} />);
      const section = screen.getByRole("region", {name: "Sin movimientos"});
      expect(section).not.toHaveAttribute("aria-live");
      expect(container.querySelectorAll("p")).toHaveLength(detail ? 1 : 0);
      if (detail) expect(section).toHaveAccessibleDescription(detail);
      else expect(section).not.toHaveAttribute("aria-describedby");
      if (action) {
        fireEvent.click(screen.getByRole("button", {name: "Volver"}));
        expect(onAction).toHaveBeenCalledOnce();
      } else expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(container.querySelector("[autofocus], .panel")).toBeNull();
    }

    cleanup();
    const {rerender: rerenderEmpty} = render(<LedgerEmptyState title="Sin coincidencias" detail="Cambia los filtros." />);
    expect(screen.getByRole("heading", {name: "Sin coincidencias"})).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    const onRecover = vi.fn();
    rerenderEmpty(<LedgerEmptyState title="Sin coincidencias" detail="Cambia los filtros." action={{label: "Limpiar filtros", onAction: onRecover}} />);
    fireEvent.click(screen.getByRole("button", {name: "Limpiar filtros"}));
    expect(onRecover).toHaveBeenCalledOnce();

    cleanup();
    const loading = render(<LedgerLoadingState label="Cargando extracto…" />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Cargando extracto…")).toBeInTheDocument();
    expect(loading.container.querySelectorAll(".ui-ledger-loading-state__row")).toHaveLength(4);
    expect(loading.container.querySelector(".ui-ledger-loading-state__rows")).toHaveAttribute("aria-hidden", "true");
    expect(loading.container.querySelector(".panel")).not.toBeInTheDocument();

    cleanup();
    const errorNoRetry = render(<LedgerErrorState message="Vuelve más tarde." />);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(errorNoRetry.container.querySelector("[autofocus], [aria-live]")).toBeNull();

    cleanup();
    const onRetry = vi.fn();
    render(<LedgerErrorState message="La red no responde." onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("La red no responde.");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(onRetry).toHaveBeenCalledOnce();

    for (const {numPages, page, expected} of [
      {numPages: 4, page: 3, expected: [1, 2, 3, 4]},
      {numPages: 6, page: 3, expected: [1, 2, 3, 4, 5, 6]},
      {numPages: 24, page: 3, expected: [1, 2, 3, "ellipsis", 24]},
      {numPages: 24, page: 7, expected: [1, "ellipsis", 6, 7, 8, "ellipsis", 24]},
      {numPages: 24, page: 23, expected: [1, "ellipsis", 22, 23, 24]},
    ] as const) {
      expect(getLedgerPaginationItems(numPages, page)).toEqual(expected);
    }

    cleanup();
    const props = {page: 2, numPages: 4, itemFrom: 9, itemTo: 16, totalItems: 32, hasPrevious: true, hasNext: true, onPrevious: vi.fn(), onNext: vi.fn(), onPageChange: vi.fn()};
    const paginationFocus = render(<LedgerPagination {...props} />);
    screen.getByRole("button", {name: "Página siguiente"}).focus();
    paginationFocus.rerender(<LedgerPagination {...props} hasNext={false} />);
    expect(screen.getByRole("button", {name: "Ir a página 2"})).toHaveFocus();
    screen.getByRole("button", {name: "Página anterior"}).focus();
    paginationFocus.rerender(<LedgerPagination {...props} hasPrevious={false} />);
    expect(screen.getByRole("button", {name: "Ir a página 2"})).toHaveFocus();

    cleanup();
    const onPrevious = vi.fn(), onNext = vi.fn(), onPageChange = vi.fn();
    render(<><input aria-label="Fuera" /><LedgerPagination page={2} numPages={4} itemFrom={9} itemTo={16} totalItems={32} hasPrevious={false} hasNext={false} onPrevious={onPrevious} onNext={onNext} onPageChange={onPageChange} /></>);
    expect(screen.getByRole("button", {name: "Página anterior"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Página siguiente"})).toBeDisabled();
    for (const key of ["Home", "End", "PageUp", "PageDown"]) fireEvent.keyDown(screen.getByLabelText("Fuera"), {key});
    for (const key of ["PageUp", "PageDown"]) fireEvent.keyDown(screen.getByRole("button", {name: "Ir a página 2"}), {key});
    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(onPageChange).not.toHaveBeenCalled();

    cleanup();
    const prev2 = vi.fn(), next2 = vi.fn(), page2 = vi.fn();
    render(<LedgerPagination page={1} numPages={4} itemFrom={1} itemTo={8} totalItems={29} hasPrevious={false} hasNext onPrevious={prev2} onNext={next2} onPageChange={page2} />);
    const pagination = screen.getByRole("navigation", {name: "Páginas de movimientos"});
    expect(pagination).toHaveTextContent("1–8 de 29 movimientos");
    expect(screen.getByRole("button", {name: "Ir a página 1"})).toHaveAttribute("aria-current", "page");
    expect(screen.getAllByRole("button", {name: /Ir a página/})).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", {name: "Página anterior"}));
    const nextButton = screen.getByRole("button", {name: "Página siguiente"});
    expect(nextButton).toHaveAttribute("aria-keyshortcuts", "PageDown End");
    fireEvent.click(nextButton);
    fireEvent.keyDown(nextButton, {key: "PageDown"});
    fireEvent.keyDown(screen.getByRole("button", {name: "Ir a página 1"}), {key: "End"});
    expect(page2).toHaveBeenCalledExactlyOnceWith(4);
    fireEvent.click(screen.getByRole("button", {name: "Ir a página 4"}));
    expect(prev2).not.toHaveBeenCalled();
    expect(next2).toHaveBeenCalledTimes(2);
    expect(page2.mock.calls).toEqual([[4], [4]]);

    cleanup();
    const page3 = vi.fn();
    render(<LedgerPagination page={7} numPages={24} itemFrom={49} itemTo={56} totalItems={192} hasPrevious hasNext onPrevious={vi.fn()} onNext={vi.fn()} onPageChange={page3} />);
    expect(screen.queryByText("Página", {exact: true})).not.toBeInTheDocument();
    const currentPage = screen.getByRole("button", {name: "Ir a página 7"});
    expect(currentPage).toHaveAttribute("aria-current", "page");
    currentPage.focus();
    expect(currentPage).toHaveFocus();
    expect(screen.getAllByText("…")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", {name: "Ir a página 8"}));
    expect(page3).toHaveBeenCalledWith(8);
  });
});
