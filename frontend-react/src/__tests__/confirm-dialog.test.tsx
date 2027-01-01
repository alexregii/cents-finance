import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {StrictMode, useState} from "react";
import {ConfirmDialog} from "../shared/components/ConfirmDialog";

function resetScenario() {
  cleanup();
  document.querySelectorAll("[data-dialog-trigger]").forEach((node) => node.remove());
}

afterEach(resetScenario);

describe("ConfirmDialog", () => {
  it.each(["button", "message"])("uses the latest %s destination and callbacks under StrictMode", async (destination) => {
    const opener = document.createElement("button");
    const replacement = document.createElement(destination === "button" ? "button" : "div");
    if (destination === "message") replacement.tabIndex = -1;
    for (const target of [opener, replacement]) {
      target.dataset.dialogTrigger = "true";
      document.body.append(target);
    }
    opener.focus();
    const first = vi.fn();
    const second = vi.fn();
    const dialog = (onCancel: () => void, target: HTMLElement) => <StrictMode>
      <ConfirmDialog title="Eliminar cuenta" description="No se puede deshacer." confirmLabel="Eliminar"
        onConfirm={vi.fn()} onCancel={onCancel} returnFocusTarget={() => target} />
    </StrictMode>;
    const panel = render(dialog(first, opener));
    panel.rerender(dialog(second, replacement));
    fireEvent.keyDown(document, {key: "Escape"});
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    panel.unmount();
    await waitFor(() => expect(replacement).toHaveFocus());
  });

  it("traps focus, requires explicit confirmation, blocks duplicate pending submits, and preserves accessible retry on error", async () => {
    const trigger = document.createElement("button");
    trigger.dataset.dialogTrigger = "true";
    document.body.append(trigger);
    trigger.focus();
    const onCancel = vi.fn();
    const trapped = render(
      <ConfirmDialog title="Eliminar cuenta" description="No se puede deshacer." confirmLabel="Eliminar" onConfirm={() => undefined} onCancel={onCancel} />,
    );
    expect(screen.getByRole("dialog", {name: "Eliminar cuenta"})).toHaveAttribute("aria-modal", "true");
    const cancel = screen.getByRole("button", {name: "Cancelar"});
    const confirm = screen.getByRole("button", {name: "Eliminar"});
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(document, {key: "Tab", shiftKey: true});
    expect(confirm).toHaveFocus();
    fireEvent.keyDown(document, {key: "Tab"});
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(document, {key: "Escape"});
    expect(onCancel).toHaveBeenCalledOnce();
    trapped.unmount();
    await waitFor(() => expect(trigger).toHaveFocus());

    resetScenario();
    const onExplicitConfirm = vi.fn(async () => undefined);
    const onExplicitCancel = vi.fn();
    render(
      <ConfirmDialog title="Eliminar regla" description="La automatización dejará de aplicarse." confirmLabel="Eliminar regla" onConfirm={onExplicitConfirm} onCancel={onExplicitCancel} />,
    );
    expect(onExplicitConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Eliminar regla"}));
    await waitFor(() => expect(onExplicitConfirm).toHaveBeenCalledOnce());
    expect(onExplicitCancel).toHaveBeenCalledOnce();

    resetScenario();
    let releaseAction!: () => void;
    const actionGate = new Promise<void>((resolve) => {releaseAction = resolve;});
    const onPendingConfirm = vi.fn(() => actionGate);
    const onPendingCancel = vi.fn();
    function PendingHarness() {
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setOpen(true);}}>Eliminar presupuesto</button>
        {open ? <ConfirmDialog
          title="Eliminar presupuesto"
          description="El presupuesto dejará de estar configurado."
          confirmLabel="Eliminar"
          onConfirm={onPendingConfirm}
          onCancel={() => {onPendingCancel(); setOpen(false);}}
        /> : null}
      </>;
    }
    render(<PendingHarness />);
    const pendingTrigger = screen.getByRole("button", {name: "Eliminar presupuesto"});
    fireEvent.click(pendingTrigger);
    const dialog = await screen.findByRole("dialog", {name: "Eliminar presupuesto"});
    const pendingCancel = screen.getByRole("button", {name: "Cancelar"});
    const pendingConfirm = screen.getByRole("button", {name: "Eliminar"});
    await waitFor(() => expect(pendingCancel).toHaveFocus());
    fireEvent.click(pendingConfirm);
    await waitFor(() => expect(pendingConfirm).toHaveAttribute("aria-disabled", "true"));
    expect(pendingConfirm).toHaveAttribute("aria-busy", "true");
    expect(pendingConfirm).not.toBeDisabled();
    expect(pendingConfirm).toHaveFocus();
    expect(pendingCancel).toBeDisabled();
    fireEvent.click(pendingConfirm);
    fireEvent.keyDown(document, {key: "Escape"});
    expect(onPendingConfirm).toHaveBeenCalledOnce();
    expect(onPendingCancel).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
    releaseAction();
    await waitFor(() => expect(screen.queryByRole("dialog", {name: "Eliminar presupuesto"})).not.toBeInTheDocument());
    expect(onPendingCancel).toHaveBeenCalledOnce();
    expect(pendingTrigger).toHaveFocus();

    resetScenario();
    const retryTrigger = document.createElement("button");
    retryTrigger.dataset.dialogTrigger = "true";
    document.body.append(retryTrigger);
    retryTrigger.focus();
    const onRetryConfirm = vi.fn().mockRejectedValueOnce(new Error("No se pudo desconectar.")).mockResolvedValueOnce(undefined);
    const onRetryCancel = vi.fn();
    function RetryHarness() {
      const [open, setOpen] = useState(true);
      return open ? <ConfirmDialog title="Desconectar banco" description="Se detendrá la sincronización." confirmLabel="Desconectar" onConfirm={onRetryConfirm} onCancel={() => {onRetryCancel(); setOpen(false);}} /> : null;
    }
    render(<RetryHarness />);
    const retryDialog = screen.getByRole("dialog", {name: "Desconectar banco"});
    const retryConfirm = screen.getByRole("button", {name: "Desconectar"});
    retryConfirm.focus();
    fireEvent.click(retryConfirm);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo desconectar.");
    expect(retryDialog).toBeInTheDocument();
    expect(retryConfirm).toHaveFocus();
    expect(retryConfirm).not.toHaveAttribute("aria-busy", "true");
    fireEvent.click(retryConfirm);
    await waitFor(() => expect(screen.queryByRole("dialog", {name: "Desconectar banco"})).not.toBeInTheDocument());
    expect(onRetryConfirm).toHaveBeenCalledTimes(2);
    expect(onRetryCancel).toHaveBeenCalledOnce();
    expect(retryTrigger).toHaveFocus();
  });

  it("restores focus to surviving siblings, inserted empty-state actions, or main fallback when confirmation removes its trigger", async () => {
    function SiblingHarness() {
      const [open, setOpen] = useState(false);
      const [recordExists, setRecordExists] = useState(true);
      return <div>
        {recordExists ? <button data-dialog-trigger onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setOpen(true);}}>Eliminar registro</button> : null}
        <button data-testid="successor">Abrir siguiente registro</button>
        {open ? <ConfirmDialog
          title="Eliminar registro"
          description="No se puede deshacer."
          confirmLabel="Eliminar"
          onConfirm={() => setRecordExists(false)}
          onCancel={() => setOpen(false)}
        /> : null}
      </div>;
    }
    render(<StrictMode><SiblingHarness /></StrictMode>);
    const siblingTrigger = screen.getByRole("button", {name: "Eliminar registro"});
    const successor = screen.getByTestId("successor");
    fireEvent.click(siblingTrigger);
    await screen.findByRole("dialog", {name: "Eliminar registro"});
    fireEvent.click(screen.getByRole("button", {name: "Eliminar"}));
    await waitFor(() => expect(siblingTrigger).not.toBeInTheDocument());
    await waitFor(() => expect(successor).toHaveFocus());

    resetScenario();
    function EmptyActionHarness() {
      const [open, setOpen] = useState(false);
      const [recordExists, setRecordExists] = useState(true);
      return <main id="main-content" tabIndex={-1}>
        <section aria-labelledby="forecast-title">
          <h2 id="forecast-title">Movimientos previstos</h2>
          {recordExists ? <article><button data-dialog-trigger onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setOpen(true);}}>Omitir previsión</button></article> : (
            <div className="empty-state"><strong>No hay previsiones pendientes.</strong><button data-testid="empty-forecast-action">Crear recurrente</button></div>
          )}
        </section>
        {open ? <ConfirmDialog
          title="Omitir previsión"
          description="La previsión dejará de aparecer en este mes."
          confirmLabel="Omitir"
          onConfirm={() => setRecordExists(false)}
          onCancel={() => setOpen(false)}
        /> : null}
      </main>;
    }
    render(<EmptyActionHarness />);
    const emptyTrigger = screen.getByRole("button", {name: "Omitir previsión"});
    fireEvent.click(emptyTrigger);
    await screen.findByRole("dialog", {name: "Omitir previsión"});
    fireEvent.click(screen.getByRole("button", {name: /^Omitir$/}));
    const emptyAction = await screen.findByTestId("empty-forecast-action");
    await waitFor(() => expect(emptyAction).toHaveFocus());
    expect(emptyTrigger).not.toBeInTheDocument();

    resetScenario();
    function MainFallbackHarness() {
      const [open, setOpen] = useState(false);
      const [recordExists, setRecordExists] = useState(true);
      return <main id="main-content" tabIndex={-1}>
        {recordExists ? <button data-dialog-trigger onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setOpen(true);}}>Eliminar registro</button> : null}
        {open ? <ConfirmDialog title="Eliminar registro" description="No se puede deshacer." confirmLabel="Eliminar" onConfirm={() => setRecordExists(false)} onCancel={() => setOpen(false)} /> : null}
      </main>;
    }
    render(<MainFallbackHarness />);
    const mainTrigger = screen.getByRole("button", {name: "Eliminar registro"});
    fireEvent.click(mainTrigger);
    await screen.findByRole("dialog", {name: "Eliminar registro"});
    fireEvent.click(screen.getByRole("button", {name: "Eliminar"}));
    await waitFor(() => expect(mainTrigger).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("main")).toHaveFocus());

    resetScenario();
    function TogetherHarness() {
      const [open, setOpen] = useState(false);
      const [recordExists, setRecordExists] = useState(true);
      return <div>
        {recordExists ? <button onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setOpen(true);}}>Eliminar registro</button> : null}
        <button data-testid="successor">Abrir siguiente registro</button>
        {open ? <ConfirmDialog
          title="Eliminar registro"
          description="No se puede deshacer."
          confirmLabel="Eliminar"
          onConfirm={() => {setRecordExists(false); setOpen(false);}}
          onCancel={() => setOpen(false)}
        /> : null}
      </div>;
    }
    render(<StrictMode><TogetherHarness /></StrictMode>);
    fireEvent.click(screen.getByRole("button", {name: "Eliminar registro"}));
    fireEvent.click(await screen.findByRole("button", {name: "Eliminar"}));
    await waitFor(() => expect(screen.queryByRole("button", {name: "Eliminar registro"})).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("successor")).toHaveFocus());
  });
});
