import {ChevronRight} from "lucide-react";
import {useI18n} from "../../../shared/i18n/catalog";
import {useAmountsPrivate} from "../charts/chartPresentation";
import {formatPercent} from "../statisticsFormatting";
import type {StatisticsInsights} from "../types";
import {Button} from "../../../ui/controls/Button";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";

export function StatisticsInsightsPanel({insights, selectedMonth, onPrepareBudget}: {
  insights: StatisticsInsights;
  selectedMonth: string;
  onPrepareBudget: (categoryId: number, month: string) => void;
}) {
  const {t} = useI18n();
  const privateAmounts = useAmountsPrivate();
  const {spikes} = insights;
  if (spikes.available_sample_months < spikes.minimum_sample_size || !spikes.items.length) return null;
  return (
    <section className="stats-detail-section" aria-labelledby="statistics-spikes-title">
      <div className="stats-detail-heading"><h3 id="statistics-spikes-title">{t("stats.spikesTitle")}</h3></div>
      <ul className="stats-spike-list">
        {spikes.items.map((item) => (
          <li key={`${item.family_id ?? "uncategorized"}-${item.family_name}`}>
            <div className="stats-spike-list__main">
              <div className="stats-spike-list__heading">
                <i className="stats-spike-list__marker" aria-hidden="true" />
                <strong>{item.family_name}</strong>
                {privateAmounts ? null : <span className="stats-spike-list__delta">+{formatPercent(item.increase_percentage)}</span>}
              </div>
              <p><strong><MoneyAmount animated={false} tone="inherit" value={item.current_net_expense} label={item.family_name} /></strong> <span aria-hidden="true">·</span> {t("stats.medianLabel")} <MoneyAmount animated={false} tone="inherit" value={item.median_net_expense} label={t("stats.comparableMedian")} /></p>
            </div>
            <div className="stats-spike-list__actions">
              <a href={item.movements_url} aria-label={t("stats.viewTxOf", {name: item.family_name})}>{t("stats.movements")} <ChevronRight aria-hidden="true" /></a>
              {item.family_id !== null ? <Button
                variant="secondary"
                aria-label={t("stats.prepareBudgetOf", {name: item.family_name})}
                onClick={() => onPrepareBudget(item.family_id!, selectedMonth)}
              >{t("stats.budgetAction")}</Button> : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
