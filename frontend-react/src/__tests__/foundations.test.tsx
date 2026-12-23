import {act, cleanup, fireEvent, render, renderHook, screen} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {useState} from "react";
import {ActionSheet} from "../ui/layout/ActionSheet";
import {FieldError} from "../shared/components/FieldError";
import {ViewLoadError} from "../shared/components/ViewLoadError";
import {useStoredBoolean} from "../shared/hooks/useStoredBoolean";
import {errorMessage} from "../shared/lib/errors";

describe("shared foundations", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("handles useStoredBoolean, FieldError, ViewLoadError, ActionSheet focus restoration, and errorMessage", async () => {
    const {result, unmount} = renderHook(() => useStoredBoolean("test.preference", false));
    expect(result.current[0]).toBe(false);
    act(() => result.current[1](true));
    expect(result.current[0]).toBe(true);
    expect(window.localStorage.getItem("test.preference")).toBe("true");
    act(() => result.current[1]((current) => !current));
    expect(result.current[0]).toBe(false);
    expect(window.localStorage.getItem("test.preference")).toBe("false");
    unmount();

    window.localStorage.setItem("test.preference", "true");
    const restored = renderHook(() => useStoredBoolean("test.preference", false));
    expect(restored.result.current[0]).toBe(true);
    restored.unmount();

    cleanup();
    const {container, rerender} = render(<FieldError name="amount" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<FieldError name="amount" errors={{amount: ["Es obligatorio.", "Debe ser positivo."]}} />);
    expect(screen.getByText("Es obligatorio. Debe ser positivo.")).toHaveClass("field-error");

    cleanup();
    const onRetry = vi.fn();
    render(<ViewLoadError title="Estadísticas" message="No disponible" onRetry={onRetry} />);
    expect(screen.getByRole("heading", {name: "Estadísticas"})).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("No disponible");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(onRetry).toHaveBeenCalledOnce();

    cleanup();
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <button aria-haspopup="dialog" onClick={() => setOpen(true)}>Editar categoría</button>
        {open && <ActionSheet title="Editar categoría" onClose={() => setOpen(false)}>
          <input aria-label="Nombre" />
          <button onClick={() => setOpen(false)}>Guardar y cerrar</button>
        </ActionSheet>}
      </>;
    }
    render(<Harness />);
    const opener = screen.getByRole("button", {name: "Editar categoría"});
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByLabelText("Nombre")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Guardar y cerrar"}));
    expect(opener).toHaveFocus();
    fireEvent.click(opener);
    fireEvent(screen.getByRole("dialog", {name: "Editar categoría"}), new Event("cancel", {cancelable: true}));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();

    expect(errorMessage(new Error("Detalle"), "Fallback")).toBe("Detalle");
    expect(errorMessage("Detalle", "Fallback")).toBe("Fallback");
  });
});
