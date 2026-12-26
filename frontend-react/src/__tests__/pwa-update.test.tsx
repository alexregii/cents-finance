import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {useState} from "react";
import {request} from "../shared/api/client";
import {updateButtonProps} from "../app/shell/updateButton";
import {usePwaUpdate} from "../app/hooks/usePwaUpdate";

const originalServiceWorker = Object.getOwnPropertyDescriptor(window.navigator, "serviceWorker");
let reload = vi.fn();

function resetScenario() {
  cleanup();
  reload = vi.fn();
  if (originalServiceWorker) Object.defineProperty(window.navigator, "serviceWorker", originalServiceWorker);
  else Reflect.deleteProperty(window.navigator, "serviceWorker");
}

afterEach(resetScenario);

function installServiceWorkerHarness(controller: ServiceWorker | null = {} as ServiceWorker) {
  const worker = Object.assign(new EventTarget(), {postMessage: vi.fn(), state: "installing"});
  const registration = Object.assign(new EventTarget(), {installing: null as typeof worker | null, waiting: null as ServiceWorker | null});
  const container = Object.assign(new EventTarget(), {controller, register: vi.fn().mockResolvedValue(registration)});
  Object.defineProperty(window.navigator, "serviceWorker", {configurable: true, value: container});
  return {container, registration, worker};
}

async function discoverUpdate({registration, worker}: ReturnType<typeof installServiceWorkerHarness>) {
  expect(screen.getByTestId("update-state")).toHaveTextContent("idle");
  registration.installing = worker;
  act(() => registration.dispatchEvent(new Event("updatefound")));
  registration.installing = null;
  registration.waiting = worker as unknown as ServiceWorker;
  worker.state = "installed";
  act(() => worker.dispatchEvent(new Event("statechange")));
  await waitFor(() => expect(screen.getByTestId("update-state")).toHaveTextContent("available"));
}

function UpdateProbe() {
  const update = usePwaUpdate(reload);
  const [concept, setConcept] = useState("");
  return <>
    <span data-testid="update-state">{update.updateAvailable ? "available" : "idle"}</span>
    <span data-testid="dirty-state">{update.hasDirtyForm ? "dirty" : "clean"}</span>
    <button type="button" title={updateButtonProps(update).title} disabled={update.hasDirtyForm} onClick={update.applyUpdate}>Actualizar ahora</button>
    <form><label>Concepto<input aria-label="Concepto" value={concept} onChange={(event) => setConcept(event.currentTarget.value)} /></label></form>
  </>;
}

