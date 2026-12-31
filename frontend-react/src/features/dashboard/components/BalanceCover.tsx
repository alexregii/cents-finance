import {useMemo, useState, type PointerEvent} from "react";
import {ChevronRight, EyeOff} from "lucide-react";
import {euro} from "../../../format";
import type {DashboardOverview} from "../../../shared/model/dashboard";
import {TextButton} from "../../../ui/controls/Button";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";

type DailyBalances = DashboardOverview["daily_balances"];

function balancePlot(days: DailyBalances, intlLocale: string) {
  const shortDate = new Intl.DateTimeFormat(intlLocale, {day: "numeric", month: "short"});
  const values = days.map((day) => day.balance);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const points = days.map(({date, balance}, index) => ({
    balance,
    label: shortDate.format(new Date(`${date}T00:00:00`)),
    x: index / (days.length - 1) * 100,
    y: high === low ? 48 : 87 - 76 * (balance - low) / (high - low),
  }));
  const trace = points.map(({x, y}, index) => `${index ? "L" : "M"}${x.toFixed(2)} ${y.toFixed(2)}`).join(" ");
  return {points, trace, width: Math.max(euro(low).length, euro(high).length)};
}

export function BalanceCover({total, days, error, retry, privateAmounts, hasAccounts, onOpenAccounts}: {
  total?: number;
  days?: DailyBalances;
  error?: "load" | "stale";
  retry: () => void;
  privateAmounts: boolean;
  hasAccounts: boolean;
  onOpenAccounts: () => void;
}) {
  const {t, intlLocale} = useI18n();
  const plot = useMemo(() => days && days.length > 1 ? balancePlot(days, intlLocale) : null, [days, intlLocale]);
  const [selection, setSelection] = useState<{plot: typeof plot; index: number}>();
  const last = plot ? plot.points.length - 1 : 0;
  const index = selection?.plot === plot ? selection.index : last;
  const point = plot?.points[index];
  const future = days && days.length > 0 && days[days.length - 1].balance !== total;
  const reading = point && selection?.plot === plot && (index !== last || future) ? point : undefined;
  const label = reading ? t("dashboard.balanceOfDate", {date: reading.label}) : t("dashboard.totalBalance");
  const value = reading?.balance ?? total;
  const width = privateAmounts || total == null ? 0 : Math.max(euro(total).length, plot?.width ?? 0);

  // Keep the thumb aligned with the trace across the entire plot, including
  // its edges. WebKit otherwise blurs the range on a track click.
  const scrub = (event: PointerEvent<HTMLInputElement>) => {
    const {left, width} = event.currentTarget.getBoundingClientRect();
    const next = Math.max(0, Math.min(last, Math.round((event.clientX - left) / width * last)));
    if (next !== index) setSelection({plot, index: next});
  };

  return <section className="dashboard-cover" aria-labelledby="dashboard-balance-title">
    <div className="dashboard-cover-heading">
      <h2 id="dashboard-balance-title">{label}</h2>
      <TextButton onClick={onOpenAccounts}>{t("nav.accounts")} <ChevronRight aria-hidden="true" /></TextButton>
    </div>
    <strong className="dashboard-balance" style={width ? {fontSize: `min(var(--dashboard-balance-size), ${160 / width}cqi)`} : undefined}>
      {value == null ? t("dashboard.noData") : <MoneyAmount value={value} tone="inherit" label={label} />}
    </strong>
    {privateAmounts ? <div className="dashboard-cover-note"><EyeOff aria-hidden="true" /> {t("dashboard.balanceHidden")}</div>
      : !hasAccounts ? <div className="dashboard-cover-note">{t("dashboard.activateAccountHint")}</div>
      : error === "stale" ? <div className="dashboard-cover-note" role="status">
        {t("dashboard.overviewChanged")} <TextButton onClick={retry}>{t("dashboard.refreshOverview")}</TextButton>
      </div>
      : error ? <div className="dashboard-cover-note" role="status">
        {t("dashboard.evolutionError")} <TextButton onClick={retry}>{t("common.retry")}</TextButton>
      </div>
      : <div className="dashboard-plot">
        {plot && point ? <>
          <div className="dashboard-curve">
            <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
              <path d="M0 94H100M0 49H100M0 5H100" fill="none" stroke="currentColor" opacity=".14" strokeDasharray="2 5" vectorEffect="non-scaling-stroke" />
              <path d={`${plot.trace}V100H0Z`} fill="currentColor" opacity=".085" />
              <path d={plot.trace} fill="none" stroke="currentColor" strokeWidth="2.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
            </svg>
            <span className="dashboard-cursor" style={{left: `${point.x}%`, top: `${point.y}%`}} />
            <input type="range" min={0} max={last} value={index} aria-label={t("dashboard.dailyClosingLabel")}
              aria-valuetext={`${point.label}, ${euro(point.balance)}`}
              onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.focus({preventScroll: true});
                event.currentTarget.setPointerCapture(event.pointerId);
                scrub(event);
              }}
              onPointerMove={(event) => {if (event.currentTarget.hasPointerCapture(event.pointerId)) scrub(event);}}
              onChange={(event) => setSelection({plot, index: event.currentTarget.valueAsNumber})}
              onFocus={() => setSelection({plot, index})}
              onBlur={() => setSelection(undefined)} />
          </div>
          <div className="dashboard-axis" aria-hidden="true">
            <span>{plot.points[0].label}</span>
            {plot.points.length > 5 && <span>{plot.points[Math.floor(last / 2)].label}</span>}
            <span>{plot.points[last].label}</span>
          </div>
        </> : <div className="dashboard-plot-note" role="status">
          {days ? t("dashboard.compareTomorrow") : t("dashboard.loadingEvolution")}
        </div>}
        <p className="dashboard-plot-hint" aria-hidden="true">
          {t("dashboard.dailyClosingLabel")} · {t("dashboard.exploreBalances")}
        </p>
      </div>}
    {future && <div className="dashboard-cover-note">
      {days.length === 1 && <>{t("dashboard.closingToday")} <MoneyAmount value={days[0].balance} animated={false} tone="inherit" /> · </>}
      {t("dashboard.futureMovementsNote")}
    </div>}
  </section>;
}
