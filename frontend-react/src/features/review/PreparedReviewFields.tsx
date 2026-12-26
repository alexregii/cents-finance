import {useLayoutEffect, useRef} from "react";
import {Pencil} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {TransactionCategoryEditor} from "../../ui/finance/TransactionCategoryEditor";
import type {PreparedReview} from "./adapters/reviewAdapterTypes";
import type {ReviewEditorOptions} from "./adapters/reviewEditorAdapter";
import {useI18n} from "../../shared/i18n/catalog";

export function ReviewCategory({prepared, categoriesByKind, onCategoryChange, disabled, editable, choosing, setChoosing, suggested}: {
  prepared: PreparedReview;
  categoriesByKind: ReviewEditorOptions["categoriesByKind"];
  onCategoryChange: (value: string) => void;
  disabled: boolean;
  editable: boolean;
  choosing: boolean;
  setChoosing: (open: boolean) => void;
  suggested: boolean;
}) {
  const {t} = useI18n();
  const {draft, item, preservedAllocationLabels} = prepared;
  const anchor = useRef<{card: HTMLElement; top: number} | null>(null);
  const buttonId = `prepared-review-inline-value-${item.id}-category`;
  const editorId = `prepared-review-inline-editor-${item.id}-category`;

  const toggleEditor = (open: boolean, restoreFocus = true) => {
    const card = document.getElementById(open ? buttonId : editorId)?.closest<HTMLElement>("[data-review-item]");
    if (restoreFocus && card) anchor.current = {card, top: card.getBoundingClientRect().top};
    setChoosing(open);
  };

  useLayoutEffect(() => {
    const previous = anchor.current;
    anchor.current = null;
    if (choosing) document.getElementById(editorId)?.querySelector("input")?.focus({preventScroll: true});
    if (!previous?.card.isConnected) return;
    if (!choosing) document.getElementById(buttonId)?.focus({preventScroll: true});
    const drift = previous.card.getBoundingClientRect().top - previous.top;
    if (Math.abs(drift) > 1) window.scrollBy({top: drift, behavior: "instant"});
  }, [choosing, editorId, buttonId]);

  const label = preservedAllocationLabels?.length ? t("review.split") : item.category?.name;
  if (!editable) return <span className="review-category-label">{label || t("tx.uncategorized")}</span>;
  if (choosing) return <div id={editorId} className="review-category-editor">
    <TransactionCategoryEditor placeholder={t("review.searchCategory")}
      categories={prepared.ambiguousCategoryOptions ?? (draft.kind === "transfer" ? [] : categoriesByKind[draft.kind])}
      allowUncategorized={!prepared.ambiguousCategoryOptions}
      value={draft.category} onChange={(next) => {
        if (!disabled && next !== draft.category) onCategoryChange(next);
        toggleEditor(false);
      }}
      onCancel={(restoreFocus) => toggleEditor(false, Boolean(restoreFocus))} />
  </div>;
  const choice = t(suggested ? "review.suggestion.change" : "review.chooseCategory");
  return <Button id={buttonId} className="review-category-choice" disabled={disabled}
    aria-label={label ? t("review.categoryValueAria", {label}) : choice} aria-haspopup="listbox"
    onClick={() => toggleEditor(true)}>
    <span>{label || choice}</span><Pencil aria-hidden="true" />
  </Button>;
}
