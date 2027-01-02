import {useId, useLayoutEffect, useRef, useState} from "react";
import {uiText, useUiLocale} from "../foundations/locale";
import {ActionSheet} from "../layout/ActionSheet";

export type LedgerStateAction = Readonly<{
  label: string;
  onAction: () => void;
}>;

type LedgerStateProps = {
  title: string;
  detail?: string;
  action?: LedgerStateAction;
};

function LedgerState({kind, title, detail, action}: LedgerStateProps & {kind: "empty" | "error"}) {
  const locale = useUiLocale();
  const titleId = useId();
  const detailId = useId();
  const isError = kind === "error";
  const hasDetail = isError || Boolean(detail);
  const canRetry = isError && Boolean(action);
  const panel = useRef<HTMLElement>(null);
  const details = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const [reading, setReading] = useState(false);

  useLayoutEffect(() => {
    const node = panel.current;
    const more = details.current;
    if (!node || reading) return;
    if (!more) {
      node.removeAttribute("data-compact");
      return;
    }
    const measure = () => {
      if (!node.getClientRects().length) return;
      // Always measure the expanded alert, even when only the actions are visible.
      node.setAttribute("data-measuring", "");
      const overflow = node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1;
      node.removeAttribute("data-measuring");
      if (!overflow && more === document.activeElement) retry.current?.focus({preventScroll: true});
      // The retry focus effect needs the final button position in this same commit.
      more.hidden = !overflow;
      node.toggleAttribute("data-compact", overflow);
    };
    measure();
    // Changing the presentation resizes the alert itself. Wait until the
    // observer has delivered the current batch before checking its new size.
    let frame = 0;
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    }) : null;
    observer?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
    };
  }, [canRetry, reading, title, detail]);

  return <>
    <section
      ref={panel}
      className={`ui-ledger-state ui-ledger-state--${kind}`}
      role={isError ? "alert" : undefined}
      tabIndex={isError ? undefined : -1}
      aria-labelledby={titleId}
      aria-describedby={hasDetail ? detailId : undefined}
    >
      <div className="ui-ledger-state__copy">
        <h3 id={titleId}>{title}</h3>
        {hasDetail && <p id={detailId}>{detail}</p>}
      </div>
      {canRetry && <button type="button" ref={details} hidden aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          setReading(true);
        }}>{uiText("viewError", locale)}</button>}
      {action && <button type="button" ref={retry} className={isError ? "ui-ledger-state__retry" : undefined}
        onClick={action.onAction}>{action.label}</button>}
    </section>
    {reading && <ActionSheet className="ui-ledger-error-details" title={title} onClose={() => setReading(false)}>
      <p>{detail}</p>
    </ActionSheet>}
  </>;
}

export function LedgerEmptyState(props: LedgerStateProps) {
  return <LedgerState {...props} kind="empty" />;
}

export function LedgerErrorState({message, onRetry}: {message: string; onRetry?: () => void}) {
  const locale = useUiLocale();
  return <LedgerState
    kind="error"
    title={uiText("transactionsFailed", locale)}
    detail={message}
    action={onRetry && {label: uiText("retry", locale), onAction: onRetry}}
  />;
}

export function LedgerLoadingState({label}: {label?: string}) {
  const locale = useUiLocale();
  return (
    <div className="ui-ledger-loading-state" role="status" aria-live="polite" aria-busy="true">
      <p>{label ?? uiText("loadingTransactions", locale)}</p>
      <div className="ui-ledger-loading-state__rows" aria-hidden="true">
        {[0, 1, 2, 3].map((row) => (
          <span className="ui-ledger-loading-state__row" key={row}>
            <i className="ui-ledger-loading-state__date" />
            <span className="ui-ledger-loading-state__copy">
              <i />
              <i />
            </span>
            <i className="ui-ledger-loading-state__amount" />
          </span>
        ))}
      </div>
    </div>
  );
}
