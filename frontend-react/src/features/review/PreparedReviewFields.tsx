import {useLayoutEffect, useRef} from "react";
import {Pencil} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {TransactionCategoryEditor} from "../../ui/finance/TransactionCategoryEditor";
import type {PreparedReview} from "./adapters/reviewAdapterTypes";
import type {ReviewEditorOptions} from "./adapters/reviewEditorAdapter";
import {useI18n} from "../../shared/i18n/catalog";

// Constrain the list itself so the combobox can scroll its active option
// without moving the row or placing it under either navigation bar.
function fitCategoryList(editor: HTMLElement) {
  const place = () => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const viewport = window.visualViewport;
    const top = Math.max(viewport?.offsetTop ?? 0, document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0);
    const bottom = Math.min(viewport ? viewport.offsetTop + viewport.height : innerHeight,
      document.querySelector(".bottom-nav")?.getBoundingClientRect().top || innerHeight);
    editor.toggleAttribute("data-tight", bottom - top < 10 * rem);
    const anchor = editor.getBoundingClientRect();
    const above = anchor.top - top;
    const below = bottom - anchor.bottom;
    // Keep the description visible if two choices fit below the field.
    const up = above > below && below < 6 * rem;
    // At very short heights, fit one option and leave space for the focus ring.
    const gap = 3;
    const option = 44 + 2 + gap;
    const minTop = top + (up ? option : gap);
    const maxTop = bottom - anchor.height - (up ? gap : option);
    const y = Math.max(minTop, Math.min(anchor.top, maxTop));
    const room = up ? y - top : bottom - y - anchor.height;
    editor.toggleAttribute("data-above", up);
    editor.style.setProperty("--option-room", Math.max(option, room - 4) + "px");
    editor.style.setProperty("--editor-shift", (y - anchor.top) + "px");
  };
  place();
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
  observer?.observe(editor);
  window.addEventListener("resize", place);
  window.visualViewport?.addEventListener("resize", place);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", place);
    window.visualViewport?.removeEventListener("resize", place);
  };
}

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
    const editor = choosing ? document.getElementById(editorId) : null;
    editor?.querySelector("input")?.focus({preventScroll: true});
    if (previous?.card.isConnected) {
      if (!choosing) document.getElementById(buttonId)?.focus({preventScroll: true});
      const drift = previous.card.getBoundingClientRect().top - previous.top;
      if (Math.abs(drift) > 1) window.scrollBy({top: drift, behavior: "instant"});
    }
    if (editor) return fitCategoryList(editor);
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
  return <Button id={buttonId} className="review-category-choice ui-pill" disabled={disabled}
    aria-label={label ? t("review.categoryValueAria", {label}) : choice} aria-haspopup="listbox"
    onClick={() => toggleEditor(true)}>
    <span>{label || choice}</span><Pencil aria-hidden="true" />
  </Button>;
}
