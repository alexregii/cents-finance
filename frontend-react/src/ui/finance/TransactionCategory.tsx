import {EntityMarker} from "./EntityMarker";
import type {LedgerEntity} from "./LedgerItem";
import {uiText, useUiLocale} from "../foundations/locale";

export function TransactionCategory({category, missingLabel}: {
  category: LedgerEntity | null;
  missingLabel?: string;
}) {
  const locale = useUiLocale();
  return category
    ? <span className="ui-transaction-category"><EntityMarker entity={category} kind="category" /></span>
    : <span className="ui-transaction-category is-warning">{missingLabel ?? uiText("Sin categoría", "Uncategorized", locale)}</span>;
}
