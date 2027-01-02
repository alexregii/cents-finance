import {memo, useId, useLayoutEffect, useMemo, useState, type ReactNode} from "react";
import {AnimatePresence, motion, useIsPresent, useReducedMotion} from "motion/react";
import {motionEase} from "../../shared/lib/motion";
import {displayEuro, formatDate} from "../../format";
import {prepareRuleForMovement} from "../../shared/lib/categoryRuleDraftHandoff";
import {movementIllustration} from "../../shared/adapters/movementIllustration";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import {Button, TextButton} from "../../ui/controls/Button";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {ReviewChanges} from "../../ui/finance/ReviewChanges";
import {ReviewTransactionCard} from "../../ui/finance/ReviewTransactionCard";
import type {PreparedReview, ReviewDraft} from "./adapters/reviewAdapterTypes";
import {ReviewCategory} from "./PreparedReviewFields";
import {existingConceptRule} from "./reviewRuleModel";
import {ReviewActions, type TransferLink} from "./ReviewActions";
import {ReviewDetails} from "./ReviewDetails";
import type {ReviewQueue} from "./useReviewQueue";
import type {ReviewEntry} from "./useReviewExitQueue";
import {getIntlLocale} from "../../shared/i18n/locale";
import {useI18n} from "../../shared/i18n/catalog";

const rowStatuses = {imported: "review.rowImported", skipped: "review.rowSkipped", pending: "review.rowPending"} as const;
const entryDate = (entry: ReviewEntry) => "sourceId" in entry ? entry.item.date : entry.date;
export const hasWarning = (entry: ReviewEntry) => "sourceId" in entry && entry.decision === "pending" &&
  (entry.attentionIssues.length > 0 || entry.ambiguousCategoryOptions !== undefined);
const shortDate = (value: string) => {
  const date = new Date(value + "T00:00:00Z");
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(getIntlLocale(), {day: "numeric", month: "short", timeZone: "UTC"}).format(date);
};

type OpenRuleEditor = (search: URLSearchParams) => void;
type AcceptSuggestion = (row: PreparedReview) => void;

export function ReviewList({bank, csv, warningsOnly, transfer, emptyText, onRuleEditor, onAccept}: {
  onRuleEditor: OpenRuleEditor;
  onAccept?: AcceptSuggestion;
  bank?: ReviewQueue;
  csv?: ReviewQueue;
  warningsOnly: boolean;
  transfer: TransferLink;
  emptyText: string;
}) {
  const {t} = useI18n();
  const [ignored, setIgnored] = useState(() => new Map<string, string>());
  const entries = useMemo(() => {
    const merged = [...bank?.display ?? [], ...csv?.display ?? []];
    return (warningsOnly ? merged.filter(hasWarning) : merged)
      .sort((a, b) => entryDate(b).localeCompare(entryDate(a)));
  }, [bank?.display, csv?.display, warningsOnly]);
  return <div className="review-list" aria-busy={csv?.loading || undefined}>
    {entries.map((row) => {
      if (!("sourceId" in row)) return <div className="review-history-row" key={`csv:${row.id}`}>
        <strong>{row.description}</strong>
        <MoneyAmount value={row.kind === "expense" ? -row.amount : row.amount} privateAmounts={csv?.privateAmounts} animated={false} />
        <small>{t("review.row", {num: row.row_number})} · {formatDate(row.date)} · {row.category?.display_name || t("tx.uncategorized")} · {Object.prototype.hasOwnProperty.call(rowStatuses, row.status) ? t(rowStatuses[row.status as keyof typeof rowStatuses]) : row.status_display}</small>
      </div>;
      const queue = row.source === "bank" ? bank : csv;
      return queue && <PreparedReviewCard key={row.item.id} queue={queue} prepared={row}
        onAccept={onAccept} ignoredVersion={ignored.get(row.item.id)}
        onIgnore={(version) => setIgnored((current) => new Map(current).set(row.item.id, version))}
        transfer={row.source === "bank" ? transfer : undefined} onRuleEditor={onRuleEditor} />;
    })}
    {!entries.length && emptyText && <p id="review-empty" className="empty-state" tabIndex={-1}>{emptyText}</p>}
  </div>;
}

