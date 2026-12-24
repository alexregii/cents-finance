import {useEffectEvent, useEffect, useRef, useState} from "react";
import {hasPendingWrites, WRITES_CHANGED_EVENT} from "../../shared/api/client";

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
  const [blocker, setBlocker] = useState<"write" | "plan" | "draft" | null>(null);

  const baselines = useRef(new Map<HTMLFormElement, string>());
  const isDirty = () => {
    if (hasPendingWrites()) return "write";
    if (document.querySelector('[data-unsaved-draft="planning"]')) return "plan";
    if (document.querySelector("[data-unsaved-draft]")) return "draft";
    for (const [form, snapshot] of baselines.current) {
      if (form.isConnected && snapshot !== formSnapshot(form)) return "draft";
    }
    return null;
  };

  useEffect(() => {
    const listeners = new AbortController();
    const forms = baselines.current;
    const options = {capture: true, signal: listeners.signal};
    const sync = () => {
      if (listeners.signal.aborted) return;
      for (const form of forms.keys()) if (!form.isConnected) forms.delete(form);
      setBlocker(isDirty());
    };
    const track = (event: Event) => {
      const form = event.target instanceof Element && event.target.closest("form");
      // Plan owns the baseline, including while its form is unmounted.
      if (!form || form.hasAttribute("data-draft-managed")) return;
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
      if (!(form instanceof HTMLFormElement) || form.hasAttribute("data-draft-managed")) return;
      window.requestAnimationFrame(() => {
        if (form.isConnected) forms.set(form, formSnapshot(form));
        sync();
      });
    }, options);
    window.addEventListener(WRITES_CHANGED_EVENT, sync, options);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {childList: true, subtree: true, attributeFilter: ["data-unsaved-draft"]});
    return () => {
      observer.disconnect();
      listeners.abort();
    };
  }, []);

  return {blocker, isDirty};
}

export function usePwaUpdate(reloadPage: () => void = () => window.location.reload()) {
  const {blocker, isDirty} = useDirtyFormState();
  const [update, setUpdate] = useState<ServiceWorkerRegistration | "external" | "applying" | null>(null);
  const reloaded = useRef(false);
  const requested = useRef(false);

  const reloadOnce = () => {
    if (reloaded.current) return;
    reloaded.current = true;
    reloadPage();
  };

  const controllerChanged = useEffectEvent((hadController: boolean) => {
    if (!hadController && !requested.current) return;
    // A worker activated by another tab cannot know about local drafts or writes.
    // Only the tab that chose to update may reload, after one last live check.
    const approvedHere = requested.current;
    requested.current = false;
    if (approvedHere && !isDirty()) reloadOnce();
    else setUpdate("external");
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
    if (isDirty() || !update || requested.current || update === "applying") return;
    if (update === "external") return reloadOnce();
    if (!update.waiting) return;
    requested.current = true;
    setUpdate("applying");
    update.waiting.postMessage({type: "SKIP_WAITING"});
  };

  const hint = blocker === "plan" ? "app.pwaPlanHint" : blocker === "write" ? "tx.saving" : "app.pwaDirtyHint";
  return {applying: update === "applying", applyUpdate, hasDirtyForm: !!blocker, hint, updateAvailable: update !== null} as const;
}
