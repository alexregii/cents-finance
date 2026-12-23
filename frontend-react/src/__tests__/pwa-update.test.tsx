import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {useState} from "react";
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
  const registration = Object.assign(new EventTarget(), {installing: worker, waiting: null as ServiceWorker | null});
  const container = Object.assign(new EventTarget(), {controller, register: vi.fn().mockResolvedValue(registration)});
  Object.defineProperty(window.navigator, "serviceWorker", {configurable: true, value: container});
  return {container, registration, worker};
}

function UpdateProbe() {
  const update = usePwaUpdate(reload);
  const [concept, setConcept] = useState("");
  return <>
    <span data-testid="update-state">{update.updateAvailable ? "available" : "idle"}</span>
    <span data-testid="dirty-state">{update.hasDirtyForm ? "dirty" : "clean"}</span>
    <button type="button" disabled={update.hasDirtyForm} onClick={update.applyUpdate}>Actualizar ahora</button>
    <form><label>Concepto<input aria-label="Concepto" value={concept} onChange={(event) => setConcept(event.currentTarget.value)} /></label></form>
  </>;
}

describe("PWA update lifecycle", () => {
  it("handles controllerchange reload, initial claim ignore, and deferred reload while a form is dirty", async () => {
    const cleanHarness = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(cleanHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    act(() => cleanHarness.container.dispatchEvent(new Event("controllerchange")));
    expect(reload).toHaveBeenCalledTimes(1);

    resetScenario();
    const claimHarness = installServiceWorkerHarness(null);
    render(<UpdateProbe />);
    await waitFor(() => expect(claimHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    claimHarness.container.controller = {} as ServiceWorker;
    act(() => claimHarness.container.dispatchEvent(new Event("controllerchange")));
    expect(reload).not.toHaveBeenCalled();
    act(() => {
      claimHarness.container.dispatchEvent(new Event("controllerchange"));
      claimHarness.container.dispatchEvent(new Event("controllerchange"));
    });
    expect(reload).toHaveBeenCalledTimes(1);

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
    act(() => approveHarness.registration.dispatchEvent(new Event("updatefound")));
    approveHarness.registration.waiting = approveHarness.worker as unknown as ServiceWorker;
    approveHarness.worker.state = "installed";
    act(() => approveHarness.worker.dispatchEvent(new Event("statechange")));
    expect(await screen.findByTestId("update-state")).toHaveTextContent("available");
    fireEvent.click(screen.getByRole("button", {name: "Actualizar ahora"}));
    expect(approveHarness.worker.postMessage).toHaveBeenCalledWith({type: "SKIP_WAITING"});

    resetScenario();
    const blockedHarness = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(blockedHarness.container.register).toHaveBeenCalledWith("/sw.js"));
    act(() => blockedHarness.registration.dispatchEvent(new Event("updatefound")));
    blockedHarness.registration.waiting = blockedHarness.worker as unknown as ServiceWorker;
    blockedHarness.worker.state = "installed";
    act(() => blockedHarness.worker.dispatchEvent(new Event("statechange")));
    await screen.findByTestId("update-state");
    const input = screen.getByLabelText("Concepto");
    fireEvent.pointerDown(input);
    fireEvent.input(input, {target: {value: "Pendiente"}});
    await waitFor(() => expect(screen.getByTestId("dirty-state")).toHaveTextContent("dirty"));
    expect(input).toHaveValue("Pendiente");
    expect(screen.getByRole("button", {name: "Actualizar ahora"})).toBeDisabled();
    expect(blockedHarness.worker.postMessage).not.toHaveBeenCalled();
  });

  it("watches an installation already in progress when registration resolves", async () => {
    const {container, registration, worker} = installServiceWorkerHarness();
    render(<UpdateProbe />);
    await waitFor(() => expect(container.register).toHaveBeenCalledWith("/sw.js"));
    expect(screen.getByTestId("update-state")).toHaveTextContent("idle");
    registration.waiting = worker as unknown as ServiceWorker;
    worker.state = "installed";
    act(() => worker.dispatchEvent(new Event("statechange")));
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it("checks the live draft before reloading on a controller change in the same tick", () => {
    const {container} = installServiceWorkerHarness(null);
    render(<UpdateProbe />);
    container.controller = {} as ServiceWorker;
    act(() => container.dispatchEvent(new Event("controllerchange")));
    const input = screen.getByLabelText("Concepto");
    fireEvent.focusIn(input);
    act(() => {
      fireEvent.input(input, {target: {value: "Pendiente"}});
      container.dispatchEvent(new Event("controllerchange"));
    });
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByTestId("update-state")).toHaveTextContent("available");
  });
});
