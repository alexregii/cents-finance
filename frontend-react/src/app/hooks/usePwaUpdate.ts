import {useEffectEvent, useEffect, useRef, useState} from "react";

const formSnapshot = (form: HTMLFormElement) => Array.from(form.elements)
  .filter((element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
    element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement,
  )
  .map((element, index) => {
    const identity = element.name || `${element.tagName}:${index}`;
    if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) return `${identity}=${element.checked}`;
    return `${identity}=${element.value}`;
  })
  .join("\u001f");

function useDirtyFormState() {
  const [hasDirtyForm, setHasDirtyForm] = useState(false);

  const baselines = useRef(new Map<HTMLFormElement, string>());
  const isDirty = () => {
    for (const [form, snapshot] of baselines.current) {
      if (form.isConnected && snapshot !== formSnapshot(form)) return true;
    }
    return false;
  };

  useEffect(() => {
    const listeners = new AbortController();
    const forms = baselines.current;
    const options = {capture: true, signal: listeners.signal};
    const sync = () => {
      if (listeners.signal.aborted) return;
      for (const form of forms.keys()) if (!form.isConnected) forms.delete(form);
      setHasDirtyForm(isDirty());
    };
    const track = (event: Event) => {
      const form = event.target instanceof Element && event.target.closest("form");
      if (!form) return;
      if (!forms.has(form)) forms.set(form, formSnapshot(form));
      // Capture runs before React updates a controlled input. A microtask here
      // can re-render the old value before React receives the native event.
      if (event.type === "input" || event.type === "change" || event.type === "reset") requestAnimationFrame(sync);
    };
    for (const event of ["pointerdown", "focusin", "beforeinput", "input", "change", "reset"]) {
      document.addEventListener(event, track, options);
    }
    document.addEventListener("miscuentas:form-saved", (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      window.requestAnimationFrame(() => {
        if (form.isConnected) forms.set(form, formSnapshot(form));
        sync();
      });
    }, options);
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {childList: true, subtree: true});
    return () => {
      observer.disconnect();
      listeners.abort();
    };
  }, []);

  return {hasDirtyForm, isDirty};
}

export function usePwaUpdate(reloadPage: () => void = () => window.location.reload()) {
  const {hasDirtyForm, isDirty} = useDirtyFormState();
  const [update, setUpdate] = useState<ServiceWorkerRegistration | "external" | "applying" | null>(null);
  const reloaded = useRef(false);

  const reloadOnce = () => {
    if (reloaded.current) return;
    reloaded.current = true;
    reloadPage();
  };

  const controllerChanged = useEffectEvent((hadController: boolean) => {
    if (!hadController && update !== "applying") return;
    // The worker can switch before React has rendered the most recent input.
    if (isDirty()) setUpdate("external");
    else reloadOnce();
  });

  useEffect(() => {
    if (!("serviceWorker" in navigator) || window.location.port === "5173") return;
    const serviceWorker = navigator.serviceWorker;
    let hadController = Boolean(serviceWorker.controller);
    const listeners = new AbortController();
    const {signal} = listeners;
    serviceWorker.addEventListener("controllerchange", () => {
      controllerChanged(hadController);
      hadController = Boolean(serviceWorker.controller);
    }, {signal});
    serviceWorker.register("/sw.js").then((registration) => {
      if (signal.aborted) return;
      const checkUpdate = () => {
        if (registration.waiting && serviceWorker.controller) setUpdate(registration);
      };
      const watchInstallation = () => registration.installing?.addEventListener("statechange", checkUpdate, {signal});
      registration.addEventListener("updatefound", watchInstallation, {signal});
      watchInstallation();
      checkUpdate();
    }).catch(() => undefined);
    return () => listeners.abort();
  }, []);

  const applyUpdate = () => {
    if (isDirty() || !update || update === "applying") return;
    if (update === "external") return reloadOnce();
    if (!update.waiting) return;
    setUpdate("applying");
    update.waiting.postMessage({type: "SKIP_WAITING"});
  };

  return {applying: update === "applying", applyUpdate, hasDirtyForm, updateAvailable: update !== null};
}
