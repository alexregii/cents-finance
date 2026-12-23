import {createContext, useContext, useEffect, useEffectEvent, useId, useRef, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type ReactNode} from "react";
import {Ellipsis} from "lucide-react";
import {flushSync} from "react-dom";
import {joinClasses} from "./joinClasses";

const MenuContext = createContext<{close: () => void; focusTrigger: () => void} | null>(null);

type OverflowMenuItemProps = {
  keepOpen?: boolean;
  /** With keepOpen, choose where focus lands before an action opens a dialog or updates the row. */
  focusOnSelect?: "item" | "trigger";
} & (
  | ({as?: "button"} & ButtonHTMLAttributes<HTMLButtonElement>)
  | ({as: "a"} & AnchorHTMLAttributes<HTMLAnchorElement>)
);

export function OverflowMenuItem({keepOpen, focusOnSelect, className, ...props}: OverflowMenuItemProps) {
  const menu = useContext(MenuContext);
  const classes = joinClasses("ui-overflow-menu__item", className);

  function beforeAction(item: HTMLElement) {
    if (!keepOpen) menu?.close();
    else if (focusOnSelect === "trigger") menu?.focusTrigger();
    else if (focusOnSelect === "item") item.focus({preventScroll: true});
  }

  if (props.as === "a") {
    const {as, onClick, ...link} = props;
    return <a {...link} className={classes} onClick={(event) => {
      beforeAction(event.currentTarget);
      onClick?.(event);
    }} />;
  }
  const {as, onClick, type = "button", ...button} = props;
  return <button {...button} type={type} className={classes} onClick={(event) => {
    beforeAction(event.currentTarget);
    onClick?.(event);
  }} />;
}

type OverflowMenuProps = {
  label: string;
  children: ReactNode;
  className?: string;
  triggerText?: string;
  /** A full-width disclosure, with the panel in normal flow. */
  inlineTrigger?: ReactNode;
  description?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  suspended?: boolean;
  compact?: boolean;
  align?: "start" | "end";
  placement?: "top" | "bottom";
};

export function OverflowMenu(props: OverflowMenuProps) {
  const {label, children, className, triggerText, inlineTrigger, open, onOpenChange} = props;
  const {suspended = false, compact = false, align = "end", placement = "bottom"} = props;
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [internalOpen, setInternalOpen] = useState(false);
  const expanded = !suspended && (open ?? internalOpen);

  function setExpanded(next: boolean) {
    if (suspended) return;
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  }

  function focusTrigger() {
    triggerRef.current?.focus({preventScroll: true});
  }

  function close() {
    // Consumers can open another surface in onClick. Close and restore focus first.
    flushSync(() => setExpanded(false));
    focusTrigger();
  }

  const dismiss = useEffectEvent((event: PointerEvent | KeyboardEvent) => {
    if (event.target instanceof Element && event.target.closest("dialog[open]")) return;
    if (inlineTrigger && event.type === "pointerdown" && event.target instanceof Element &&
        event.target.closest('[data-trigger="inline"],button,a,input,select,textarea,[role="button"]')) return;
    if (event instanceof KeyboardEvent) {
      if (inlineTrigger && event.target instanceof Element && event.target.closest('[role="combobox"], select')) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
      setExpanded(false);
    }
  });

  useEffect(() => {
    if (!expanded) return;
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", dismiss, true);
    };
  }, [expanded]);

  return <div
    ref={rootRef}
    className={joinClasses(
      "ui-overflow-menu",
      compact && "ui-overflow-menu--compact",
      suspended && "is-suspended",
      expanded && "is-open",
      className,
    )}
    data-align={align}
    data-placement={placement}
    data-trigger={inlineTrigger ? "inline" : triggerText ? "text" : "icon"}
    aria-hidden={suspended || undefined}
  >
    <button
      ref={triggerRef}
      type="button"
      className="ui-overflow-menu__trigger"
      aria-label={label}
      aria-description={props.description}
      aria-expanded={expanded}
      aria-controls={!inlineTrigger || expanded ? panelId : undefined}
      tabIndex={suspended ? -1 : undefined}
      onClick={() => setExpanded(!expanded)}
    >
      {inlineTrigger ?? triggerText ?? <Ellipsis aria-hidden="true" />}
    </button>
    {(!inlineTrigger || expanded) && <div
      id={panelId}
      className="ui-overflow-menu__panel"
      role="group"
      aria-label={label}
      hidden={!expanded}
    >
      <MenuContext value={{close, focusTrigger}}>{children}</MenuContext>
    </div>}
  </div>;
}