const ReviewIdentity = memo(function ReviewIdentity({prepared, privateAmounts, expanded}: {prepared: PreparedReview; privateAmounts: boolean; expanded: boolean}) {
  const {t} = useI18n();
  const {item, source} = prepared;
  const transfer = prepared.attentionIssues.some(({code}) => code === "possible-transfer");
  const illustration = transfer ? "shift" : movementIllustration(item.description, item.category?.name);
  return <>
    <MovementIllustration kind={illustration} />
    <strong data-review-inline-field="description">{item.description}</strong>
    <span data-review-inline-field="amount"><MoneyAmount value={item.signedAmount} showPlus fitToRow privateAmounts={privateAmounts}
      animated={false} tone={item.signedAmount > 0 ? "income" : "neutral"} /></span>
    <span className="review-origin">
      <small data-review-inline-field="account">{t(source === "csv" ? "review.csv" : "review.bank")} · {item.account?.name || t("review.noAccount")}
      {prepared.history === "reopened" && ` · ${t("review.reopened")}`}</small>
      <time data-review-inline-field="date" dateTime={item.date} title={formatDate(item.date)}>{expanded ? formatDate(item.date) : shortDate(item.date)}</time>
    </span>
  </>;
});

function ReviewComparison({prepared, queue}: {prepared: PreparedReview; queue: ReviewQueue}) {
  const {t} = useI18n();
  const {comparisonsStale, privateAmounts, review} = queue;
  const {comparison, attentionIssues, item} = prepared;
  const duplicate = attentionIssues.some(({code}) => code === "possible-duplicate");
  return <>
    {(duplicate || prepared.actions.force) && comparisonsStale && <p role="status">
      {t("review.comparisonStale")} <TextButton onClick={review.reload}>{t("review.recheck")}</TextButton>
    </p>}
    {duplicate && !comparisonsStale && (comparison ? <div className="review-comparison">
      <small>{t(comparison.source === "ledger" ? "review.alreadyRecorded" : comparison.source === "csv" ? "review.pendingInCsv" : "review.pendingInBank")}</small>
      <strong>{comparison.description}</strong>
      <MoneyAmount value={comparison.signed_amount} showPlus privateAmounts={privateAmounts} animated={false} />
      <small>{formatDate(comparison.date)} · {item.account?.name}</small>
      <p>{t(comparison.source === "ledger" ? "review.dupLedgerHint" : "review.dupQueueHint")}</p>
    </div> : <p>{t("review.dupNoMatch")}</p>)}
    {attentionIssues.filter(({code}) => code !== "possible-duplicate").map(({code, message}) => <p key={code}>{message}</p>)}
  </>;
}

function RuleSuggestion({rule, onAccept, onIgnore}: {
  rule: NonNullable<PreparedReview["ruleSuggestion"]>;
  onAccept: () => void;
  onIgnore: () => void;
}) {
  const {t} = useI18n();
  const title = useId();
  const reason = useId();
  return <div className="review-suggestion" role="group" aria-labelledby={title} aria-describedby={reason}>
    <div>
      <strong id={title}>{t("review.suggestion.title", {category: rule.category.display_name})}</strong>
      <p id={reason}>{t(`review.suggestion.why.${rule.match_mode}`, {description: rule.description})}{" "}
        {(rule.amount_min !== null || rule.amount_max !== null) && t("review.suggestion.limited") + " "}
        {t(rule.account_id === null ? "review.suggestion.scopeAll" : "review.suggestion.scopeOne")}
      </p>
    </div>
    <div className="review-suggestion-actions">
      <Button variant="secondary" aria-haspopup="dialog" aria-describedby={title} onClick={(event) => {
        event.currentTarget.closest("article")?.querySelector<HTMLElement>(".review-identity")?.focus({preventScroll: true});
        onAccept();
      }}>{t("review.suggestion.accept")}</Button>
      <TextButton onClick={(event) => {
        event.currentTarget.closest("article")?.querySelector<HTMLElement>(".review-category-choice")?.focus({preventScroll: true});
        onIgnore();
      }}>{t("review.suggestion.ignore")}</TextButton>
    </div>
  </div>;
}

function ReviewExpansion({children, comparisonId}: {children: ReactNode; comparisonId?: string}) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const collapsed = {height: 0, opacity: 0.35};
  function revealComparison() {
    if (comparisonId && present) document.getElementById(comparisonId)?.closest("[data-review-item]")?.scrollIntoView?.({block: "nearest"});
  }
  useLayoutEffect(() => {
    if (reduced) revealComparison();
  }, [comparisonId, reduced]);
  return <motion.div className="review-card-reveal" inert={!present} aria-hidden={!present || undefined}
    initial={reduced ? false : collapsed} animate={{height: "auto", opacity: 1}}
    exit={{...collapsed, transition: {duration: reduced ? 0 : 0.15, ease: motionEase}}}
    transition={{duration: reduced ? 0 : 0.2, ease: motionEase}}
    onAnimationComplete={reduced ? undefined : revealComparison}
  >{children}</motion.div>;
}

