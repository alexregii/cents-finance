import {uiText, useUiLocale} from "../foundations/locale";
import type {ReviewDisplayStatus} from "./ReviewItem";

const statusLabels: Record<ReviewDisplayStatus, string> = {
  get new() { return uiText("Nuevo", "New"); },
  get changed() { return uiText("Modificado", "Changed"); },
  get needs_attention() { return uiText("Necesita atención", "Needs attention"); },
  get blocked() { return uiText("Bloqueado", "Blocked"); },
  get ready() { return uiText("Listo", "Ready"); },
};

export function TransactionStatus({state, label}: {state: ReviewDisplayStatus; label?: string}) {
  const locale = useUiLocale();
  const visibleLabel = label || statusLabels[state];
  return <span className={`ui-transaction-status ui-transaction-status--${state}`} data-transaction-status={state} aria-label={uiText(`Estado: ${visibleLabel}`, `Status: ${visibleLabel}`, locale)}>{visibleLabel}</span>;
}
