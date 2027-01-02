import {useCallback, useId, useRef, type ReactNode} from "react";
import {X} from "lucide-react";
import {IconButton} from "../controls/Button";
import {joinClasses} from "../controls/joinClasses";
import {uiText, useUiLocale} from "../foundations/locale";

function initialFocus(dialog: HTMLDialogElement) {
  const requested = dialog.querySelector<HTMLElement>("[data-initial-focus], [autofocus]");
  if (requested) return requested;
  const action = dialog.querySelector<HTMLElement>(".ui-sheet__body :is(button,input,select,textarea,a[href]):not(:disabled)");
  // A payment name can fit while its amount is still below the fold.
  const row = action?.closest("[data-initial-focus-row]") ?? action;
  if (row && row.getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom) return action;
  return dialog.querySelector<HTMLElement>(".ui-sheet__close");
}

// A callback ref pairs the native top layer with React's mount, including Activity.
function present(dialog: HTMLDialogElement, opener: Element | null) {
  const trigger = document.activeElement;
  const resuming = dialog.hasAttribute("data-presented");
  dialog.setAttribute("data-presented", "");
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  // React Activity reattaches refs without a new user command.
  if (!resuming || !trigger || trigger === document.body || dialog.contains(document.activeElement)) {
    initialFocus(dialog)?.focus({preventScroll: true});
  }
  return () => {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    if (opener instanceof HTMLElement && opener.isConnected && !opener.closest("[inert]") &&
        (!document.activeElement || document.activeElement === document.body || dialog.contains(document.activeElement))) {
      opener.focus({preventScroll: true});
    }
  };
}

// Keep the same subtree (including drafts and chart selection) when an open
// sheet moves between the top layer and the page on a viewport change.
function presentInline(dialog: HTMLDialogElement, trigger: Element | null) {
  const resuming = dialog.hasAttribute("data-presented");
  dialog.setAttribute("data-presented", "");
  // Opening declaratively avoids the browser's automatic focus step on a
  // retained page. Escape and focus ownership stay local to this panel.
  dialog.setAttribute("open", "");
  if (!resuming) {
    initialFocus(dialog)?.focus({preventScroll: true});
    dialog.scrollIntoView?.({block: "start", behavior: "instant"});
  }
  return () => {
    const restore = dialog.contains(document.activeElement);
    dialog.removeAttribute("open");
    if (restore && trigger instanceof HTMLElement && trigger.isConnected && !trigger.closest("[inert]")) {
      trigger.focus({preventScroll: true});
    }
  };
}

export function ActionSheet({title, onClose, children, icon, heading, className, closeLabel, focusCloseOnOpen, inline = false}: {
  inline?: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  icon?: ReactNode;
  heading?: ReactNode;
  className?: string;
  closeLabel?: string;
  focusCloseOnOpen?: boolean;
}) {
  const locale = useUiLocale();
  const titleId = useId();
  const opener = useRef<Element | null>(null);
  const previous = useRef<{inline: boolean; focus: HTMLElement} | null>(null);
  const mount = useCallback((node: HTMLDialogElement | null) => {
    if (!node) return;
    // An editor can temporarily replace an inline list with a modal. Its
    // controls disappear on return, but the original opener is still there.
    if (inline && !node.hasAttribute("data-presented")) opener.current = document.activeElement;
    const trigger = opener.current ?? document.activeElement;
    const cleanup = inline ? presentInline(node, trigger) : present(node, trigger);
    const saved = previous.current;
    previous.current = null;
    if (saved && saved.inline !== inline) {
      // A chart can exchange its table for a list at the same breakpoint.
      const target = saved.focus;
      const visible = target.getClientRects().length ? target : target instanceof HTMLAnchorElement
        ? Array.from(node.querySelectorAll("a")).find(link => link.href === target.href && link.getClientRects().length)
        : null;
      visible?.focus({preventScroll: true});
      visible?.scrollIntoView?.({block: "nearest"});
    }
    return () => {
      const focus = document.activeElement;
      if (focus instanceof HTMLElement && node.contains(focus)) previous.current = {inline, focus};
      cleanup?.();
    };
  }, [inline]);
  return <dialog ref={mount} data-inline={inline || undefined}
    onKeyDown={inline ? event => {
      if (event.target instanceof Element && event.target.closest("dialog") !== event.currentTarget) return;
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      onClose();
    } : undefined} className={joinClasses("ui-sheet", className)} aria-labelledby={titleId}
    onCancel={(event) => {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const {top, left, bottom, right} = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
    }}>
    <div className="ui-sheet__heading">
      <h2 className={heading ? "sr-only" : undefined} id={titleId}>{icon}{title}</h2>
      {heading}
      <IconButton className="ui-sheet__close" data-initial-focus={focusCloseOnOpen || undefined}
        aria-label={closeLabel ?? uiText("close", locale)} onClick={onClose}><X aria-hidden="true" /></IconButton>
    </div>
    <div className="ui-sheet__body">{children}</div>
  </dialog>;
}
