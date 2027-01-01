import {useEffectEvent, useId, useLayoutEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {Button} from "../../ui/controls/Button";
import {wrapTabFocus} from "../../ui/controls/wrapTabFocus";
import {useAsyncAction} from "../hooks/useAsyncAction";
import {hasOpenDialog} from "../lib/dialogFocus";
import {errorMessage} from "../lib/errors";
import {t, useI18n} from "../i18n/catalog";

const focusableSelector = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

// A destructive confirmation may remove its opener; try nearby controls before the page fallback.
function focusFallbacksFrom(element: HTMLElement | null) {
  const candidates: HTMLElement[] = [];
  let current = element;
  while (current?.parentElement) {
    const parent = current.parentElement;
    const siblings = Array.from(parent.children) as HTMLElement[];
    const index = siblings.indexOf(current);
    candidates.push(...siblings.slice(index + 1), ...siblings.slice(0, index).reverse());
    // Recheck surviving semantic containers after a mutation can replace a row
    // with a new empty-state action that did not exist when the dialog opened.
    if (parent !== document.body && parent !== document.documentElement) candidates.push(parent);
    current = parent;
  }
  return candidates;
}

function firstFocusable(element: HTMLElement, preferred: boolean) {
  // Only an explicit return destination may be outside the tab order.
  const candidates = element.matches(focusableSelector) || (preferred && element.hasAttribute("tabindex"))
    ? [element, ...Array.from(element.querySelectorAll<HTMLElement>(focusableSelector))]
    : Array.from(element.querySelectorAll<HTMLElement>(focusableSelector));
  return candidates.find((candidate) => {
    if (!candidate.isConnected || candidate.matches(":disabled, [aria-disabled='true']") || candidate.closest("[hidden], [inert], [aria-hidden='true']")) return false;
    const style = window.getComputedStyle(candidate);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }) || null;
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  passwordLabel,
  onConfirm,
  onCancel,
  returnFocusTarget,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  passwordLabel?: string;
  onConfirm: (password: string) => void | Promise<void>;
  onCancel: () => void;
  returnFocusTarget?: () => HTMLElement | null;
}) {
  const {t: tr} = useI18n();
  const dialogRef = useRef<HTMLFormElement>(null);
  const focusTargets = useRef<HTMLElement[] | null>(null);
  const [submitting, submit, isSubmitting] = useAsyncAction();
  const [error, setError] = useState("");
  const titleId = useId();
  const descriptionId = useId();
  const preferredTarget = useEffectEvent(() => returnFocusTarget?.());
  const cancel = useEffectEvent(() => {
    if (!isSubmitting()) onCancel();
  });

  useLayoutEffect(() => {
    // StrictMode replays the effect after the cancel button has taken focus.
    if (!focusTargets.current) {
      const opener = document.activeElement;
      focusTargets.current = opener instanceof HTMLElement && opener !== document.body
        ? [opener, ...focusFallbacksFrom(opener)]
        : [];
    }
    const dialog = dialogRef.current;
    const heading = dialog?.querySelector("h2");
    // Keep the consequences in view when the first control is below the fold.
    const initial = dialog && dialog.scrollHeight > dialog.clientHeight
      ? heading : dialog?.querySelector<HTMLElement>("input, [data-confirm-cancel]");
    initial?.focus({preventScroll: true});
    // Firefox may leave a partially visible button clipped when focus wraps.
    const revealControl = () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== heading && dialog?.contains(active) && dialog.scrollHeight > dialog.clientHeight) {
        active.scrollIntoView?.({block: "nearest", behavior: "instant"});
      }
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(revealControl);
    if (dialog) observer?.observe(dialog);
    if (heading?.parentElement) observer?.observe(heading.parentElement);
    dialog?.addEventListener("focusin", revealControl);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector));
      if (heading && document.activeElement === heading) focusable.unshift(heading);
      wrapTabFocus(event, focusable, true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      observer?.disconnect();
      dialog?.removeEventListener("focusin", revealControl);
      document.removeEventListener("keydown", onKeyDown);
      // Let same-commit removals settle before choosing a surviving focus target.
      queueMicrotask(() => {
        if (hasOpenDialog()) return;
        const preferred = preferredTarget();
        for (const candidate of [preferred, ...(focusTargets.current ?? [])]) {
          const target = candidate && firstFocusable(candidate, candidate === preferred);
          if (target) {
            target.focus({preventScroll: true});
            return;
          }
        }
        document.getElementById("main-content")?.focus({preventScroll: true});
      });
    };
  }, []);

  const confirm = () => submit(async () => {
    setError("");
    try {
      const field = dialogRef.current?.querySelector<HTMLInputElement>("input[type=password]");
      const password = field?.value ?? "";
      if (field) field.value = "";
      await onConfirm(password);
    } catch (reason) {
      setError(errorMessage(reason, t("shared.confirmFailed")));
      return;
    }
    onCancel();
  });

  return createPortal(
    <div className="confirm-dialog-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !isSubmitting()) onCancel();
    }}>
      <form ref={dialogRef} className="confirm-dialog" onSubmit={(event) => {event.preventDefault(); event.stopPropagation(); void confirm();}} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}>
        <div className="confirm-dialog-copy">
          <h2 id={titleId} tabIndex={-1}>{title}</h2>
          <p id={descriptionId}>{description}</p>
        </div>
        {passwordLabel && <label className="ui-field">
          <span className="ui-field__label">{passwordLabel}</span>
          <input className="ui-input" name="password" type="password" autoComplete="current-password" required disabled={submitting} />
        </label>}
        {error ? <p className="confirm-dialog-error" role="alert">{error}</p> : null}
        <div className="confirm-dialog-actions">
          <Button type="button" data-confirm-cancel variant="secondary" disabled={submitting} onClick={() => {if (!isSubmitting()) onCancel();}}>{tr("common.cancel")}</Button>
          <Button type="submit" variant="danger" aria-disabled={submitting || undefined} aria-busy={submitting || undefined} onClick={(event) => event.currentTarget.focus({preventScroll: true})}>{submitting ? tr("shared.applying") : confirmLabel}</Button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
