import type {MouseEventHandler} from "react";
import {CalendarRange, ChartNoAxesCombined, ChevronRight, CreditCard, Repeat2, Target, WalletCards} from "lucide-react";
import {useI18n} from "../../shared/i18n/catalog";
import type {PlanningPayload} from "../../shared/model/planning";

export function planSection(hash: string, searchParams?: URLSearchParams) {
  if (hash === "#planning-margin-title") return "margin";
  if (hash === "#planning-tracking-title") return "tracking";
  if (hash === "#planning-budgets" || /^#planning-budget-\d+$/.test(hash) || searchParams?.has("budget_category")) return "budget";
  if (hash === "#planning-savings" || hash === "#planning-savings-goal" || hash === "#planning-objective-create") return "savings";
  if (hash === "#planning-forecast" || (!hash && searchParams?.has("liquidity_account"))) return "forecast";
  if (hash === "#planning-occurrences") return "occurrences";
  if (hash === "#rules-expired" || hash.startsWith("#planning-recurring-")) return "recurring";
  if (hash === "#planning-candidates-heading") return "subscriptions";
  return "calendar";
}

export function PlanningSections({planning, onOpen, current}: {current?: ReturnType<typeof planSection>; planning: PlanningPayload; onOpen: MouseEventHandler<HTMLAnchorElement>}) {
  const {t} = useI18n();
  const activeGoals = planning.savings_objectives.items.filter(goal => !goal.archived).length;
  const pending = planning.subscription_candidates.filter(candidate => candidate.review_status === "pending").length;
  const links = [
    ["#planning-budgets", WalletCards, t("planning.sections.budgets"), planning.budget_progress.length],
    ["#planning-savings", Target, t("planning.sections.savings"), activeGoals],
    ["#planning-forecast", ChartNoAxesCombined, t("planning.sections.forecast")],
    ["#planning-recurring-rules", Repeat2, t("planning.cal.recurring"), planning.rules.length],
    ["#planning-candidates-heading", CreditCard, t(pending ? "planning.sub.title" : "planning.cal.subscriptions"), pending],
  ] as const;
  return <nav className="planning-sections" aria-label={t("planning.title")}>
    {current && <a href="#planning-all" onClick={onOpen} aria-current={current === "calendar" ? "page" : undefined}>
      <CalendarRange aria-hidden="true" /><span>{t("planning.cal.title")}</span>
    </a>}
    {links.map(([href, Icon, label, count]) => <a key={href} href={href} onClick={onOpen}
      aria-current={current && current === planSection(href) ? "page" : undefined}>
      <Icon aria-hidden="true" /><span>{label}</span>
      {count ? <small>{count}</small> : null}<ChevronRight aria-hidden="true" />
    </a>)}
  </nav>;
}
