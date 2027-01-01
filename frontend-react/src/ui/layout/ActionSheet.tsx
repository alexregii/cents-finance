import {useId, type ReactNode} from "react";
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
function present(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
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
    if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.closest("[inert]") &&
        (!document.activeElement || document.activeElement === document.body || dialog.contains(document.activeElement))) {
      trigger.focus({preventScroll: true});
    }
  };
}

export function ActionSheet({title, onClose, children, icon, className, closeLabel}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  icon?: ReactNode;
  className?: string;
  closeLabel?: string;
}) {
  const locale = useUiLocale();
  const titleId = useId();
  return <dialog ref={present} className={joinClasses("ui-sheet", className)} aria-labelledby={titleId}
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
      <h2 id={titleId}>{icon}{title}</h2>
      <IconButton className="ui-sheet__close" aria-label={closeLabel ?? uiText("close", locale)} onClick={onClose}><X aria-hidden="true" /></IconButton>
    </div>
    <div className="ui-sheet__body">{children}</div>
  </dialog>;
}
