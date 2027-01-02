import {draftChanged} from "./draftChanged";
import {DecimalInput} from "../../ui/controls/FormField";
import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {AmountFact, InlineAmount} from "./PlanningAmounts";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {useRef, useState, type MouseEvent, type ReactNode} from "react";
import {AnimatePresence, motion, useReducedMotion} from "motion/react";
import {ChevronRight, Loader2} from "lucide-react";
import {ApiError} from "../../shared/api/client";
import {formatDate, formatMonth} from "../../format";
import {addDays} from "./planningDates";
import {ErrorBanner, Panel, SectionHeader} from "../../shared/components/ui";
import {storeCategoryRuleDraftHandoff} from "../../shared/lib/categoryRuleDraftHandoff";
import {transactionIntentHref} from "../../shared/lib/transactionIntent";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import type {PlanningPayload, SubscriptionCandidate} from "../../shared/model/planning";
import {planningApi} from "./api";
import {Button, ButtonLink, TextButton, TextLink} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {inViewport} from "./focusPlanningResult";
import {usePlanningPage} from "./usePlanningPage";
import {usePlanRefresh} from "./useMonthlyPlan";

export function PlanningProjectionPanel({planning, monthNavigation}: {planning: PlanningPayload; monthNavigation?: ReactNode}) {
  const {t} = useI18n();
  const projection = planning.projection;
  const hasForecast = projection?.sufficient;
  const {status, partial} = planning.period;
  // The ledger reports the final day as current but no longer partial.
  const method = status === "future" ? "planning.proj.methodFuture"
    : partial ? "planning.proj.methodCombined" : "planning.proj.methodClosed";
  return (
    <Panel className={`planning-projection-panel${hasForecast ? "" : " is-empty"}`}>
      <SectionHeader action={monthNavigation} title={t(status === "past" ? "planning.proj.titlePast" : "planning.proj.titleForecast")} detail={hasForecast ? t(method) : undefined} />
      {projection && hasForecast ? (
        <>
          <dl className="planning-projection-strip">
            <AmountFact label={t("planning.proj.closingExpense")} value={projection.projected_expense} />
            <AmountFact label={t("planning.proj.closingSavings")} value={projection.projected_savings} tone="savings" />
            <AmountFact label={t("planning.proj.vsMedian")} value={projection.delta_vs_median} tone="expense" />
          </dl>
          {projection.category_watchlist.length ? (
            <div className="planning-watchlist">
              {projection.category_watchlist.map((item) => (
                <a key={item.filters.category ?? item.label} href={transactionIntentHref({month: planning.period.month, ...item.filters})}>
                  <span>
                    <strong>{item.label}</strong>
                    <small><InlineAmount value={item.projected} />{t("planning.proj.projected")} · <InlineAmount value={item.difference} />{t("planning.proj.overRef")}</small>
                  </span>
                  <ChevronRight aria-hidden="true" />
                </a>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className="planning-empty">
          <strong>{t("planning.proj.emptyTitle")}</strong>
          <span>{t("planning.proj.emptyBody")}</span>
        </div>
      )}
    </Panel>
  );
}

type ReviewAction = "accept" | "dismiss" | "recurring" | "category";
type ReviewDraft = {date: string; annualCost: string; monthlyConfirmed: boolean};

type CandidateAction = {key: string; action: ReviewAction | "refresh"};
function SubscriptionReviewSheet({candidate, today, draft, pendingAction, error, edit, reset, onClose, onDecision}: {
  candidate: SubscriptionCandidate;
  today: string;
  draft: ReviewDraft;
  pendingAction: CandidateAction | null;
  error: string;
  edit: (patch: Partial<ReviewDraft>) => void;
  reset?: () => void;
  onClose: () => void;
  onDecision: (action: ReviewAction) => void;
}) {
  const {t} = useI18n();
  const fieldKey = encodeURIComponent(candidate.key);
  const reviewDate = useRef<HTMLInputElement>(null);
  const annualCost = useRef<HTMLInputElement>(null);
  const pending = pendingAction?.key === candidate.key ? pendingAction.action : null;
  const actionButton = (action: ReviewAction, label: string, alreadyActive = false) => {
    const blocked = Boolean(pendingAction) || alreadyActive;
    const props = {
      "aria-disabled": blocked || undefined, "aria-busy": pending === action || undefined,
      "data-candidate-key": candidate.key, "data-candidate-action": action,
      onClick: (event: MouseEvent<HTMLButtonElement>) => {
        if (blocked) return;
        if (action === "accept" && (!reviewDate.current?.reportValidity() || !annualCost.current?.reportValidity())) return;
        event.currentTarget.focus({preventScroll: true});
        onDecision(action);
      },
    };
    const content = pending === action
      ? <><Loader2 className="spin" aria-hidden="true" /> {t(action === "recurring" ? "planning.sub.creatingRecurring" : "planning.sub.saving")}</>
      : label;
    if (action === "dismiss") return <TextButton {...props}>{content}</TextButton>;
    return <Button variant={action === "accept" ? "primary" : "secondary"} {...props}>{content}</Button>;
  };
  return <ActionSheet className="planning-candidate-sheet" title={candidate.description}
    closeLabel={t("planning.sub.closeReview")} onClose={onClose}>
    <div className="planning-candidate-copy">
      <strong>{candidate.account.name} · {candidate.category.display_name}</strong>
      <dl className="planning-candidate-stats">
        <div><dt>{t("planning.sub.median", {count: candidate.months_seen})}</dt><dd><InlineAmount value={candidate.median_amount} />{t("planning.sub.perMonth")}</dd></div>
        <div><dt>{t("planning.sub.annualEstimate")}</dt><dd><InlineAmount value={candidate.annual_cost} /></dd></div>
        <div><dt>{t("planning.sub.lastCharge")}</dt><dd><InlineAmount value={candidate.latest_amount} /> · {formatDate(candidate.last_date)}</dd></div>
        {candidate.confirmed_annual_cost !== null && <div><dt>{t("planning.sub.confirmedAnnual")}</dt><dd><InlineAmount value={candidate.confirmed_annual_cost} /></dd></div>}
      </dl>
      {candidate.exceptional_charge && <small className="planning-candidate-warning">{t("planning.sub.exceptional")}</small>}
      <TextLink href={candidate.movements_url}>{t("nav.viewTransactions")}</TextLink>
    </div>
    {error && <ErrorBanner message={error} />}
    <div className="planning-candidate-review-fields">
      <label htmlFor={`subscription-review-date-${fieldKey}`}>{t("planning.sub.nextReview")}
        <input ref={reviewDate} id={`subscription-review-date-${fieldKey}`} className="ui-input" type="date" required
          min={today} max={addDays(today, 1825)} value={draft.date} disabled={Boolean(pending)} onChange={(event) => edit({date: event.target.value})} />
      </label>
      <label htmlFor={`subscription-review-cost-${fieldKey}`}>{t("planning.sub.confirmedAnnualOpt")}
        <DecimalInput ref={annualCost} id={`subscription-review-cost-${fieldKey}`} className="money-input" range="positive" value={draft.annualCost} placeholder={t("planning.sub.unconfirmed")} disabled={Boolean(pending)} onChange={(event) => edit({annualCost: event.target.value})} />
      </label>
      <label className="planning-candidate-periodicity" htmlFor={`subscription-review-periodicity-${fieldKey}`}>
        <input id={`subscription-review-periodicity-${fieldKey}`} type="checkbox" checked={draft.monthlyConfirmed} disabled={Boolean(pending)} onChange={(event) => edit({monthlyConfirmed: event.target.checked})} />
        {t("planning.sub.confirmMonthly")}
      </label>
    </div>
    {reset && <TextButton disabled={Boolean(pendingAction)} onClick={reset}>{t("common.reset")}</TextButton>}
    <div className="inline-actions planning-candidate-main-actions">
      {actionButton("dismiss", t("planning.sub.dismiss"))}
      {actionButton("accept", t("planning.sub.accept"))}
    </div>
    <div className="inline-actions planning-candidate-automation" role="group" aria-label={t("planning.sub.autoRules")}>
      {actionButton("category", t(candidate.has_category_rule ? "planning.sub.categoryRuleActive" : "planning.sub.createCategoryRule"), candidate.has_category_rule)}
      {actionButton("recurring", t(candidate.has_recurring_rule ? "planning.sub.recurringRuleActive" : "planning.sub.automateRecurring"), candidate.has_recurring_rule)}
    </div>
  </ActionSheet>;
}

export function PlanningAutomationPanel({planning, desktop, load, setError, setStatus, navigateToSettings, isActive = true, showSubscriptionLink, sectionPeriod}: {
  planning: PlanningPayload;
  desktop?: boolean;
  isActive?: boolean;
  showSubscriptionLink?: boolean;
  sectionPeriod?: string;
  load: () => Promise<void>;
  setError: (message: string) => void;
  setStatus: (message: string) => void;
  navigateToSettings: (search: URLSearchParams) => void;
}) {
  const {t} = useI18n();
  const [pendingAction, execute] = useNamedAction<CandidateAction | null>(null);
  const {needsRefresh, refreshSaved} = usePlanRefresh(planning.subscription_candidates, load, setError,
    t("planning.sub.refreshError"));
  const [reviewingKey, setReviewingKey] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<{key: string; message: string} | null>(null);
  const [drafts, setDrafts] = useState(new Map<string, ReviewDraft>());
  const [reviewedOpen, setReviewedOpen] = useState(false);
  const defaultReviewDate = addDays(planning.period.as_of, 90);
  const focusAfterRefreshRef = useRef<{candidateKey: string; candidateIndex: number; initiator: HTMLElement} | null>(null);
  const reduceMotion = useReducedMotion();
  const candidateTransition = reduceMotion ? {duration: 0} : {duration: 0.18, ease: "easeOut" as const};
  const {visible: pendingCandidates, more, showMore} = usePlanningPage(
    planning.subscription_candidates.filter((candidate) => candidate.review_status === "pending"),
    3, (candidate) => `planning-candidate-${encodeURIComponent(candidate.key)}`,
  );
  const selected = pendingCandidates.find((candidate) => candidate.key === reviewingKey);
  const reviewedCandidates = planning.subscription_candidates.filter((candidate) => candidate.review_status !== "pending");
  const initialReview = (candidate: SubscriptionCandidate): ReviewDraft => ({
    date: defaultReviewDate, monthlyConfirmed: candidate.monthly_periodicity_confirmed,
    annualCost: candidate.review_reason === "review_due" ? String(candidate.confirmed_annual_cost ?? "") : "",
  });
  const reviewDraftFor = (candidate: SubscriptionCandidate) => drafts.get(candidate.key) ?? initialReview(candidate);
  const changed = (candidate: SubscriptionCandidate) => draftChanged(drafts.get(candidate.key), initialReview(candidate));
  const clearDraft = (key: string) => setDrafts((current) => {
    const next = new Map(current);
    next.delete(key);
    return next;
  });
  const restoreFocusAfterCandidateExit = () => {
    const request = focusAfterRefreshRef.current;
    if (!request || pendingCandidates.some((candidate) => candidate.key === request.candidateKey)) return;
    focusAfterRefreshRef.current = null;
    if (!isActive || (document.activeElement !== request.initiator && document.activeElement !== document.body)) return;
    const nextCandidate = pendingCandidates[Math.min(request.candidateIndex, pendingCandidates.length - 1)];
    const nextCard = nextCandidate && document.getElementById(`planning-candidate-${encodeURIComponent(nextCandidate.key)}`);
    const nextAction = nextCard?.querySelector<HTMLButtonElement>('[data-candidate-action="review"]');
    const heading = document.getElementById("planning-candidates-heading");
    const empty = document.querySelector<HTMLElement>(".planning-candidate-empty");
    const target = desktop && nextAction ? nextAction : [nextAction, nextCard, empty, heading].find(inViewport) ?? nextAction ?? heading;
    target?.focus({preventScroll: true});
    if (target && (desktop || !inViewport(target))) target.scrollIntoView?.({block: "nearest"});
  };
  const reviewCandidate = (candidate: SubscriptionCandidate, action: ReviewAction) => {
    const fail = (message: string) => {
      setReviewError({key: candidate.key, message});
      setError(message);
    };
    setReviewError(null);
    if (action === "category") {
      if (storeCategoryRuleDraftHandoff(candidate.category_rule_input)) {
        setReviewingKey(null);
        navigateToSettings(new URLSearchParams({settings_section: "classification", focus: "new-rule"}));
      } else {
        fail(t("planning.sub.handoffError"));
      }
      return;
    }
    void execute({key: candidate.key, action}, async () => {
      const candidateIndex = pendingCandidates.findIndex((item) => item.key === candidate.key);
      const initiator = document.getElementById(`planning-candidate-${encodeURIComponent(candidate.key)}`)
        ?.querySelector<HTMLElement>('[data-candidate-action="review"]');
      setError("");
      try {
        if (action === "recurring") {
          await planningApi.createRecurringRule(candidate.recurring_rule_input);
          setStatus(t("planning.sub.recurringCreated", {name: candidate.description}));
        } else {
          const draft = reviewDraftFor(candidate);
          await planningApi.reviewSubscription({
            account_id: candidate.account.id,
            normalized_description: candidate.normalized_description,
            evidence_signature: candidate.evidence_signature,
            expected_revision: candidate.review_revision,
            action,
            next_review_date: action === "accept" ? draft.date : null,
            monthly_periodicity_confirmed: action === "accept" && draft.monthlyConfirmed,
            confirmed_annual_cost: action === "accept" && draft.annualCost.trim() ? draft.annualCost.trim() : null,
          });
          clearDraft(candidate.key);
          setStatus(t(action === "accept" ? "planning.sub.accepted" : "planning.sub.dismissed", {name: candidate.description}));
        }
        setReviewingKey((current) => current === candidate.key ? null : current);
        if (initiator) focusAfterRefreshRef.current = {candidateKey: candidate.key, candidateIndex, initiator};
        await refreshSaved();
      } catch (exception) {
        if (focusAfterRefreshRef.current?.candidateKey === candidate.key) focusAfterRefreshRef.current = null;
        if (action !== "recurring" && exception instanceof ApiError && exception.status === 409) {
          await load().catch(() => undefined);
        }
        const fallback = t(action === "recurring" ? "planning.sub.recurringError" : "planning.sub.saveError");
        fail(errorMessage(exception, fallback));
      }
    });
  };
  return (
    <Panel data-unsaved-draft={planning.subscription_candidates.some((c) => c.review_status === "pending" && changed(c)) ? "planning" : undefined}
      className={`planning-candidates-panel${planning.subscription_candidates.length ? "" : " is-empty"}`}>
      <div className="section-header">
        <div className="section-heading">
          <h2 id="planning-candidates-heading" tabIndex={-1} aria-describedby={sectionPeriod}>{t("planning.sub.title")}</h2>
          {pendingCandidates.length ? <p>
            {t("planning.sub.intro", {month: formatMonth(planning.period.as_of)})} <span>{t("planning.sub.acceptHint")}</span>
          </p> : null}
        </div>
        {showSubscriptionLink &&
          <TextLink href="#planning-subscriptions">{t("planning.cal.viewSubscriptions")}</TextLink>}
        {needsRefresh && <Button variant="secondary" aria-busy={Boolean(pendingAction)}
          onClick={() => void execute({key: "", action: "refresh"}, refreshSaved)}>{t("planning.sub.refresh")}</Button>}
      </div>
      <div className="planning-candidate-list">
        <AnimatePresence initial={false} onExitComplete={restoreFocusAfterCandidateExit}>
          {pendingCandidates.map((candidate) => {
            const fieldKey = encodeURIComponent(candidate.key);
            return (
            <motion.article
              id={`planning-candidate-${fieldKey}`}
              className="planning-candidate"
              key={candidate.key}
              data-candidate-key={candidate.key}
              aria-labelledby={`planning-candidate-name-${fieldKey}`}
              tabIndex={-1}
              layout
              aria-busy={pendingAction?.key === candidate.key || undefined}
              initial={{opacity: 0, height: 0}}
              animate={{opacity: 1, height: "auto"}}
              exit={reduceMotion ? {opacity: 0} : {opacity: 0, height: 0}}
              transition={candidateTransition}
              style={{overflow: "hidden"}}
            >
              <div className="planning-candidate-copy">
                <strong id={`planning-candidate-name-${fieldKey}`}>{candidate.description}</strong>
                <span>{candidate.account.name} · {candidate.category.display_name}</span>
                {candidate.exceptional_charge && <small className="planning-candidate-warning">{t("planning.sub.exceptionalShort")}</small>}
                {candidate.review_reason === "material_change" && <small className="planning-candidate-warning">{t("planning.sub.materialChange")}</small>}
                {candidate.review_reason === "review_due" && <small>{t("planning.sub.reviewDue")}</small>}
              </div>
              <div className="planning-candidate-cost">
                <b><InlineAmount value={candidate.median_amount} />{t("planning.sub.perMonth")}</b>
                <small>{t("planning.sub.medianOf")}<AnimatedNumber value={candidate.months_seen} />{t("planning.sub.months")}</small>
              </div>
              <Button variant="secondary" aria-haspopup="dialog" data-candidate-action="review" disabled={needsRefresh}
                aria-label={t("planning.sub.reviewAria", {name: candidate.description})} onClick={(event) => {
                  event.currentTarget.focus({preventScroll: true});
                  setReviewError(null);
                  setReviewingKey(candidate.key);
                }}>{t("planning.sub.review")}</Button>
            </motion.article>
            );
          })}
          {!pendingCandidates.length ? <motion.div key="empty" tabIndex={-1} className="planning-candidate-empty" initial={{opacity: 0}} animate={{opacity: 1}} exit={{opacity: 0}} transition={candidateTransition}>{t("planning.sub.empty")}</motion.div> : null}
        </AnimatePresence>
      </div>
      {isActive && !needsRefresh && selected && <SubscriptionReviewSheet key={selected.key} candidate={selected} today={planning.period.as_of}
        draft={reviewDraftFor(selected)} pendingAction={pendingAction}
        reset={changed(selected) ? () => clearDraft(selected.key) : undefined}
        error={reviewError?.key === selected.key ? reviewError.message : ""}
        onClose={() => setReviewingKey(null)} onDecision={(action) => reviewCandidate(selected, action)}
        edit={(patch) => setDrafts((current) => new Map(current).set(selected.key, {
          ...(current.get(selected.key) ?? reviewDraftFor(selected)), ...patch,
        }))}
      />}
      {more > 0 && <TextButton onClick={showMore}>{t("planning.reserve.seeMore", {count: more})}</TextButton>}
      {reviewedCandidates.length > 0 && <Button variant="secondary" aria-haspopup="dialog" onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        setReviewedOpen(true);
      }}>{t("planning.sub.savedDecisions")} (<AnimatedNumber value={reviewedCandidates.length} />)</Button>}
      {isActive && reviewedOpen && reviewedCandidates.length > 0 && <ActionSheet className="planning-candidate-reviewed"
        title={t("planning.sub.savedDecisions")} closeLabel={t("planning.sub.closeSavedDecisions")} onClose={() => setReviewedOpen(false)}>
        <ul>{reviewedCandidates.map((candidate) => (
          <li key={candidate.key}>
            <div><strong>{candidate.description}</strong><small>{candidate.account.name} · {candidate.review_status === "accepted" ? (candidate.next_review_date ? t("planning.sub.trackingUntil", {date: formatDate(candidate.next_review_date)}) : t("planning.sub.manualReview")) : t("planning.sub.dismissedReason")}{candidate.monthly_periodicity_confirmed ? t("planning.sub.monthlyConfirmed") : ""}{candidate.confirmed_annual_cost !== null ? <>{t("planning.sub.confirmedAnnualLabel")}<MoneyAmount value={candidate.confirmed_annual_cost} tone="inherit" /></> : null}</small></div>
            <span className={`planning-candidate-status is-${candidate.review_status}`}>{t(candidate.review_status === "accepted" ? "planning.sub.acceptedStatus" : "planning.sub.dismissedStatus")}</span>
            <ButtonLink variant="secondary" href={candidate.movements_url}>{t("planning.sub.movements")}</ButtonLink>
          </li>
        ))}</ul>
      </ActionSheet>}
    </Panel>
  );
}
