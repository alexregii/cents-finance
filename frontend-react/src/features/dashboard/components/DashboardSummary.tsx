import {ArrowDownLeft, ArrowUpRight, CheckCircle2, ChevronRight, CreditCard, FileText, PiggyBank} from "lucide-react";
import {formatDate, formatMonth} from "../../../format";
import type {bankNotices} from "../dashboardModel";
import type {Metrics, Review} from "../../../shared/model/metrics";
import {TextButton, TextLink} from "../../../ui/controls/Button";
import {AnimatedNumber} from "../../../ui/finance/AnimatedNumber";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";

export function MonthlyResults({metrics, onOpenStatistics}: {metrics: Metrics; onOpenStatistics: () => void}) {
  const {t} = useI18n();
  return <div className="dashboard-results dashboard-surface">
    <h2>{t("dashboard.resultForMonth", {month: formatMonth(metrics.start).split(" ")[0]})}</h2>
    <dl className="dashboard-metrics">
      <div>
        <dt><ArrowDownLeft aria-hidden="true" />{t("dashboard.income")}</dt>
        <dd><MoneyAmount value={metrics.income} tone="inherit" label={t("dashboard.income")} /></dd>
      </div>
      <div>
        <dt><ArrowUpRight aria-hidden="true" />{t("dashboard.expenses")}</dt>
        <dd><MoneyAmount value={metrics.expense ? -metrics.expense : 0} tone="inherit" label={t("dashboard.expenses")} /></dd>
      </div>
    </dl>
    <TextButton className="dashboard-net" onClick={onOpenStatistics} aria-description={t("dashboard.viewMonthStats")}>
      <span>{t("dashboard.incomeMinusExpenses")}</span>
      <span><MoneyAmount value={metrics.net_savings} tone="inherit" label={t("dashboard.monthResult")} /><ChevronRight aria-hidden="true" /></span>
    </TextButton>
  </div>;
}

export function ReviewBrief({review, hasAlerts, onOpenReview}: {review: Review; hasAlerts: boolean; onOpenReview: () => void}) {
  const {t} = useI18n();
  const count = review.total_pending_count;
  const clear = count === 0 && !review.has_pending_review && !review.bank_pending_count && !review.csv_pending_count;
  return <TextButton className={`dashboard-review dashboard-surface${count > 0 ? " dashboard-review--pending" : ""}`} onClick={onOpenReview}>
    <span className="dashboard-sources" aria-hidden="true">
      {review.csv_pending_count > 0 && <FileText />}
      {review.bank_pending_count > 0 && <CreditCard />}
      {!review.csv_pending_count && !review.bank_pending_count && (clear && !hasAlerts ? <CheckCircle2 className="positive" /> : <CreditCard />)}
    </span>
    <span>{count > 0 ? <><AnimatedNumber value={count} /> {t("dashboard.toReview")}</>
      : !clear ? t("dashboard.queue.openReview") : t(hasAlerts ? "dashboard.noPending" : "dashboard.allReviewed")}</span>
    {count > 0 && <span className="dashboard-review-cta" aria-hidden="true">{t("dashboard.reviewAction")}</span>}
    <ChevronRight aria-hidden="true" />
  </TextButton>;
}

export function PlanLink({start, count, onOpenPlanning}: {start: string; count?: number; onOpenPlanning: () => void}) {
  const {t} = useI18n();
  return <TextButton className="dashboard-plan dashboard-surface" data-history-focus="dashboard-plan" onClick={event => {
    event.currentTarget.focus({preventScroll: true});
    onOpenPlanning();
  }}>
    <PiggyBank aria-hidden="true" />
    <span>{t("dashboard.planOfMonth", {month: formatMonth(start).split(" ")[0]})}
      <small>{count == null ? t("dashboard.savingsObjectives") : <><AnimatedNumber value={count} /> {t(count === 1 ? "dashboard.savingsObjectiveOne" : "dashboard.savingsObjectiveMany")}</>}</small>
    </span>
    <ChevronRight aria-hidden="true" />
  </TextButton>;
}

export function AccountCoverage({desktop, review, active, bankError, notices}: {
  desktop: boolean;
  review: Review; active: number; bankError: boolean; notices: ReturnType<typeof bankNotices>;
}) {
  const {t} = useI18n();
  const stale = review.bank_connections_stale ?? 0;
  const linked = review.bank_accounts_linked ?? 0;
  return <div className="dashboard-coverage">
    {desktop && <h2>{t("dashboard.bankCoverage")}</h2>}
    <strong><AnimatedNumber value={active} /> {t(active === 1 ? "dashboard.activeAccountOne" : "dashboard.activeAccountMany")}</strong>
    <span><AnimatedNumber value={linked} /> {t(linked === 1 ? "dashboard.linkedAccountOne" : "dashboard.linkedAccountMany")}</span>
    {notices.map(item => <TextLink key={item.href} data-history-focus={desktop ? `dashboard-coverage-${item.href}` : undefined} href={item.href}>{item.name} · {t(item.reason)}</TextLink>)}
    {!notices.length && (bankError || stale > 0) && <TextLink data-history-focus={desktop ? "dashboard-bank" : undefined} href="/?tab=accounts#bank-connections">
      {bankError ? t("dashboard.checkBankIssue") : t(stale === 1 ? "dashboard.staleConnectionsOne" : "dashboard.staleConnectionsMany", {count: stale})}
    </TextLink>}
    {review.last_bank_sync_at ? <span>{t("dashboard.lastSync", {date: formatDate(review.last_bank_sync_at.slice(0, 10))})}</span>
      : !stale && <span>{t("dashboard.noRecentBankSync")}</span>}
    {review.last_bank_imported_date && <span>{t("dashboard.lastImportedDate", {date: formatDate(review.last_bank_imported_date)})}</span>}
  </div>;
}
