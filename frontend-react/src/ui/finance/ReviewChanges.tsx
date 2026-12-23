import {formatDate} from "../../format";
import {uiText, useUiLocale, type UiLocale} from "../foundations/locale";
import type {ReviewChange} from "./ReviewItem";
import {reviewInlineDisplayValue} from "./reviewInlineFormatting";

function fieldLabel(field: ReviewChange["field"], locale: UiLocale): string {
  switch (field) {
    case "amount": return uiText("Importe", "Amount", locale);
    case "description": return uiText("Descripción", "Description", locale);
    case "date": return uiText("Fecha", "Date", locale);
    case "account": return uiText("Cuenta", "Account", locale);
    case "category": return uiText("Categoría", "Category", locale);
    case "kind": return uiText("Tipo", "Type", locale);
    case "transfer_source_account": return uiText("Cuenta de origen", "Source account", locale);
    case "transfer_target_account": return uiText("Cuenta de destino", "Target account", locale);
  }
}

function changeValue(field: ReviewChange["field"], value: unknown, privateAmounts: boolean, locale: UiLocale) {
  if (value === null || value === undefined || value === "") {
    if (field === "category") return uiText("Sin categoría", "Uncategorized", locale);
    if (field.includes("account")) return uiText("Sin cuenta", "No account", locale);
    return uiText("Sin dato", "No value", locale);
  }
  if (field === "amount" || field === "kind") return reviewInlineDisplayValue(field, value, privateAmounts);
  if (field === "date") return formatDate(String(value));
  if (typeof value === "object" && "name" in value) return String(value.name);
  return String(value);
}

function ChangeRow({change, privateAmounts, locale}: {change: ReviewChange; privateAmounts: boolean; locale: UiLocale}) {
  const {field} = change;
  const previous = changeValue(field, change.previous, privateAmounts, locale);
  const current = changeValue(field, change.current, privateAmounts, locale);
  const label = fieldLabel(field, locale);
  const prevPrefix = uiText("Valor anterior: ", "Previous value: ", locale);
  const currPrefix = uiText("Valor actual: ", "Current value: ", locale);
  return <li>
    <strong>{label}</strong>
    <span className="ui-review-transaction-card__change-values"
      aria-label={`${label}. ${prevPrefix}${previous}. ${currPrefix}${current}.`}>
      <span className="ui-review-transaction-card__change-value">
        <span className="sr-only">{prevPrefix}</span><del>{previous}</del>
      </span>
      <span className="ui-review-transaction-card__change-arrow" aria-hidden="true"> → </span>
      <span className="ui-review-transaction-card__change-value ui-review-transaction-card__change-value--current">
        <span className="sr-only">{currPrefix}</span><span>{current}</span>
      </span>
    </span>
  </li>;
}

export function ReviewChanges({changes, privateAmounts = false}: {
  changes: readonly ReviewChange[];
  privateAmounts?: boolean;
}) {
  const locale = useUiLocale();
  if (!changes.length) return null;
  const title = changes.length === 1
    ? uiText("Cambio desde la última sincronización", "Change since last sync", locale)
    : uiText("Cambios desde la última sincronización", "Changes since last sync", locale);
  return <section className="ui-review-transaction-card__changes" aria-label={title}>
    <h4>{title}</h4>
    <ul>
      {changes.map((change, index) => (
        <ChangeRow key={`${change.field}-${index}`} change={change} privateAmounts={privateAmounts} locale={locale} />
      ))}
    </ul>
  </section>;
}
