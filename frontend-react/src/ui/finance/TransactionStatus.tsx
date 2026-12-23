import {uiText, useUiLocale} from "../foundations/locale";

export type TransactionStatusValue = "new" | "changed" | "needs_attention" | "blocked" | "prepared" | "incorporated" | "ready";

const statusLabels: Record<TransactionStatusValue, string> = {
  get new() { return uiText("Nuevo", "New"); },
  get changed() { return uiText("Modificado", "Changed"); },
  get needs_attention() { return uiText("Necesita atención", "Needs attention"); },
  get blocked() { return uiText("Bloqueado", "Blocked"); },
  get prepared() { return uiText("Preparado", "Ready to review"); },
  get incorporated() { return uiText("Importado", "Imported"); },
  get ready() { return uiText("Listo", "Ready"); },
};

export function TransactionStatus({state, label}: {state: TransactionStatusValue; label?: string}) {
  const locale = useUiLocale();
  const visibleLabel = label || statusLabels[state];
  return <span className={`ui-transaction-status ui-transaction-status--${state}`} data-transaction-status={state} aria-label={uiText(`Estado: ${visibleLabel}`, `Status: ${visibleLabel}`, locale)}>{visibleLabel}</span>;
}

export {statusLabels as transactionStatusLabels};
