import {useEffect, useEffectEvent, useId, useLayoutEffect, useRef, type ReactNode, type RefObject} from "react";
import {Button} from "../controls/Button";
import {joinClasses} from "../controls/joinClasses";
import {ReviewChanges} from "./ReviewChanges";
import {TransactionAmount} from "./TransactionAmount";
import {TransactionCategory} from "./TransactionCategory";
import {TransactionIdentity} from "./TransactionIdentity";
import {TransactionMetadata} from "./TransactionMetadata";
import {TransactionStatus} from "./TransactionStatus";
import {uiText, useUiLocale} from "../foundations/locale";
import type {ReviewDecision, ReviewHistory, ReviewIssue, ReviewItem, ReviewPreparation} from "./ReviewItem";

export {ReviewChanges};

type ReviewTransactionCardProps = {
  item: ReviewItem;
  privateAmounts?: boolean;
  /** A compact card supplies its identity and disclosures in a single slot. */
  content?: ReactNode;
  inlineAmount?: ReactNode;
  inlineDate?: ReactNode;
  inlineConcept?: ReactNode;
  inlineContent?: ReactNode;
  inlineIssues?: ReactNode;
  editing?: boolean;
  editor?: ReactNode;
  categoryEditor?: ReactNode;
  quickFix?: ReactNode;
  selectionControl?: ReactNode;
  decisionActions?: ReactNode;
  editLabel?: string;
  editButtonTone?: "primary" | "secondary";
  statusLabel?: string;
  preparationKey: ReviewPreparation;
  historyKey?: ReviewHistory;
  historyLabel?: string;
  reopened?: boolean;
  decisionKey?: ReviewDecision;
  decisionLabel?: string;
  /** Count already classified by the feature; it never infers blocking rules from issue codes. */
  blockingIssueCount?: number;
  attentionIssues?: readonly ReviewIssue[];
  suppressActions?: boolean;
  selected?: boolean;
  selectionMode?: boolean;
  onSelect?: () => void;
  exiting?: boolean;
  onExitComplete?: () => void;
  onEdit?: () => void;
  onCloseEdit?: () => void;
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

function IssueList({issues, blocking = false}: {issues: readonly ReviewIssue[]; blocking?: boolean}) {
  const locale = useUiLocale();
  return <div
    className={joinClasses("ui-review-transaction-card__issues", blocking && "is-blocking")}
    role={blocking ? "alert" : "status"}
  >
    <strong>{blocking ? uiText("Todavía no se puede importar", "Cannot be imported yet", locale) : uiText("Necesita atención", "Needs attention", locale)}</strong>
    <ul>{issues.map((issue) => <li key={issue.code}>{issue.message}</li>)}</ul>
  </div>;
}

export function ReviewTransactionCard(props: ReviewTransactionCardProps) {
  const locale = useUiLocale();
  const {item, editing = false, exiting = false, preparationKey, historyKey, decisionKey} = props;
  const {inlineAmount, inlineDate, inlineConcept, inlineContent, inlineIssues} = props;
  const {selectionControl, selectionMode, onSelect, onEdit, decisionActions, attentionIssues = []} = props;
  const editorId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const editorRef = useRef<HTMLElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const inlineMode = Boolean(inlineContent);
  const chronological = Boolean(inlineDate);
  const editTone = editing ? "secondary" : props.editButtonTone ?? "secondary";
  const blockingCount = props.blockingIssueCount ?? item.issues.length;
  const showActions = !props.suppressActions && Boolean(onEdit || editing || decisionActions);
  const showDecision = Boolean(props.decisionLabel) && (!inlineMode || decisionKey === "incorporated");
  const editorOpen = editing && Boolean(props.editor);
  const wasOpen = useRef(false);

  useExitCompletion(cardRef, exiting, props.onExitComplete);

  useLayoutEffect(() => {
    // Activity reconnects layout effects when the tab becomes visible. Only an
    // actual change to the editor should move focus.
    if (editorOpen === wasOpen.current) return;
    wasOpen.current = editorOpen;
    const editor = editorRef.current;
    if (!editorOpen || !editor) {
      editButtonRef.current?.focus({preventScroll: true});
      return;
    }
    const field = editor.querySelector<HTMLElement>(
      'input:enabled:not([type="hidden"]), select:enabled, textarea:enabled, button:enabled',
    );
    (field ?? editor).focus({preventScroll: true});
  }, [editorOpen]);

  return <article
    ref={cardRef}
    className={joinClasses(
      "ui-review-transaction-card",
      `ui-review-transaction-card--${item.status}`,
      exiting && "ui-review-transaction-card--exiting",
    )}
    data-review-item={item.id}
    data-review-state={item.status}
    data-review-preparation={preparationKey}
    data-review-history={historyKey}
    data-review-history-label={historyKey}
    data-review-reopened={props.reopened || undefined}
    data-review-decision={decisionKey}
    data-review-editing={editing}
    data-review-layout={props.content ? "compact" : chronological ? "chronological" : undefined}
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
    <div className="ui-review-transaction-card__body">
      {props.content ?? <>
      {chronological ? <>
        <div className="ui-review-transaction-card__date">
          {selectionControl}
          {inlineDate}
          {historyKey === "reopened" && <span className="ui-review-history">{uiText("Reabierto", "Reopened", locale)}</span>}
        </div>
        <div className="ui-review-transaction-card__headline">{inlineConcept}{inlineAmount}</div>
      </> : <div className="ui-review-transaction-card__top">
        <div className="ui-review-transaction-card__status" aria-label={uiText("Historia y preparación de revisión", "Review history and readiness", locale)}>
          {selectionControl}
          {props.historyLabel || item.sourceLabel ? <div className="ui-review-transaction-card__history">
            {props.historyLabel ? <span className="ui-review-history" data-review-history-label={historyKey}>{props.historyLabel}</span> : null}
            {item.sourceLabel ? <span className="ui-review-source-label">{item.sourceLabel}</span> : null}
          </div> : null}
          {!inlineMode || preparationKey === "blocked" ? <TransactionStatus state={item.status} label={props.statusLabel} /> : null}
        </div>
        {inlineAmount || <TransactionAmount
          value={item.signedAmount}
          privateAmounts={props.privateAmounts}
          tone={item.kind === "transfer" ? "neutral" : item.kind}
          label={uiText("Importe", "Amount", locale)}
          animated={false}
        />}
      </div>}
      {props.reopened && !inlineMode && <p className="ui-review-transaction-card__reopened" role="status">
        <strong>{uiText("Reabierto", "Reopened", locale)}</strong> · {uiText("Cambió después de una revisión anterior", "Changed after a previous review", locale)}
      </p>}
      {inlineMode ? inlineContent : <>
        <TransactionIdentity description={item.description} date={item.date} account={item.account} kind={item.kind} />
        <TransactionMetadata
          isRefund={item.isRefund}
          isTransfer={item.kind === "transfer"}
          transferFrom={item.transferFrom}
          transferTo={item.transferTo}
          attachmentCount={item.attachmentCount}
        />
        {item.kind !== "transfer" ? <TransactionCategory category={item.category} /> : null}
        {item.showMissingCategory ? <p className="ui-review-transaction-card__missing">{uiText("Falta categoría.", "Missing category.", locale)}</p> : null}
        {props.categoryEditor ? (
          <section className="ui-review-transaction-card__category-action" data-review-category-editor aria-label={uiText("Completar categoría", "Select category", locale)}>
            {props.categoryEditor}
          </section>
        ) : null}
        {props.quickFix ? (
          <section className="ui-review-transaction-card__quick-fix" data-review-quick-fix aria-label={uiText("Completar dato pendiente", "Complete missing detail", locale)}>
            {props.quickFix}
          </section>
        ) : null}
        <ReviewChanges changes={item.changes} privateAmounts={props.privateAmounts} />
      </>}
      {inlineIssues}
      {inlineMode && !chronological && blockingCount > 0 && (
        <div className="ui-review-inline__issues ui-review-inline__issues--blocking" data-review-blocking-summary role="alert">
          <strong>{locale === "en"
            ? (blockingCount === 1 ? "1 issue prevents import" : `${blockingCount} issues prevent import`)
            : (blockingCount === 1 ? "Hay 1 problema que impide la importación" : `Hay ${blockingCount} problemas que impiden la importación`)}</strong>
          <span>{uiText("Corrige los datos marcados para importar este movimiento.", "Fix the highlighted fields to import this transaction.", locale)}</span>
        </div>
      )}
      {!inlineMode && attentionIssues.length > 0 && <IssueList issues={attentionIssues} />}
      {!inlineMode && blockingCount > 0 && <IssueList issues={item.issues} blocking />}
      {showDecision && <div className="ui-review-transaction-card__decision" data-review-decision-label={decisionKey}>
        <span>{inlineMode ? uiText("Estado", "Status", locale) : uiText("Decisión", "Decision", locale)}</span>
        <strong>{props.decisionLabel}</strong>
      </div>}
      {showActions && <div className="ui-review-transaction-card__actions">
        {onEdit || editing ? (
          <div className={editTone === "primary" ? "ui-review-transaction-card__primary-action" : "ui-review-transaction-card__secondary-actions"}>
            <Button
              ref={editButtonRef}
              variant={editTone}
              aria-expanded={editing}
              aria-controls={editorOpen ? editorId : undefined}
              onClick={editing ? props.onCloseEdit : onEdit}
            >
              {editing ? (inlineMode ? uiText("Cerrar detalles", "Close details", locale) : uiText("Cerrar edición", "Close editor", locale)) : props.editLabel ?? uiText("Editar datos", "Edit details", locale)}
            </Button>
          </div>
        ) : null}
        {!editing && decisionActions ? <div className="ui-review-transaction-card__primary-action">{decisionActions}</div> : null}
      </div>}
      {editorOpen && <section
        ref={editorRef}
        id={editorId}
        className="ui-review-transaction-card__editor"
        aria-label={uiText(`${inlineMode ? "Más detalles de" : "Editor de"} ${item.description}`, `${inlineMode ? "More details for" : "Editor for"} ${item.description}`, locale)}
        tabIndex={-1}
      >
        {!inlineMode && <h4>{uiText("Editar movimiento", "Edit transaction", locale)}</h4>}
        {props.editor}
      </section>}
      </>}
    </div>
  </article>;
}