function PreparedReviewCard({prepared, queue, transfer, onRuleEditor, onAccept, ignoredVersion, onIgnore}: {
  prepared: PreparedReview;
  queue: ReviewQueue;
  transfer?: TransferLink;
  onRuleEditor: OpenRuleEditor;
  onAccept?: AcceptSuggestion;
  ignoredVersion?: string;
  onIgnore: (version: string) => void;
}) {
  const {t} = useI18n();
  const {review, privateAmounts, selectionMode, editor} = queue;
  const {sourceId: id, item} = prepared;
  const exiting = queue.exiting.has(id);
  const disabled = queue.loading || queue.batchBusy || exiting;
  const editingDisabled = disabled || (queue.actions.has(id) && prepared.source === "bank");
  const selected = queue.selected.has(id);
  const canSelect = selectionMode && queue.selectable.has(id);
  const editable = !selectionMode && prepared.capabilities.editableFields.includes("category");
  const [choosing, setChoosing] = useState(false);
  if (choosing && !editable) setChoosing(false);
  const edit = (patch: Partial<ReviewDraft>) => review.editDraft(prepared, patch);
  const [panel, setPanel] = useState<"comparison" | "details" | null>(null);
  const open = panel !== null;
  const comparing = panel === "comparison";
  const [showNewCategory, setShowNewCategory] = useState(false);
  const categoryDraft = prepared.draft.new_category || prepared.draft.new_subcategory;
  const creatingCategory = panel === "details" && prepared.capabilities.canPersistStandaloneEdit &&
    (showNewCategory || Boolean(categoryDraft));
  // Once submitted, only a failed save or a newer draft should keep the form open.
  if (showNewCategory && (!open || queue.actions.has(id))) setShowNewCategory(false);
  const rule = onAccept && !creatingCategory && editable && !editingDisabled && transfer?.id !== id &&
    prepared.ruleSuggestion && review.canSuggest(prepared.source, id) ? prepared.ruleSuggestion : undefined;
  const ignored = rule?.review_version === ignoredVersion;
  const detailsId = useId();
  if (selectionMode && open) setPanel(null);
  const closePanel = () => {
    if (transfer?.id === id) transfer.close(id);
    setPanel(null);
  };
  const onToggle = () => {
    if (open) return closePanel();
    const duplicateOnly = prepared.attentionIssues.length === 1 && prepared.attentionIssues[0].code === "possible-duplicate";
    setPanel(duplicateOnly && !prepared.draftIsDirty ? "comparison" : "details");
  };
  const [handoffError, setHandoffError] = useState(false);
  const account = prepared.contextAccountId;
  const {kind} = prepared.draft;
  const canReviewRule = account !== undefined && Number.isSafeInteger(account) && account > 0 &&
    prepared.draft.account === String(account) && Boolean(item.description.trim()) && kind !== "transfer";
  const existing = open && canReviewRule ? existingConceptRule(prepared) : undefined;
  const reviewRule = () => {
    if (!canReviewRule) return;
    if (existing) {
      onRuleEditor(new URLSearchParams({rule: String(existing.id)}));
      return;
    }
    if (!prepareRuleForMovement({
      kind, description: item.description, category: Number(prepared.draft.category), account,
    })) {
      setHandoffError(true);
      return;
    }
    setHandoffError(false);
    onRuleEditor(new URLSearchParams("focus=new-rule"));
  };
  const actionProps = {prepared, queue, transfer, open, detailsId, onToggle};
  const identity = <ReviewIdentity prepared={prepared} privateAmounts={privateAmounts} expanded={panel === "details"} />;
  const incorporated = prepared.decision !== "pending";
  return <ReviewTransactionCard
    item={item} selectionMode={selectionMode} selected={canSelect && selected}
    onSelect={canSelect && !disabled ? () => queue.select(id, !selected) : undefined}
    preparationKey={prepared.preparation} historyKey={prepared.history} decisionKey={prepared.decision}
    editing={open} exiting={exiting} onExitComplete={() => queue.completeExit(id)}
    content={<>
      <div className="review-card-main">
        {selectionMode ? <div className="review-identity">{identity}</div> :
          <button type="button" className="review-identity" aria-label={t(panel === "details" ? "review.closeDetailsOf" : "review.moreDetailsOf", {name: item.description})}
            aria-description={[item.account?.name, formatDate(item.date), displayEuro(item.signedAmount, privateAmounts)].filter(Boolean).join(" · ")}
            aria-expanded={panel === "details"} aria-controls={open ? detailsId : undefined}
            onClick={(event) => {
              event.currentTarget.focus({preventScroll: true});
              if (panel === "details") closePanel();
              else setPanel("details");
            }}>{identity}</button>}
        {!creatingCategory && <div className="review-category" data-review-inline-field="category">
          {categoryDraft && editable ?
            <Button className="review-category-choice ui-pill" disabled={editingDisabled} onClick={() => setPanel("details")}>
              {t("review.newCategory")} · {categoryDraft}
            </Button> :
          <ReviewCategory prepared={prepared} disabled={editingDisabled} editable={editable}
            choosing={choosing} setChoosing={setChoosing} suggested={Boolean(rule && !ignored)}
            categoriesByKind={editor.categoriesByKind} onCategoryChange={(category) => edit({category})} />}
        </div>}
        {!creatingCategory && <div className="review-decision">
          {incorporated ? <span>{t("review.incorporated")}</span> : selectionMode ? canSelect ?
            <label className="prepared-review-select">
              <input type="checkbox" aria-label={t("tx.selectItem", {description: item.description})}
                aria-description={`${formatDate(item.date)}, ${t("review.accountLabel", {name: item.account?.name || item.sourceLabel || t("review.noAccount")})}`}
                checked={selected} disabled={disabled} onChange={(event) => queue.select(id, event.target.checked)} />
            </label> : <span>{t("review.individualReview")}</span> :
            <ReviewActions {...actionProps} />}
        </div>}
      </div>
      {rule && onAccept && !choosing && (ignored ?
        <span className="review-suggestion-ignored" role="status">{t("review.suggestion.ignored")}</span> :
        <RuleSuggestion key={rule.review_version} rule={rule} onAccept={() => onAccept(prepared)}
          onIgnore={() => onIgnore(rule.review_version)} />)}
      {prepared.blockingIssues.map(({code, message}) => code === "category-missing"
        ? <span className="sr-only" key={code}>{t("review.chooseCategoryBlocker")}</span>
        : <span className="review-blocker" key={code} role="alert">{message}</span>)}
      <AnimatePresence initial={false}>
        {open && <ReviewExpansion key="details" comparisonId={comparing ? detailsId : undefined}>
          <section id={detailsId} className="review-card-expanded" aria-label={t(comparing ? "review.comparisonOf" : "review.moreDetailsOf", {name: item.description})}>
            <ReviewComparison prepared={prepared} queue={queue} />
            {!comparing && <>
              {(incorporated || prepared.source === "csv" || item.sourceLabel !== item.account?.name) &&
                <small className="prepared-review-origin">{t(item.kind === "expense" ? "review.expense" : "review.income")} · {item.sourceLabel}</small>}
              <ReviewChanges changes={prepared.changes} privateAmounts={privateAmounts} />
              <ReviewDetails prepared={prepared} disabled={editingDisabled} creatingCategory={creatingCategory}
                refundCandidates={editor.refundCandidates} edit={edit} />
              {handoffError && <p role="alert">{t("review.createRuleError")}</p>}
            </>}
            {!incorporated && <ReviewActions {...actionProps} secondary comparing={comparing} creatingCategory={creatingCategory}>
              {!comparing && (creatingCategory ?
                <Button variant="secondary" disabled={editingDisabled} onClick={() => {
                  setShowNewCategory(false);
                  edit({new_category: "", new_subcategory: ""});
                }}>{t("common.cancel")}</Button> : <>
                  {prepared.capabilities.canEditDraft && prepared.draft.category && canReviewRule &&
                    <Button variant="secondary" disabled={editingDisabled} onClick={reviewRule}
                      aria-label={existing ? t(existing.account_id === null ? "review.suggestion.editAll" : "review.suggestion.editOne") : undefined}>
                      {t(existing ? "review.reviewRule" : "review.createRule")}
                    </Button>}
                  {prepared.capabilities.canPersistStandaloneEdit &&
                    <Button variant="secondary" disabled={editingDisabled || queue.actions.has(id)} onClick={() => setShowNewCategory(true)}>{t("review.newCategory")}</Button>}
                </>)}
            </ReviewActions>}
            {transfer?.id === id && transfer.panel}
          </section>
        </ReviewExpansion>}
      </AnimatePresence>
    </>}
  />;
}
