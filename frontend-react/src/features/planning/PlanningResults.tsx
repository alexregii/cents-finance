import {annualDueDate} from "./planningDates";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {InlineAmount, usePrivateAmounts} from "./PlanningAmounts";
import {useLayoutEffect, useState} from "react";
import {motion, useReducedMotion} from "motion/react";
import {AlertTriangle, ArrowUpRight, CircleAlert, Loader2, Pause, Pencil, Play, Trash2} from "lucide-react";
import {formatDate, formatMonth} from "../../format";
import {Panel, SectionHeader} from "../../shared/components/ui";
import type {ReactNode} from "react";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {currentDialogReturnTarget} from "../../shared/lib/dialogFocus";
import type {PlanningPayload} from "../../shared/model/planning";
import type {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import type {ComposerRequest} from "./PlanningForms";
import {planningApi as api} from "./api";
import {PlanningProjectionPanel} from "./PlanningForecastPanels";
import {Button, IconButton, TextButton, TextLink} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {motionEase} from "../../shared/lib/motion";
import {BudgetCopyPanel} from "./BudgetCopyPanel";
import {inViewport, type ComposerKind, type SavedResult} from "./focusPlanningResult";


const marginItems = [
  ["confirmed_expense", "planning.margin.confirmedExpense"],
  ["pending_recurring", "planning.margin.pendingRecurring"],
  ["savings_goal", "planning.goal.title"],
  ["available", "planning.margin.available"],
] as const;

export function PlanningResults({planning, monthControl, periodNote, children}: {
  planning: PlanningPayload;
  monthControl?: ReactNode;
  periodNote?: ReactNode;
  children?: ReactNode;
}) {
  const {t} = useI18n();
  const {margin} = planning;
  const privateAmounts = usePrivateAmounts();
  const longAmount = !privateAmounts && Math.abs(margin.available) >= 100_000;
  // A deficit or a refund cannot be represented as shares of expected income.
  const showBar = !privateAmounts && margin.expected_income > 0 && marginItems.every(([key]) => margin[key] >= 0);
  const overdue = planning.occurrences.filter((item) => item.due_date < planning.period.as_of);
  const exceeded = planning.budget_progress.filter((item) => item.actual_percent > 100);
  const overPace = planning.budget_progress.filter((item) => item.actual_percent <= 100 && item.projected_percent > 100);
  const shortfall = margin.pending_recurring > 0 && planning.rules.length
    ? {detail: "", href: "#planning-recurring-rules", action: t("planning.margin.reviewRecurring")}
    : margin.savings_goal > 0
      ? {detail: "", href: "#planning-savings-goal", action: t("planning.margin.reviewSavingsGoal")}
      : {detail: t("planning.margin.expenseExceedsIncome"), href: "", action: ""};
  const decisions = [
    ...(overdue.length ? [{tone: "warning", title: t(overdue.length === 1 ? "planning.margin.overdueOne" : "planning.margin.overdueMany", {count: overdue.length}), href: "#planning-occurrences", action: t("planning.margin.reviewOccurrences")}] : []),
    ...(exceeded.length ? [{tone: "warning", title: t(exceeded.length === 1 ? "planning.margin.exceededOne" : "planning.margin.exceededMany", {count: exceeded.length}), href: "#planning-budgets", action: t("planning.margin.reviewBudgets")}] : []),
    ...(overPace.length ? [{tone: "warning", title: t(overPace.length === 1 ? "planning.margin.overPaceOne" : "planning.margin.overPaceMany", {count: overPace.length}), href: "#planning-budgets", action: t("planning.margin.reviewBudgets")}] : []),
  ];

  return (
    <>
      <div className="planning-overview">
        <section aria-label={t("planning.margin.title")} className="planning-margin-panel">
          <div className={`planning-margin-card${margin.available < 0 ? " has-alert" : ""}`}>
            <div className="planning-margin-lead">
              <h2 id="planning-margin-title" tabIndex={-1}>{t("planning.margin.title")}</h2>
              <strong className={`money${margin.available < 0 ? " negative" : ""}`}
                data-long-amount={longAmount || undefined}>
                <MoneyAmount value={margin.available} tone="inherit" animated={false} separateDecimals />
              </strong>
              {monthControl}
            </div>
            {showBar && <div className="planning-margin-bar" aria-hidden="true">
              {marginItems.map(([key]) => margin[key] > 0 &&
                <span key={key} data-item={key} style={{flexGrow: margin[key] * 100}} />)}
            </div>}
            <dl className="planning-margin-breakdown">
              <div>
                <dt>{t("planning.margin.expectedIncome")}<span className="sr-only">{t("planning.margin.includingPending")}</span></dt>
                <dd className="money"><MoneyAmount value={margin.expected_income} tone="inherit" animated={false} /></dd>
              </div>
              {marginItems.map(([key, labelKey]) => <div data-item={key} key={key}>
                <dt>{t(labelKey)}</dt>
                <dd className="money">
                  <MoneyAmount value={key === "available" || !margin[key] ? margin[key] : -margin[key]} tone="inherit" animated={false} />
                </dd>
              </div>)}
            </dl>
            {margin.available < 0 && (shortfall.href ? (
              <a className="planning-margin-alert" href={shortfall.href} aria-label={shortfall.action}>
                <span className="planning-margin-alert__label">
                  <CircleAlert aria-hidden="true" />{t("planning.margin.negative")}
                </span>
                <span className="planning-margin-alert__action" aria-hidden="true">
                  {shortfall.action}<ArrowUpRight />
                </span>
              </a>
            ) : (
              <div className="planning-margin-alert planning-margin-alert--static">
                <CircleAlert aria-hidden="true" /><span>{shortfall.detail}</span>
              </div>
            ))}
          </div>
          {periodNote && <div className="planning-margin-details">{periodNote}</div>}
          {decisions.length ? <section className="planning-decisions-section" aria-label={t("planning.margin.attention")}>
            <ol className="planning-decision-list">{decisions.map((decision, index) => {
              const copyId = `planning-decision-${index}`;
              return <li key={decision.title}>
                <a className="planning-decision-row" href={decision.href} aria-label={decision.action} aria-describedby={copyId}>
                  <AlertTriangle className="planning-decision-icon" aria-hidden="true" />
                  <span id={copyId} className="planning-decision-title">{decision.title}</span>
                  <ArrowUpRight className="planning-decision-arrow" aria-hidden="true" />
                </a>
              </li>;
            })}</ol>
          </section> : null}
        </section>
        {children && <div className="planning-goals">{children}</div>}
      </div>

      <PlanningProjectionPanel planning={planning} />
    </>
  );
}

type Removal = {
  kind: "budget" | "occurrence";
  id: number;
  name: string;
  finish?: () => void;
  loaded?: boolean;
};
type RuleMove = {kind: "rule"; id: number; active: boolean; initiator: HTMLButtonElement};

export function PlanningTracking({
  planning, selectedMonth, load, loading, setError, setStatus, onEdit, savedResult, onEntryComplete,
  actions, onBudgetCopySaved, children, isActive, showRecurringLink,
}: {
  planning: PlanningPayload;
  selectedMonth: string;
  showRecurringLink?: boolean;
  load: () => Promise<void>;
  loading: boolean;
  setError: (error: string) => void;
  setStatus: (status: string) => void;
  onEdit: (request: ComposerRequest) => void;
  savedResult: SavedResult | null;
  onEntryComplete: (kind: ComposerKind, id: number) => void;
  actions: ReturnType<typeof useNamedAction<string>>;
  onBudgetCopySaved: (budgetId: number, message: string) => Promise<void>;
  children: ReactNode;
  isActive: boolean;
}) {
  const {t} = useI18n();
  const [pendingAction, execute] = actions;
  const privateAmounts = usePrivateAmounts();
  const copying = pendingAction === "budget-copy";
  const busy = Boolean(pendingAction);
  const [budgetCopyOpen, setBudgetCopyOpen] = useState(false);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [movingRule, setMovingRule] = useState<RuleMove | null>(null);
  const reduceMotion = useReducedMotion();
  const transition = reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase};
  const budgetById = new Map(planning.budgets.map((budget) => [budget.id, budget]));
  const deletingBudget = removal?.kind === "budget";
  const remaining = deletingBudget ? planning.budget_progress.length : planning.occurrences.length;

  useLayoutEffect(() => {
    if (!movingRule || (isActive && pendingAction)) return;
    if (reduceMotion || !isActive || !planning.rules.some((rule) => rule.id === movingRule.id && rule.active === movingRule.active)) {
      setMovingRule(null);
    }
    if (!isActive || (document.activeElement !== movingRule.initiator && document.activeElement !== document.body)) return;
    const action = document.querySelector<HTMLElement>(`#planning-recurring-${movingRule.id} [data-rule-lifecycle-toggle]`);
    const heading = document.getElementById("planning-tracking-title");
    ([action, heading].find(inViewport) ?? action ?? heading)?.focus({preventScroll: true});
  }, [movingRule, pendingAction, isActive, planning.rules, reduceMotion]);

  useLayoutEffect(() => {
    if (!removal) return;
    if (!isActive) {
      // A hidden list cannot be relied on to finish its exit animation.
      removal.finish?.();
      setRemoval(null);
    } else if (removal.loaded && !loading && (reduceMotion || remaining)) {
      removal.finish?.();
    }
  }, [removal, isActive, loading, remaining, reduceMotion]);

  const confirmRemoval = (trigger: HTMLButtonElement, target: Removal) => {
    trigger.focus({preventScroll: true});
    setRemoval(target);
  };
  const returnFocusTarget = () => {
    const focused = currentDialogReturnTarget();
    if (focused || remaining) return focused;
    return document.querySelector<HTMLElement>(deletingBudget
      ? "#planning-occurrences .review-card button"
      : "#planning-recurring-rules .list-card .inline-actions button");
  };

  const runAction = (target: Removal | RuleMove) => execute(`${target.kind}:${target.id}`, async () => {
    const animation = target.kind !== "rule" && remaining === 1 && new Promise<void>((finish) => setRemoval({...target, finish}));
    setError("");
    try {
      if (target.kind === "rule") {
        setMovingRule(target);
        await api.setRecurringRuleActive(target.id, target.active);
        setStatus(t(target.active ? "planning.action.ruleReactivated" : "planning.action.rulePaused"));
      } else if (target.kind === "budget") {
        await api.deleteBudget(target.id);
        setStatus(t("planning.action.budgetDeleted"));
      } else {
        await api.occurrenceAction(target.id, "skip");
        setStatus(t("planning.action.occurrenceSkipped"));
      }
      await load();
      if (animation) {
        setRemoval((current) => current && {...current, loaded: true});
        await animation;
      }
    } catch (reason) {
      if (target.kind === "rule") setMovingRule(null);
      setError(errorMessage(reason, t("planning.action.failed")));
    }
  });

  const entry = (entering: boolean, onAnimationComplete?: () => void) => ({
    initial: entering && !reduceMotion ? {opacity: 0, height: 0} : false as const,
    animate: {opacity: 1, height: "auto"},
    transition, onAnimationComplete,
    style: entering && !reduceMotion ? {overflow: "hidden"} : undefined,
  });
  const resultEntry = (kind: ComposerKind, id: number, moved = false) => {
    const saved = savedResult?.kind === kind && savedResult.id === id;
    return entry(saved || moved, () => {
      if (saved) onEntryComplete(kind, id);
      if (moved) setMovingRule((current) => current?.id === id ? null : current);
    });
  };
  const emptyList = (kind: Removal["kind"], message: string) => {
    const finish = removal?.kind === kind ? removal.finish : undefined;
    // A one-line placeholder otherwise reaches its full height in the first few frames on mobile.
    return <motion.div id={`planning-${kind}s-empty`} className="planning-empty" {...entry(Boolean(finish), finish)}
      transition={reduceMotion ? transition : {duration: 0.2, ease: "easeOut"}}>
      <span>{message}</span>
    </motion.div>;
  };

  const ruleGroups = (["active", "paused", "expired"] as const).map((lifecycle) => ({
    lifecycle,
    label: t(lifecycle === "active" ? "planning.rules.active" : lifecycle === "paused" ? "planning.rules.paused" : "planning.rules.expired"),
    singular: t(lifecycle === "active" ? "planning.rules.activeOne" : lifecycle === "paused" ? "planning.rules.pausedOne" : "planning.rules.expiredOne"),
    rules: planning.rules.filter((rule) => rule.lifecycle === lifecycle),
  })).filter((group) => group.rules.length);
  const closeBudgetCopy = () => setBudgetCopyOpen(false);

  return (
    <section className="planning-tracking" aria-labelledby="planning-tracking-title">
      <div className="section-heading planning-tracking-heading">
        <h2 id="planning-tracking-title" tabIndex={-1}>{t("planning.tracking.title")}</h2>
      </div>
      {children}
      <Panel id="planning-budgets" tabIndex={-1} className={!planning.budget_progress.length ? "planning-empty-panel" : undefined}>
        <SectionHeader
          title={t("planning.budgets.title", {month: formatMonth(planning.period.start)})}
          action={<Button
            id="planning-budget-copy-trigger"
            variant="secondary"
            aria-haspopup="dialog"
            disabled={busy}
            onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setBudgetCopyOpen(true);}}
          >{t("planning.budgets.copyFromOther")}</Button>}
        />
        {budgetCopyOpen && isActive && <ActionSheet className="planning-copy-sheet" title={t("planning.budgets.copyTitle")}
          closeLabel={t("planning.budgets.closeCopy")} onClose={() => {if (!copying) closeBudgetCopy();}}>
          <BudgetCopyPanel
            targetMonth={selectedMonth}
            disabled={busy && !copying}
            onClose={closeBudgetCopy}
            copying={copying}
            copy={(work) => execute("budget-copy", work)}
            onApplied={onBudgetCopySaved}
          />
        </ActionSheet>}
        {planning.budget_progress.length ? planning.budget_progress.map((item) => {
          const budget = budgetById.get(item.id);
          const name = item.category.display_name;
          const exceeded = item.actual_percent > 100;
          const editLabel = t("planning.budgets.editAria", {name});
          const deleteLabel = t("planning.budgets.deleteAria", {name});
          return <motion.article className="budget-row" id={`planning-budget-${item.id}`} tabIndex={-1}
            key={item.id} layout {...resultEntry("budget", item.id)}>
            <div><strong>{name}</strong><span><InlineAmount value={item.spent} />{t("planning.budgets.spentOf")}<InlineAmount value={item.limit} /></span></div>
            {!privateAmounts && <div className="progress" role="progressbar" aria-label={t("planning.budgets.usedAria", {name})} aria-valuemin={0}
              aria-valuemax={Math.max(100, item.actual_percent)} aria-valuenow={item.actual_percent} aria-valuetext={t("planning.budgets.usedText", {pct: item.actual_percent})}>
              <i className={exceeded ? "over" : ""} style={{width: `${Math.min(item.percent, 100)}%`}} />
            </div>}
            <div className="row-footer">
              <small>
                {exceeded ? <>{t("planning.budgets.exceededBy")}<InlineAmount value={Math.abs(item.remaining)} /></> : <><InlineAmount value={item.remaining} />{t("planning.budgets.available")}</>}
                {!privateAmounts && <>{t("planning.budgets.estimatedClose")}<AnimatedNumber value={item.projected_percent} suffix="%" /></>}
              </small>
              <div className="inline-actions">
                {budget && <IconButton variant="subtle" disabled={busy} aria-label={editLabel} title={editLabel}
                  onClick={() => onEdit({kind: "budget", month: budget.month, edit: budget})}><Pencil aria-hidden="true" /></IconButton>}
                <IconButton variant="subtle" disabled={busy} aria-label={deleteLabel} title={deleteLabel}
                  onClick={(event) => confirmRemoval(event.currentTarget, {kind: "budget", id: item.id, name})}><Trash2 aria-hidden="true" /></IconButton>
              </div>
            </div>
          </motion.article>;
        }) : emptyList("budget", t("planning.budgets.empty"))}
      </Panel>

      <Panel id="planning-occurrences" tabIndex={-1} className={!planning.occurrences.length ? "planning-empty-panel" : undefined}>
        <SectionHeader title={t("planning.occurrences.title")} detail={planning.occurrences.length ? t("planning.occurrences.detail") : undefined} />
        {planning.occurrences.length ? <div className="stack-list">{planning.occurrences.map(({id, rule, due_date, amount}) => {
          const expense = rule.kind === "expense";
          const overdue = due_date < planning.period.as_of;
          return <motion.article className="list-card review-card" layout transition={transition} key={id}>
            <div className="review-head">
              <strong>{rule.name}</strong>
              <b className={`money ${expense ? "negative" : "positive"}`}>
                <MoneyAmount value={expense ? -amount : amount} tone="inherit" animated={false} />
              </b>
            </div>
            <span>{formatDate(due_date)} · {rule.account.name}</span>
            <small>{rule.category.display_name}</small>
            <div className="inline-actions">
              <span className={`status-chip ${overdue ? "warning" : ""}`}>{t(overdue ? "planning.occurrences.overdue" : "planning.occurrences.pending")}</span>
              <Button variant="secondary" disabled={busy}
                onClick={(event) => confirmRemoval(event.currentTarget, {kind: "occurrence", id, name: rule.name})}>{t("planning.occurrences.skip")}</Button>
            </div>
          </motion.article>;
        })}</div> : emptyList("occurrence", t("planning.occurrences.empty"))}
      </Panel>

      <Panel id="planning-recurring-rules" tabIndex={-1} className={!ruleGroups.length ? "planning-empty-panel" : undefined}>
        <SectionHeader title={t("planning.rules.title")} action={showRecurringLink &&
          <TextLink href="#planning-recurring">{t("planning.cal.viewRecurring")}</TextLink>} />
        {ruleGroups.length ? (
          <div className="planning-rule-groups">
            {ruleGroups.map((group) => (
              <section key={group.lifecycle} aria-labelledby={`rules-${group.lifecycle}`}>
                <h3 id={`rules-${group.lifecycle}`} tabIndex={group.lifecycle === "expired" ? -1 : undefined}>{group.label} <span>{group.rules.length}</span></h3>
                <div className="stack-list compact-stack">
                  {group.rules.map((rule) => {
                    const updating = pendingAction === `rule:${rule.id}`;
                    const moved = movingRule?.id === rule.id && movingRule.active === rule.active;
                    return <motion.article className="list-card" id={`planning-recurring-${rule.id}`} tabIndex={-1}
                      key={rule.id} aria-busy={updating || undefined} {...resultEntry("recurring", rule.id, moved)}>
                      <div className="review-head">
                        <strong>{rule.name}</strong>
                        <span className={`status-chip ${rule.lifecycle}`}>{group.singular}</span>
                      </div>
                      <span>{rule.frequency === "yearly" ? t("planning.forms.yearly") : t("planning.forms.monthly")} · {rule.frequency === "yearly" ? annualDueDate(rule) : t("planning.rules.day", {day: rule.day_of_month})} · {rule.account.name}</span>
                      <small>{rule.category.display_name} · <span className="money">
                        <MoneyAmount value={rule.kind === "expense" ? -rule.amount : rule.amount} tone="inherit" animated={false} />
                      </span>{rule.end_date ? t("planning.rules.until", {date: formatDate(rule.end_date)}) : ""}</small>
                      <div className="inline-actions top-gap-small">
                        <Button variant="secondary" disabled={busy} onClick={() => onEdit({kind: "recurring", edit: rule})}>{t("common.edit")}</Button>
                        {rule.lifecycle !== "expired" ? <Button
                          variant="secondary"
                          aria-disabled={busy || undefined}
                          aria-busy={updating || undefined}
                          data-rule-lifecycle-toggle
                          onClick={(event) => {
                            if (pendingAction) return;
                            event.currentTarget.focus({preventScroll: true});
                            void runAction({kind: "rule", id: rule.id, active: !rule.active, initiator: event.currentTarget});
                          }}
                        >{updating ? <><Loader2 aria-hidden="true" className="spin" /> {t("planning.rules.updating")}</> : <>{rule.active ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}{t(rule.active ? "planning.rules.pause" : "planning.rules.reactivate")}</>}</Button> : null}
                      </div>
                    </motion.article>;
                  })}
                </div>
              </section>
            ))}
          </div>
        ) : <div className="planning-empty">
          <TextButton disabled={busy} onClick={() => onEdit({kind: "recurring"})}>{t("planning.rules.addEmpty")}</TextButton>
        </div>}
      </Panel>
      {isActive && removal && <ConfirmDialog
        title={t(deletingBudget ? "planning.confirm.deleteBudgetTitle" : "planning.confirm.skipOccTitle", {name: removal.name})}
        description={t(deletingBudget ? "planning.confirm.deleteBudgetDesc" : "planning.confirm.skipOccDesc")}
        confirmLabel={t(deletingBudget ? "planning.confirm.deleteBudget" : "planning.confirm.skipOcc")}
        onConfirm={() => runAction(removal)}
        onCancel={() => setRemoval(null)}
        returnFocusTarget={returnFocusTarget}
      />}
    </section>
  );
}
