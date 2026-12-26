import {displayEuro, formatDate} from "../../format";
import {uiText} from "../foundations/locale";
import type {ReviewField} from "./ReviewItem";
import {transactionKindLabels} from "./TransactionIdentity";

export function reviewInlineDisplayValue(field: ReviewField, value: unknown, privateAmounts = false) {
  if (field === "amount") return displayEuro(Number(value), privateAmounts);
  if (field === "date") return value ? formatDate(String(value)) : uiText("noDate");
  if (field === "kind") return transactionKindLabels[String(value) as keyof typeof transactionKindLabels] || String(value || uiText("noType"));
  if (value && typeof value === "object" && "name" in value) return String(value.name);
  if (value === null || value === undefined || value === "") {
    if (field === "category") return uiText("uncategorized");
    if (field.includes("account")) return uiText("noAccount");
    if (field === "description") return uiText("noDescription");
    return uiText("noValue");
  }
  return String(value);
}