describe("PWA update lifecycle", () => {
  it("keeps external updates pending in every tab, ignores initial claim and respects local changes", async () => {
    const cleanHarness = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(cleanHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    act(() => cleanHarness.container.dispatchEvent(new Event("controllerchange")));
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");
    fireEvent.click(screen.getByRole("button", {name: "Actualizar ahora"}));
    expect(reload).toHaveBeenCalledTimes(1);

    resetScenario();
    const claimHarness = installServiceWorkerHarness(null);
    render(<UpdateProbe />);
    await waitFor(() => expect(claimHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    claimHarness.container.controller = {} as ServiceWorker;
    act(() => claimHarness.container.dispatchEvent(new Event("controllerchange")));
    expect(screen.getByTestId("update-state")).toHaveTextContent("idle");
    expect(reload).not.toHaveBeenCalled();
    act(() => {
      claimHarness.container.dispatchEvent(new Event("controllerchange"));
      claimHarness.container.dispatchEvent(new Event("controllerchange"));
    });
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");

    resetScenario();
    const deferredHarness = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(deferredHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    const input = screen.getByLabelText("Concepto");
    fireEvent.pointerDown(input);
    fireEvent.input(input, {target: {value: "Pendiente"}});
    await waitFor(() => expect(screen.getByTestId("dirty-state")).toHaveTextContent("dirty"));
    act(() => deferredHarness.container.dispatchEvent(new Event("controllerchange")));
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");
    fireEvent.change(input, {target: {value: ""}});
    await waitFor(() => expect(screen.getByTestId("dirty-state")).toHaveTextContent("clean"));
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Actualizar ahora"}));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("waits for explicit approval to post SKIP_WAITING and blocks updates while a form has unsaved changes", async () => {
    const approveHarness = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(approveHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    await discoverUpdate(approveHarness);
    fireEvent.click(screen.getByRole("button", {name: "Actualizar ahora"}));
    expect(approveHarness.worker.postMessage).toHaveBeenCalledWith({type: "SKIP_WAITING"});
    act(() => {
      approveHarness.container.dispatchEvent(new Event("controllerchange"));
      approveHarness.container.dispatchEvent(new Event("controllerchange"));
    });
    expect(reload).toHaveBeenCalledTimes(1);

    resetScenario();
    const blockedHarness = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(blockedHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    await discoverUpdate(blockedHarness);
    const input = screen.getByLabelText("Concepto");
    fireEvent.pointerDown(input);
    fireEvent.input(input, {target: {value: "Pendiente"}});
    await waitFor(() => expect(screen.getByTestId("dirty-state")).toHaveTextContent("dirty"));
    expect(input).toHaveValue("Pendiente");
    expect(screen.getByRole("button", {name: "Actualizar ahora"})).toBeDisabled();
    expect(blockedHarness.worker.postMessage).not.toHaveBeenCalled();
  });

  it("uses the Plan baseline after reopening a draft and describes the actual blocker", async () => {
    const {container} = installServiceWorkerHarness();
    render(<UpdateProbe />);
    const form = screen.getByLabelText("Concepto").closest("form")!;
    form.setAttribute("data-draft-managed", "");
    form.setAttribute("data-unsaved-draft", "planning");
    const amount = screen.getByLabelText("Concepto");
    act(() => container.dispatchEvent(new Event("controllerchange")));
    fireEvent.change(amount, {target: {value: "50"}});
    fireEvent.focusIn(amount);
    const apply = screen.getByText("Actualizar ahora");
    await waitFor(() => expect(apply).toBeDisabled());
    expect(apply).toHaveAccessibleDescription(/pendientes en Plan/);
    fireEvent.change(amount, {target: {value: ""}});
    form.removeAttribute("data-unsaved-draft");
    await waitFor(() => expect(apply).toBeEnabled());
    fireEvent.click(apply);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("protects review drafts outside forms until saved or discarded", async () => {
    const {container} = installServiceWorkerHarness();
    render(<UpdateProbe />);
    const section = screen.getByTestId("update-state");
    section.setAttribute("data-unsaved-draft", "true");
    act(() => container.dispatchEvent(new Event("controllerchange")));
    const button = screen.getByRole("button", {name: "Actualizar ahora"});
    fireEvent.click(button);
    expect(reload).not.toHaveBeenCalled();
    await waitFor(() => expect(button).toBeDisabled());
    section.removeAttribute("data-unsaved-draft");
    await waitFor(() => expect(button).toBeEnabled());
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads during a write, even if the worker activates after the editor closes", async () => {
    const {registration, worker, container} = installServiceWorkerHarness();
    registration.waiting = worker as unknown as ServiceWorker;
    render(<UpdateProbe />);
    await waitFor(() => expect(screen.getByTestId("update-state")).toHaveTextContent("available"));
    const apply = screen.getByRole("button", {name: "Actualizar ahora"});
    fireEvent.click(apply);
    let resolve!: (response: Response) => void;
    const fetch = vi.spyOn(window, "fetch").mockImplementationOnce(() => new Promise((ok) => {resolve = ok;}));
    try {
      let write!: Promise<unknown>;
      act(() => {
        write = request("/api/transactions/", {method: "POST"});
        container.dispatchEvent(new Event("controllerchange"));
      });
      expect(apply).toBeDisabled();
      expect(reload).not.toHaveBeenCalled();
      await act(async () => {
        resolve(Response.json({ok: true}));
        await write;
      });
      expect(apply).toBeEnabled();
      expect(reload).not.toHaveBeenCalled();
      fireEvent.click(apply);
      expect(reload).toHaveBeenCalledExactlyOnceWith();
    } finally {
      fetch.mockRestore();
    }
  });

  it("watches an installation already in progress when registration resolves", async () => {
    const {container, registration, worker} = installServiceWorkerHarness();
    registration.installing = worker;
    render(<UpdateProbe />);
    await waitFor(() => expect(container.register).toHaveBeenCalledWith("/sw.js"));
    expect(screen.getByTestId("update-state")).toHaveTextContent("idle");
    registration.waiting = worker as unknown as ServiceWorker;
    worker.state = "installed";
    act(() => worker.dispatchEvent(new Event("statechange")));
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it("protects a draft started in the same tick as an approved update takes control", async () => {
    const {container, registration, worker} = installServiceWorkerHarness();
    registration.waiting = worker as unknown as ServiceWorker;
    render(<UpdateProbe />);
    await waitFor(() => expect(screen.getByTestId("update-state")).toHaveTextContent("available"));
    const apply = screen.getByRole("button", {name: "Actualizar ahora"});
    fireEvent.click(apply);
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({type: "SKIP_WAITING"});
    const input = screen.getByLabelText("Concepto");
    input.focus();
    registration.waiting = null;
    act(() => {
      fireEvent.input(input, {target: {value: "Pendiente"}});
      container.dispatchEvent(new Event("controllerchange"));
    });
    expect(reload).not.toHaveBeenCalled();
    expect(input).toHaveValue("Pendiente");
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");
    await waitFor(() => expect(apply).toBeDisabled());
    fireEvent.input(input, {target: {value: ""}});
    await waitFor(() => expect(apply).toBeEnabled());
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(apply);
    expect(reload).toHaveBeenCalledOnce();
  });
});
