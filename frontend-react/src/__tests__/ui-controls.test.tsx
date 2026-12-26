import {createRef, type MouseEvent} from "react";
import {cleanup, fireEvent, render, screen} from "@testing-library/react";
import {describe, expect, it, vi} from "vitest";
import {Button, ButtonLink, IconButton, TextButton, TextLink} from "../ui/controls/Button";
import {DecimalInput, FormField, Input, Select, Textarea} from "../ui/controls/FormField";
import {OverflowMenu, OverflowMenuItem} from "../ui/controls/OverflowMenu";
import {SegmentedControl, SegmentedItem} from "../ui/controls/SegmentedControl";
import {PageHeader} from "../ui/layout/PageHeader";

describe("stable UI controls and layout", () => {
  it("preserves decimal separators in form data and enforces the original amount limits", () => {
    const {container, rerender} = render(<form><DecimalInput range="positive" name="amount" required /></form>);
    const field = screen.getByRole("textbox");
    expect(field).toHaveAttribute("inputmode", "decimal");
    for (const value of ["2,80", "2.80"]) {
      fireEvent.change(field, {target: {value}});
      expect(field).toBeValid();
      expect(new FormData(container.querySelector("form")!).get("amount")).toBe("2.80");
    }
    for (const value of ["", "0,00", "-1", "2,801", "2.8,0", "2e2"]) {
      fireEvent.change(field, {target: {value}});
      expect(field).toBeInvalid();
    }
    rerender(<form><DecimalInput range="signed" /></form>);
    fireEvent.change(field, {target: {value: "-2,80"}});
    expect(field).toBeValid();
    rerender(<form><DecimalInput range="nonnegative" /></form>);
    expect(field).toBeInvalid();
    fireEvent.change(field, {target: {value: "0"}});
    expect(field).toBeValid();
    rerender(<form><DecimalInput range="percentage" /></form>);
    fireEvent.change(field, {target: {value: "100,00"}});
    expect(field).toBeValid();
    fireEvent.change(field, {target: {value: "100,01"}});
    expect(field).toBeInvalid();
  });

  it("exposes the native form controls through refs and retains the caller's attributes", () => {
    const input = createRef<HTMLInputElement>();
    const select = createRef<HTMLSelectElement>();
    const textarea = createRef<HTMLTextAreaElement>();
    const {unmount} = render(<>
      <Input ref={input} className="consumer" aria-label="Nombre" required />
      <Select ref={select} className="consumer" aria-label="Tipo" disabled />
      <Textarea ref={textarea} className="consumer" aria-label="Notas" rows={3} />
    </>);
    expect(input.current).toBe(screen.getByLabelText("Nombre"));
    expect(input.current).toBeRequired();
    expect(select.current).toBe(screen.getByLabelText("Tipo"));
    expect(select.current).toBeDisabled();
    expect(textarea.current).toBe(screen.getByLabelText("Notas"));
    expect(textarea.current).toHaveAttribute("rows", "3");
    for (const ref of [input, select, textarea]) expect(ref.current).toHaveClass("consumer");
    unmount();
    for (const ref of [input, select, textarea]) expect(ref.current).toBeNull();
  });

  it("preserves Button/Link semantics, FormField/Select/SegmentedControl contracts, and PageHeader slots", () => {
    render(<Button variant="primary" fullWidth className="consumer-hook">Guardar</Button>);
    const button = screen.getByRole("button", {name: "Guardar"});
    expect(button).toHaveClass("ui-button", "ui-button--primary", "ui-button--full", "consumer-hook");
    expect(button).toHaveAttribute("type", "button");

    cleanup();
    render(<Button loading loadingLabel="Guardando…">Guardar</Button>);
    const loadingButton = screen.getByRole("button", {name: "Guardando…"});
    expect(loadingButton).toBeDisabled();
    expect(loadingButton).toHaveAttribute("aria-busy", "true");

    cleanup();
    render(<IconButton aria-label="Buscar" variant="subtle"><span aria-hidden="true">?</span></IconButton>);
    expect(screen.getByRole("button", {name: "Buscar"})).toHaveClass("ui-icon-button", "ui-icon-button--subtle");

    cleanup();
    render(<ButtonLink href="/export" variant="secondary">Exportar</ButtonLink>);
    expect(screen.getByRole("link", {name: "Exportar"})).toHaveClass("ui-button", "ui-button--secondary");

    cleanup();
    render(<><TextButton>Reintentar</TextButton><TextLink href="/movimientos">Ver movimientos</TextLink></>);
    expect(screen.getByRole("button", {name: "Reintentar"})).toHaveClass("ui-text-button");
    expect(screen.getByRole("link", {name: "Ver movimientos"})).toHaveClass("ui-text-button");

    cleanup();
    render(<FormField label="Importe" hint="EUR" error={<small role="alert">Importe inválido</small>}><Input aria-invalid="true" /></FormField>);
    expect(screen.getByText("Importe")).toBeInTheDocument();
    expect(screen.getByText("EUR")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Importe inválido");
    expect(screen.getByRole("textbox")).toHaveClass("ui-input");

    cleanup();
    render(<FormField label="Tipo"><Select defaultValue="expense"><option value="expense">Gasto</option><option value="income">Ingreso</option></Select></FormField>);
    expect(screen.getByRole("combobox", {name: "Tipo"})).toHaveValue("expense");

    cleanup();
    const onSelect = vi.fn();
    render(<SegmentedControl aria-label="Filtro"><SegmentedItem selected={false} onClick={onSelect}>Atención</SegmentedItem><SegmentedItem selected>Todos</SegmentedItem></SegmentedControl>);
    const attention = screen.getByRole("button", {name: "Atención"});
    fireEvent.click(attention);
    expect(onSelect).toHaveBeenCalledOnce();
    expect(attention).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", {name: "Todos"})).toHaveAttribute("aria-pressed", "true");

    cleanup();
    render(<PageHeader title="Movimientos" description="Consulta y filtra movimientos." />);
    expect(screen.getByRole("heading", {level: 1, name: "Movimientos"})).toBeInTheDocument();
    expect(screen.getByText("Consulta y filtra movimientos.")).toBeInTheDocument();

    cleanup();
    render(
      <PageHeader title="Cuentas" actions={<button type="button">Añadir</button>}>
        <div aria-label="Resumen de cuentas">Resumen</div>
      </PageHeader>,
    );
    expect(screen.getByRole("button", {name: "Añadir"})).toBeInTheDocument();
    expect(screen.getByLabelText("Resumen de cuentas")).toBeInTheDocument();
  });

  it("respects the active dialog, keeps controlled callbacks fresh and closes links before navigation", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const onNavigate = vi.fn((event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      expect(latest).toHaveBeenLastCalledWith(false);
      expect(screen.getByRole("button", {name: "Acciones"})).toHaveFocus();
    });
    const menu = (onOpenChange: (open: boolean) => void) => <>
      <OverflowMenu label="Acciones" open onOpenChange={onOpenChange}>
        <OverflowMenuItem as="a" href="#sintetico" onClick={onNavigate}>Ver operación</OverflowMenuItem>
      </OverflowMenu>
      <dialog open><button>Dentro del diálogo</button></dialog>
    </>;
    const {rerender} = render(menu(first));
    rerender(menu(latest));
    const inside = screen.getByRole("button", {name: "Dentro del diálogo"});
    fireEvent.pointerDown(inside);
    fireEvent.keyDown(inside, {key: "Escape"});
    expect(latest).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(latest).toHaveBeenCalledExactlyOnceWith(false);
    expect(first).not.toHaveBeenCalled();
    latest.mockClear();
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link"));
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(latest).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("handles OverflowMenu close on Escape, action click, and outside pointerdown", () => {
    render(<OverflowMenu label="Acciones de Cuenta diaria"><OverflowMenuItem>Editar</OverflowMenuItem></OverflowMenu>);
    let trigger = screen.getByRole("button", {name: "Acciones de Cuenta diaria"});
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(screen.getByRole("group", {name: "Acciones de Cuenta diaria"}), {key: "Escape"});
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("button", {name: "Editar"})).not.toBeInTheDocument();

    cleanup();
    const onAction = vi.fn();
    render(<OverflowMenu label="Acciones de Cuenta diaria"><OverflowMenuItem onClick={onAction}>Editar</OverflowMenuItem></OverflowMenu>);
    trigger = screen.getByRole("button", {name: "Acciones de Cuenta diaria"});
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    expect(onAction).toHaveBeenCalledOnce();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();

    cleanup();
    render(<><OverflowMenu label="Acciones de Cuenta diaria"><OverflowMenuItem>Editar</OverflowMenuItem></OverflowMenu><button>Fuera</button></>);
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Cuenta diaria"}));
    fireEvent.pointerDown(screen.getByRole("button", {name: "Fuera"}));
    expect(screen.getByRole("button", {name: "Acciones de Cuenta diaria"})).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", {name: "Editar"})).not.toBeInTheDocument();
  });
});
