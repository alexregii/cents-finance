import {EntityMarker} from "./EntityMarker";
import type {LedgerEntity} from "./LedgerItem";
import {uiText, useUiLocale} from "../foundations/locale";

export function TransactionCategory({category}: {
  category: LedgerEntity | null;
}) {
  const locale = useUiLocale();
  return category
    ? <span className="ui-transaction-category"><EntityMarker entity={category} kind="category" /></span>
    : <span className="ui-transaction-category is-warning">{uiText("Sin categoría", "Uncategorized", locale)}</span>;
}
