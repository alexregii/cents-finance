import {act, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {TransactionEditor, type TransactionEditorInput} from "../ui/finance/TransactionEditor";

const input: TransactionEditorInput = {
  kind: "expense", amount: "12", date: "2026-10-10", description: "Prueba",
  account: "1", category: "3", refund_for: "", notes: "", tag_names: "",
};

const props = {
  title: "Movimiento", submitLabel: "Guardar", input,
  accounts: [{id: 1, name: "Principal"}, {id: 2, name: "Cerrada", disabled: true}],
  categoriesByKind: {expense: [{id: 3, kind: "expense", display_name: "Transporte", color: "#345678"}], income: []},
  allowedKinds: ["expense", "income", "transfer"],
  onChange: vi.fn(), onSubmit: vi.fn(),
} as const;

afterEach(() => {
  vi.clearAllMocks();
});

describe("TransactionEditor", () => {
  it("keeps keyboard selection in Tipo when a previous error remains visible", () => {
    vi.useFakeTimers();
    try {
      const errors = {amount: ["Revisa el importe."]};
      const editor = (kind: TransactionEditorInput["kind"]) => (
        <TransactionEditor {...props} input={{...input, kind}} errors={errors} />
      );
      const {rerender} = render(editor("expense"));
      act(() => vi.advanceTimersToNextFrame());
      expect(screen.getByRole("textbox", {name: /^Importe/})).toHaveFocus();
      const type = screen.getByRole("combobox", {name: "Tipo"});
      type.focus();
      for (const kind of ["income", "transfer"] as const) {
        fireEvent.change(type, {target: {value: kind}});
        expect(props.onChange).toHaveBeenLastCalledWith("kind", kind);
        rerender(editor(kind));
        act(() => vi.advanceTimersToNextFrame());
        expect(type).toHaveFocus();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects keyboard focus moved after validation but before the next frame", () => {
    vi.useFakeTimers();
    try {
      render(<TransactionEditor {...props} errors={{amount: ["Revisa el importe."]}} />);
      const type = screen.getByRole("combobox", {name: "Tipo"});
      type.focus();
      act(() => vi.advanceTimersToNextFrame());
      expect(type).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps transfer accounts independent and focuses the first reported error after saving", async () => {
    const transfer = {...input, kind: "transfer", source_account: "1"} as const;
    const errors = {target_account: ["Selecciona destino.", "Debe ser distinto."], amount: ["Revisa el importe."]};
    const editor = (saving: boolean) => <TransactionEditor {...props} input={transfer} saving={saving} errors={errors} />;
    const {rerender} = render(editor(true));
    const source = screen.getByRole("combobox", {name: "Origen"});
    const target = screen.getByRole("combobox", {name: /^Destino/});
    expect(source).toHaveValue("1");
    expect(target).toHaveValue("");
    expect(target).toHaveAttribute("aria-invalid", "true");
    expect(target).toHaveAccessibleDescription("Selecciona destino. Debe ser distinto.");
    expect(source).not.toHaveAttribute("aria-invalid");
    expect(target).not.toHaveFocus();
    for (const select of [source, target]) expect(within(select).getByRole("option", {name: "Cerrada"})).toBeDisabled();
    rerender(editor(false));
    await waitFor(() => expect(target).toHaveFocus());
    fireEvent.change(target, {target: {value: "1"}});
    expect(props.onChange).toHaveBeenLastCalledWith("target_account", "1");
    expect(screen.queryByRole("group", {name: "Cuentas rápidas"})).toBeNull();
  });

  it("keeps an older refund visible and lets the user unlink it outside the recent candidates", () => {
    const income = {...input, kind: "income", refund_for: "237"} as const;
    const {rerender} = render(<TransactionEditor {...props} input={income} />);
    const picker = screen.getByLabelText("Reembolso de gasto");
    expect(picker).toHaveDisplayValue("Gasto vinculado #237");
    fireEvent.change(picker, {target: {value: ""}});
    expect(props.onChange).toHaveBeenCalledWith("refund_for", "");
    rerender(<TransactionEditor {...props} input={income}
      refundCandidates={[{id: 237, kind: "expense", amount: 1, date: input.date, description: "Taxi"}]} />);
    expect(picker).toHaveDisplayValue(/Taxi/);
    expect(screen.queryByText("Gasto vinculado #237")).not.toBeInTheDocument();
  });

  it("distinguishes quick picks, injected categories, refunds and the secondary-only editor", () => {
    const {rerender} = render(<TransactionEditor {...props} />);
    expect(screen.getByRole("button", {name: "Principal", pressed: true})).toBeVisible();
    expect(screen.getByRole("button", {name: "Transporte", pressed: true})).toBeVisible();
    expect(screen.getByRole("button", {name: "Cerrada"})).toBeDisabled();
    rerender(<TransactionEditor {...props} input={{...input, account: "", category: ""}} />);
    fireEvent.click(screen.getByRole("button", {name: "Principal", pressed: false}));
    expect(props.onChange).toHaveBeenLastCalledWith("account", "1");
    fireEvent.click(screen.getByRole("button", {name: "Transporte", pressed: false}));
    expect(props.onChange).toHaveBeenLastCalledWith("category", "3");
    rerender(<TransactionEditor {...props} input={{...input, kind: "income"}} categoryEditor={<p>Partidas</p>}
      refundCandidates={[{id: "r1", kind: "expense", amount: 12, date: input.date, description: "Billete"}]} />);
    expect(screen.getByText("Partidas")).toBeVisible();
    expect(screen.queryByRole("group", {name: "Categorías rápidas"})).toBeNull();
    fireEvent.change(screen.getByLabelText("Reembolso de gasto"), {target: {value: "r1"}});
    expect(props.onChange).toHaveBeenLastCalledWith("refund_for", "r1");
    rerender(<TransactionEditor {...props} secondaryOnly />);
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.change(screen.getByLabelText("Notas"), {target: {value: "Viaje"}});
    expect(props.onChange).toHaveBeenLastCalledWith("notes", "Viaje");
  });

  it("links each error to its own form and preserves the file selection", () => {
    const onAttachmentChange = vi.fn();
    const file = new File(["test"], "prueba.pdf", {type: "application/pdf"});
    const {container} = render(<>
      <TransactionEditor {...props} errors={{amount: ["Primero."]}} />
      <TransactionEditor {...props} errors={{amount: ["Segundo."], attachment: ["Formato inválido."]}}
        showAttachment attachment={file} onAttachmentChange={onAttachmentChange} />
    </>);
    const [first, second] = screen.getAllByRole("textbox", {name: /^Importe/});
    expect(first).toHaveAccessibleDescription("Primero.");
    expect(second).toHaveAccessibleDescription("Segundo.");
    const attachment = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(attachment).toHaveAccessibleName("Ticket o factura");
    expect(screen.getByText(file.name)).toBeVisible();
    expect(attachment).toHaveAccessibleDescription("Formato inválido.");
    fireEvent.change(attachment, {target: {files: [file]}});
    expect(onAttachmentChange).toHaveBeenLastCalledWith(file);
    fireEvent.change(attachment, {target: {files: []}});
    expect(onAttachmentChange).toHaveBeenLastCalledWith(null);
  });

  it("focuses the first reported error with a mounted field, including file errors", () => {
    const errors = {
      non_field_errors: ["Revisa los datos."],
      category: ["Sin categoría."],
      notes: [],
      attachment: ["Archivo no admitido."],
      amount: ["Falta el importe."],
    };
    vi.useFakeTimers();
    try {
      const editor = (showAttachment: boolean) => (
        <TransactionEditor {...props} categoryEditor={<p>Partidas</p>} errors={errors} showAttachment={showAttachment} />
      );
      const {container, rerender} = render(editor(true));
      const attachment = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      act(() => vi.advanceTimersToNextFrame());
      expect(attachment).toHaveFocus();
      expect(attachment).toHaveAttribute("aria-invalid", "true");
      expect(attachment).toHaveAccessibleDescription("Archivo no admitido.");
      rerender(editor(false));
      act(() => vi.advanceTimersToNextFrame());
      expect(screen.getByRole("textbox", {name: /^Importe/})).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("corrects scroll drift once for a new error, then only after the previous error clears", async () => {
    const scroller = document.createElement("div");
    const previous = Object.getOwnPropertyDescriptor(document, "scrollingElement");
    Object.defineProperty(document, "scrollingElement", {value: scroller, configurable: true});
    try {
      const editor = (saving: boolean, submitError?: string) => <TransactionEditor {...props} saving={saving} submitError={submitError} />;
      const {rerender} = render(editor(false));
      const submit = screen.getByRole("button", {name: "Guardar"});
      submit.focus();
      let top = 100;
      vi.spyOn(submit, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 100, 40));
      for (const [priorError, expectedScroll] of [[undefined, 25], ["Error", 25], [undefined, 50]] as const) {
        await act(async () => { fireEvent.click(submit); });
        rerender(editor(true, priorError));
        top += 25;
        rerender(editor(false, "Error"));
        expect(scroller.scrollTop).toBe(expectedScroll);
        expect(submit).toHaveFocus();
      }
    } finally {
      if (previous) Object.defineProperty(document, "scrollingElement", previous);
      else Reflect.deleteProperty(document, "scrollingElement");
    }
  });

  it("describes errors on the focused optional field even when the main editor is hidden", async () => {
    const errors = {amount: ["Revisa el importe."], notes: ["Acorta la nota."], tag_names: ["Etiqueta no válida."]};
    const {rerender} = render(<TransactionEditor {...props} secondaryOnly errors={errors} />);
    const notes = screen.getByRole("textbox", {name: /^Notas/});
    const tags = screen.getByRole("textbox", {name: /^Etiquetas/});
    await waitFor(() => expect(notes).toHaveFocus());
    expect(notes).toHaveAccessibleDescription("Acorta la nota.");
    expect(tags).toHaveAccessibleDescription("Etiqueta no válida.");
    expect(tags).toHaveAttribute("aria-invalid", "true");
    rerender(<TransactionEditor {...props} secondaryOnly errors={{tag_names: []}} />);
    expect(notes).not.toHaveAttribute("aria-invalid");
    expect(tags).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks reentrant submissions even before the saving prop updates and allows retry", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const onSubmit = vi.fn(() => pending);
    const {rerender} = render(<TransactionEditor {...props} onSubmit={onSubmit} />);
    const submit = screen.getByRole("button", {name: "Guardar"});
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    rerender(<TransactionEditor {...props} onSubmit={onSubmit} saving showAttachment />);
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByLabelText("Importe")).toBeDisabled();
    expect(screen.getByLabelText("Notas")).toBeDisabled();
    expect(screen.getByLabelText("Ticket o factura")).toBeDisabled();
    expect(screen.getByRole("button", {name: "Principal"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Transporte"})).toBeDisabled();
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    rerender(<TransactionEditor {...props} onSubmit={onSubmit} submitError="Vuelve a intentarlo" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Vuelve a intentarlo");
    expect(screen.getByLabelText("Importe")).toBeEnabled();
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });
});
