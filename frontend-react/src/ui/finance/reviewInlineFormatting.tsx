import {displayEuro, formatDate} from "../../format";
import {uiText} from "../foundations/locale";
import type {ReviewChange, ReviewField} from "./ReviewItem";
import {transactionKindLabels} from "./TransactionIdentity";

export function reviewInlineDisplayValue(field: ReviewField, value: unknown, privateAmounts = false) {
  if (field === "amount") return displayEuro(Number(value), privateAmounts);
  if (field === "date") return value ? formatDate(String(value)) : uiText("Sin fecha", "No date");
  if (field === "kind") return transactionKindLabels[String(value) as keyof typeof transactionKindLabels] || String(value || uiText("Sin tipo", "No type"));
  if (value && typeof value === "object" && "name" in value) return String(value.name);
  if (value === null || value === undefined || value === "") {
    if (field === "category") return uiText("Sin categoría", "Uncategorized");
    if (field.includes("account")) return uiText("Sin cuenta", "No account");
    if (field === "description") return uiText("Sin concepto", "No description");
    return uiText("Sin dato", "No value");
  }
  return String(value);
}

export function reviewInlineValueWithChange(field: ReviewField, current: unknown, change: ReviewChange | undefined, privateAmounts = false, currentLabel = reviewInlineDisplayValue(field, current, privateAmounts)) {
  if (!change) return <span>{currentLabel}</span>;
  return <span className="ui-review-inline__change"><del>{reviewInlineDisplayValue(field, change.previous, privateAmounts)}</del><span aria-hidden="true">→</span><strong>{currentLabel}</strong></span>;
}
