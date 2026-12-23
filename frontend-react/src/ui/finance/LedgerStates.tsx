import {useId} from "react";
import {uiText, useUiLocale} from "../foundations/locale";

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
  const titleId = useId();
  const detailId = useId();
  const isError = kind === "error";
  const hasDetail = isError || Boolean(detail);

  return (
    <section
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
      {action && <button type="button" onClick={action.onAction}>{action.label}</button>}
    </section>
  );
}

export function LedgerEmptyState(props: LedgerStateProps) {
  return <LedgerState {...props} kind="empty" />;
}

export function LedgerErrorState({message, onRetry}: {message: string; onRetry?: () => void}) {
  const locale = useUiLocale();
  return <LedgerState
    kind="error"
    title={uiText("No se pudieron cargar los movimientos", "Could not load transactions", locale)}
    detail={message}
    action={onRetry && {label: uiText("Reintentar", "Retry", locale), onAction: onRetry}}
  />;
}

export function LedgerLoadingState({label}: {label?: string}) {
  const locale = useUiLocale();
  return (
    <div className="ui-ledger-loading-state" role="status" aria-live="polite" aria-busy="true">
      <p>{label ?? uiText("Cargando movimientos…", "Loading transactions…", locale)}</p>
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
