import {useEffect, useEffectEvent, useRef, type ReactNode, type RefObject} from "react";
import {joinClasses} from "../controls/joinClasses";
import type {ReviewDecision, ReviewHistory, ReviewItem, ReviewPreparation} from "./ReviewItem";

type ReviewTransactionCardProps = {
  item: Pick<ReviewItem, "id" | "status">;
  content: ReactNode;
  preparationKey: ReviewPreparation;
  historyKey: ReviewHistory;
  decisionKey: ReviewDecision;
  editing?: boolean;
  selected?: boolean;
  selectionMode?: boolean;
  onSelect?: () => void;
  exiting?: boolean;
  onExitComplete?: () => void;
};

function useExitCompletion(cardRef: RefObject<HTMLElement | null>, exiting: boolean, onExitComplete?: () => void) {
  const notifyExit = useEffectEvent(() => onExitComplete?.());
  useEffect(() => {
    const card = cardRef.current;
    if (!exiting || !card) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const frame = window.requestAnimationFrame(notifyExit);
      return () => window.cancelAnimationFrame(frame);
    }
    const finish = () => {
      cleanup();
      notifyExit();
    };
    const transitionEnd = (event: TransitionEvent) => {
      if (event.target === card && event.propertyName === "grid-template-rows") finish();
    };
    const fallback = window.setTimeout(finish, 280);
    card.addEventListener("transitionend", transitionEnd);
    const cleanup = () => {
      card.removeEventListener("transitionend", transitionEnd);
      window.clearTimeout(fallback);
    };
    return cleanup;
  }, [cardRef, exiting]);
}

export function ReviewTransactionCard(props: ReviewTransactionCardProps) {
  const {item, editing = false, exiting = false, preparationKey, historyKey, decisionKey, selectionMode, onSelect} = props;
  const cardRef = useRef<HTMLElement>(null);
  useExitCompletion(cardRef, exiting, props.onExitComplete);

  return <article
    ref={cardRef}
    className={joinClasses(
      "ui-review-transaction-card",
      exiting && "ui-review-transaction-card--exiting",
    )}
    data-review-item={item.id}
    data-review-state={item.status}
    data-review-preparation={preparationKey}
    data-review-history={historyKey}
    data-review-reopened={historyKey === "reopened" || undefined}
    data-review-decision={decisionKey}
    data-review-editing={editing}
    data-review-layout="compact"
    data-review-selected={props.selected || undefined}
    data-review-selection-mode={selectionMode || undefined}
    data-review-exiting={exiting || undefined}
    onClick={(event) => {
      if (!selectionMode || !onSelect) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('button, input, select, textarea, a, label, [role="button"], [role="combobox"], [role="option"], [role="listbox"]')) return;
      onSelect();
    }}
  >
    <div className="ui-review-transaction-card__body">{props.content}</div>
  </article>;
}
