import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {useEffect, useLayoutEffect, useRef, useState, type MouseEvent} from "react";
import {Pencil} from "lucide-react";
import {euro, formatDate} from "../../format";
import {t, useI18n} from "../../shared/i18n/catalog";
import {transactionIntentHref} from "../../shared/lib/transactionIntent";
import type {Account} from "../../shared/model/accounts";
import type {LiquidityAccountForecast, LiquidityCashflow} from "../../shared/model/planning";
import {ErrorBanner, Panel, SectionHeader} from "../../shared/components/ui";
import {Button, IconButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import type {AppNavigation} from "../../shared/lib/navigation";
import {planningApi} from "./api";
import {addDays, planningDate} from "./planningDates";
import {flowKey, prepareLiquidityScenario, topLiquidityCauses, type LiquidityScenario} from "./liquidityScenario";

type LiquidityFilters = {accountId: string; dateFrom: string; dateTo: string; scenario: LiquidityScenario};

const UNKNOWN_REASON_KEYS = {
  bank_connection_not_authorized: "planning.liq.reason.bank_connection_not_authorized",
  bank_sync_not_healthy: "planning.liq.reason.bank_sync_not_healthy",
  bank_authorization_expired: "planning.liq.reason.bank_authorization_expired",
  bank_sync_stale: "planning.liq.reason.bank_sync_stale",
  unsupported_account_currency: "planning.liq.reason.unsupported_account_currency",
  conflicting_balance_cuts: "planning.liq.reason.conflicting_balance_cuts",
  reconciliation_difference_after_balance_cut: "planning.liq.reason.reconciliation_difference_after_balance_cut",
  no_verified_balance_cut: "planning.liq.reason.no_verified_balance_cut",
  bank_rows_unreviewed_after_balance_cut: "planning.liq.reason.bank_rows_unreviewed_after_balance_cut",
  overdue_recurring_occurrence: "planning.liq.reason.overdue_recurring_occurrence",
  confirmed_recurring_without_active_transaction: "planning.liq.reason.confirmed_recurring_without_active_transaction",
  transfer_pair_incomplete: "planning.liq.reason.transfer_pair_incomplete",
} as const;

function validDate(day: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && addDays(day, 0) === day;
}

function readSelection(params: URLSearchParams, active: Account[], today: string) {
  const account = params.get("liquidity_account");
  const from = params.get("liquidity_from");
  const to = params.get("liquidity_to");
  const draft: LiquidityFilters = {
    accountId: account ?? String(active.find((item) => item.bank_link)?.id ?? active[0]?.id ?? ""),
    dateFrom: from ?? today,
    dateTo: to ?? addDays(today, 29),
    scenario: params.get("liquidity_scenario") === "conservador" ? "conservador" : "base",
  };
  const saved = account !== null && from !== null && to !== null;
  const selected = params.get("liquidity_day") ?? "";
  const day = validDate(selected) && selected >= draft.dateFrom && selected <= draft.dateTo ? selected : "";
  return {source: JSON.stringify([draft, saved, day]), draft, submitted: saved ? draft : null, day};
}

function sameFilters(a: LiquidityFilters, b: LiquidityFilters) {
  return a.accountId === b.accountId && a.dateFrom === b.dateFrom && a.dateTo === b.dateTo && a.scenario === b.scenario;
}

function filterError({dateFrom, dateTo}: LiquidityFilters, account: Account | undefined, today: string, maxDate: string) {
  if (!account) return t("planning.liq.err.account");
  if (!validDate(dateFrom) || !validDate(dateTo)) return t("planning.liq.err.dates");
  if (dateFrom < today) return t("planning.liq.err.past");
  if (dateTo < dateFrom) return t("planning.liq.err.order");
  if (dateTo > maxDate) return t("planning.liq.err.max");
  return "";
}

function liquiditySearch(params: URLSearchParams, filters: LiquidityFilters, day: string) {
  params.delete("__appEntry");
  params.set("liquidity_account", filters.accountId);
  params.set("liquidity_from", filters.dateFrom);
  params.set("liquidity_to", filters.dateTo);
  params.set("liquidity_scenario", filters.scenario);
  if (day >= filters.dateFrom && day <= filters.dateTo) params.set("liquidity_day", day);
  else params.delete("liquidity_day");
  return params;
}

function flowHref(flow: LiquidityCashflow, filters: LiquidityFilters) {
  if (flow.state === "confirmed") {
    const kind = flow.kind === "income" || flow.kind === "expense" ? flow.kind : undefined;
    return transactionIntentHref({account: flow.account_id, date_from: flow.date, date_to: flow.date, kind});
  }
  const route = new URLSearchParams({tab: "planning", plan_month: flow.date.slice(0, 7)});
  return `/?${liquiditySearch(route, filters, flow.date)}#planning-recurring-${flow.source_id}`;
}

function FlowList({flows, filters, day, navigate, onFollow}: {
  flows: LiquidityCashflow[];
  filters: LiquidityFilters;
  day?: string;
  onFollow?: () => void;
  navigate: AppNavigation["navigate"];
}) {
  const {t} = useI18n();
  if (!flows.length) return <p className="planning-liquidity-empty-detail">{t("planning.liq.noFlows")}</p>;
  const openRecurring = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.currentTarget.target) return;
    event.preventDefault();
    const {searchParams, hash} = new URL(event.currentTarget.href);
    onFollow?.();
    navigate("planning", {search: searchParams, hash, history: "push"});
  };
  const List = day ? "ul" : "ol";
  return <List className={day && "planning-liquidity-flows"} aria-label={day && t("planning.liq.flowsOf", {date: planningDate.long(day)})}>
    {flows.map((flow) => {
      const confirmed = flow.state === "confirmed";
      const kind = t(flow.kind === "income" ? "planning.liq.kind.income" : flow.kind === "expense" ? "planning.liq.kind.expense" : "planning.liq.kind.transfer");
      return <li key={flowKey(flow)}>
        <span className={`planning-liquidity-flow-state ${confirmed ? "confirmed" : "forecast"}`}>
          {t(confirmed ? "planning.cal.confirmed" : "planning.cal.forecast")}{!day && ` · ${planningDate.short(flow.date)}`}
        </span>
        <span className="planning-liquidity-flow-copy">
          <strong>{flow.description}</strong><small>{kind}{day && ` · ${planningDate.long(flow.date)}`}</small>
        </span>
        <strong className={`money ${flow.signed_amount < 0 ? "negative" : "positive"}`}>{euro(flow.signed_amount)}</strong>
        <a href={flowHref(flow, filters)} onClick={confirmed ? undefined : openRecurring}>{t(confirmed ? "nav.viewTransactions" : "planning.liq.viewRecurring")}</a>
      </li>;
    })}
  </List>;
}

function accountProvenance({provenance: {kind, cut_date}}: LiquidityAccountForecast) {
  const source = kind === "bank_booked_balance" ? t("planning.liq.prov.bank") : kind === "reconciled_statement" ? t("planning.liq.prov.reconciled") : null;
  return source ? t("planning.liq.prov.cut", {source, date: cut_date ? planningDate.full(cut_date) : t("planning.liq.prov.noDate")}) : t("planning.liq.prov.reconstructed");
}

export function PlanningLiquidityPanel({accounts, desktop, today, routeKey, navigate, isActive = true}: {
  desktop?: boolean; accounts: Account[]; today: string; routeKey: string; navigate: AppNavigation["navigate"]; isActive?: boolean;
}) {
  const {t} = useI18n();
  const [editing, setEditing] = useState(false);
  const maxDate = addDays(today, 89);
  const {searchParams: params, hash} = new URL(routeKey || window.location.href, window.location.origin);
  const activeAccounts = accounts.filter((account) => account.active);
  const restored = readSelection(params, activeAccounts, today);
  const [selection, setSelection] = useState(restored);
  const {submitted, draft, day: selectedDate} = selection;
  const daysKey = restored.source + hash;
  const [daysView, setDaysView] = useState<{key: string; open: boolean}>();
  const daysOpen = daysView?.key === daysKey ? daysView.open : Boolean(restored.day && !hash);
  const closeDays = () => setDaysView({key: daysKey, open: false});
  const dayButton = useRef<HTMLButtonElement>(null);

  // A day change or router acknowledgement keeps both the request and any unsent edits.
  if (selection.source !== restored.source) {
    setSelection(submitted && sameFilters(submitted, restored.draft)
      ? {...selection, source: restored.source, day: restored.day}
      : restored);
  }
  const account = activeAccounts.find((item) => String(item.id) === draft.accountId);
  const draftError = filterError(draft, account, today, maxDate);
  const query = !draftError && submitted && sameFilters(draft, submitted) ? submitted : null;
  const [forecast, setForecast] = useState<{
    query: LiquidityFilters; account: LiquidityAccountForecast; causes: LiquidityCashflow[];
  } | null>(null);
  const {loading, read, cancel, error: requestError, setError} = useLatestRead(t("planning.liq.loadError"));

  useEffect(() => {
    setForecast(null);
    if (!query || !account) {
      setError("");
      return;
    }
    void read((signal) => planningApi.liquidity(account.id, query.dateFrom, query.dateTo, signal), (response) => {
      const match = response.accounts.find((item) => item.account_id === account.id);
      if (!match) throw new Error(t("planning.liq.missingAccount"));
      const prepared = prepareLiquidityScenario(match, query.scenario);
      setForecast({query, account: prepared, causes: topLiquidityCauses(prepared)});
    });
    return cancel;
  }, [query, account, read, cancel, setError]);

  const result = forecast?.query === query && !loading && !requestError ? forecast.account : null;
  const causes = forecast?.causes ?? [];
  const startsBelowZero = result?.starting_balance != null && result.starting_balance < 0;
  const selectedDay = result?.daily_series.find((day) => day.date === selectedDate)
    ?? result?.daily_series.find((day) => day.date === (result.first_deficit_date ?? result.minimum_date))
    ?? result?.daily_series[0];
  useLayoutEffect(() => {
    if (daysOpen) dayButton.current?.scrollIntoView?.({block: "nearest"});
  }, [daysOpen, selectedDay?.date]);

  const edit = (patch: Partial<LiquidityFilters>) => setSelection((current) => ({...current, draft: {...current.draft, ...patch}}));
  const retry = () => setSelection({...selection, submitted: {...draft}});
  const select = (day: string) => {
    setSelection({...selection, submitted: day ? submitted : {...draft}, day});
    navigate("planning", {search: liquiditySearch(params, draft, day), hash: "", history: "replace"});
  };

  const calculate = () => {
    if (loading || draftError) return;
    setEditing(false);
    select("");
  };

  if (!activeAccounts.length) {
    return <Panel className="planning-liquidity-panel"><SectionHeader title={t("planning.liq.title")} /><p>{t("planning.liq.noActiveAccount")}</p></Panel>;
  }
  const editingFilters = editing && isActive && !(daysOpen && result?.status === "known");
  const validation = draftError && <p className="planning-liquidity-validation" role="alert">{draftError}</p>;
  const editLabel = t("planning.liq.editAria");
  const range = validDate(draft.dateFrom) && validDate(draft.dateTo) ? formatDate(draft.dateFrom) + " – " + formatDate(draft.dateTo) : "";
  const openFilters = (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus({preventScroll: true});
    setEditing(true);
  };
  return <Panel className="planning-liquidity-panel" aria-busy={loading}>
    <SectionHeader title={t("planning.liq.title")} detail={desktop && range} action={desktop ?
      <Button variant="secondary" aria-haspopup="dialog" onClick={openFilters}><Pencil aria-hidden="true" />{editLabel}</Button> :
      <IconButton title={editLabel} aria-label={editLabel} aria-haspopup="dialog" onClick={openFilters}><Pencil aria-hidden="true" /></IconButton>
    } />
    <div className="planning-liquidity-summary">
      <div>
        <strong>{account?.name ?? t("planning.liq.err.account")}</strong>
        <span>{!desktop && range && range + " · "}
          {t(draft.scenario === "base" ? "planning.liq.withIncome" : "planning.liq.withoutIncome")}</span>
      </div>
      <Button variant="secondary" aria-disabled={loading || Boolean(draftError)} aria-busy={loading} onClick={calculate}>
        {loading ? t("planning.liq.calculating") : t(submitted ? "planning.liq.refreshForecast" : "planning.liq.calculateForecast")}
      </Button>
    </div>
    {editingFilters ? <ActionSheet className="planning-liquidity-settings" title={t("planning.liq.sheetTitle")} closeLabel={t("planning.liq.closeSheet")}
      onClose={() => setEditing(false)}>
      <form className="planning-liquidity-filters" aria-busy={loading} onSubmit={(event) => {
        event.preventDefault();
        calculate();
      }}>
        <label><span>{t("planning.forms.account")}</span><select className="ui-select" aria-label={t("planning.liq.accountAria")} value={draft.accountId} onChange={(event) => edit({accountId: event.target.value})}>
          <option value="">{t("planning.liq.selectAccount")}</option>
          {activeAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
        </select></label>
        <label><span>{t("planning.liq.from")}</span><input className="ui-input" aria-label={t("planning.liq.from")} type="date" min={today} max={maxDate} value={draft.dateFrom} onChange={(event) => edit({dateFrom: event.target.value})} /></label>
        <label><span>{t("planning.liq.to")}</span><input className="ui-input" aria-label={t("planning.liq.to")} type="date" min={draft.dateFrom > today ? draft.dateFrom : today} max={maxDate} value={draft.dateTo} onChange={(event) => edit({dateTo: event.target.value})} /></label>
        <label><span>{t("planning.liq.scenario")}</span><select className="ui-select" aria-label={t("planning.liq.scenarioAria")} value={draft.scenario} onChange={(event) => edit({scenario: event.target.value === "conservador" ? "conservador" : "base"})}>
          <option value="base">{t("planning.liq.scenarioBase")}</option>
          <option value="conservador">{t("planning.liq.scenarioConservative")}</option>
        </select></label>
        {validation}
        <Button type="submit" variant="primary" aria-disabled={loading || Boolean(draftError)} aria-busy={loading}>
          {loading ? t("planning.liq.calculating") : t("planning.liq.calculate")}
        </Button>
      </form>
    </ActionSheet> : validation}
    {requestError ? <div className="planning-liquidity-error"><ErrorBanner message={t("planning.liq.errorNoSaved", {error: requestError})} /><Button variant="secondary" aria-disabled={loading} onClick={retry}>{t("common.retry")}</Button></div> : null}
    {loading ? <p className="sr-only" role="status">{t("planning.liq.calculatingSr")}</p> : null}
    {result?.status === "unknown" ? <div className="planning-liquidity-unknown" role="status">
      <strong>{t("planning.liq.unknown")}</strong>
      <ul>{(result.unknown_reasons.length ? result.unknown_reasons : ["unknown_data_coverage"]).map((reason) => {
        const key = UNKNOWN_REASON_KEYS[reason as keyof typeof UNKNOWN_REASON_KEYS];
        return <li key={reason}>{t(key ?? "planning.liq.reason.default")}</li>;
      })}</ul>
      <div className="inline-actions"><Button variant="secondary" aria-disabled={loading} onClick={retry}>{t("planning.liq.recheck")}</Button>{account ? <Button variant="default" onClick={() => navigate("accounts", {search: new URLSearchParams([["account", String(account.id)]])})}>{t("planning.liq.reviewAccount")}</Button> : null}</div>
    </div> : null}
    {result?.status === "known" ? <>
      <div className={`planning-liquidity-outcome${result.first_deficit_date ? " has-deficit" : ""}`} aria-live="polite">
        <strong>{result.first_deficit_date ? t("planning.liq.firstDeficit", {date: planningDate.full(result.first_deficit_date)}) : t("planning.liq.noDeficit")}</strong>
        <span>{t("planning.liq.minBalance")} <b className={`money ${(result.minimum_balance ?? 0) < 0 ? "negative" : ""}`}><MoneyAmount value={result.minimum_balance ?? 0} tone="inherit" /></b>{result.minimum_date ? ` · ${planningDate.long(result.minimum_date)}` : ""}</span>
      </div>
      {(causes.length > 0 || startsBelowZero || result.first_deficit_date) && <section className="planning-liquidity-causes" aria-labelledby="planning-liquidity-causes-title">
        <h3 id="planning-liquidity-causes-title">{t(causes.length ? "planning.liq.causesTitle" : "planning.liq.deficitOrigin")}</h3>
        {startsBelowZero ? <p>{t("planning.liq.startsBelowZero")}</p> : null}
        {causes.length ? <FlowList flows={causes} filters={draft} navigate={navigate} /> : startsBelowZero ? null : <p>{t("planning.liq.noCauses")}</p>}
      </section>}
      <Button variant="secondary" className="planning-liquidity-open-days" aria-haspopup="dialog" onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        setDaysView({key: daysKey, open: true});
      }}>{t(result.daily_series.length === 1 ? "planning.liq.openDaysOne" : "planning.liq.openDays", {count: result.daily_series.length})}</Button>
      {isActive && daysOpen && <ActionSheet className="planning-liquidity-days" title={t("planning.liq.daysTitle")} closeLabel={t("planning.liq.closeDays")}
        onClose={closeDays}>
        <div className="planning-liquidity-table-wrap"><table>
          <caption className="sr-only">{t("planning.liq.tableCaption", {name: result.name})}</caption>
          <thead><tr><th scope="col">{t("planning.liq.colDay")}</th><th scope="col">{t("planning.liq.colBalance")}</th><th scope="col">{t("planning.liq.colFlows")}</th></tr></thead>
          <tbody>{result.daily_series.map((day) => {
            const selected = selectedDay?.date === day.date;
            const deficit = result.first_deficit_date === day.date;
            const projected = day.cashflows.filter((flow) => flow.state !== "confirmed").length;
            const flowCount = day.cashflows.length;
            return <tr className={selected ? "selected" : ""} key={day.date}>
              <th scope="row"><button type="button" aria-pressed={selected} ref={selected ? dayButton : undefined} data-initial-focus={selected || undefined}
                onClick={(event) => {event.currentTarget.focus({preventScroll: true}); select(day.date);}}>
                {planningDate.row(day.date)}{deficit ? <span className="planning-liquidity-deficit-tag">{t("planning.liq.deficitTag")}</span> : null}
              </button></th>
              <td className="money">{euro(day.closing_balance ?? 0)}</td>
              <td>{flowCount ? `${flowCount} ${t(flowCount === 1 ? "planning.liq.flowOne" : "planning.liq.flowMany")}${projected ? ` · ${projected} ${t(projected === 1 ? "planning.liq.projectedOne" : "planning.liq.projectedMany")}` : ""}` : t("planning.liq.noFlowsShort")}</td>
            </tr>;
          })}</tbody>
        </table></div>
        {selectedDay ? <section className="planning-liquidity-day-detail" aria-labelledby="planning-liquidity-day-title">
          <h3 id="planning-liquidity-day-title">{t("planning.cal.detailTitle", {date: planningDate.full(selectedDay.date)})}</h3>
          <p>{t("planning.liq.colBalance")} <strong className="money"><MoneyAmount value={selectedDay.closing_balance ?? 0} tone="inherit" /></strong></p>
          <FlowList flows={selectedDay.cashflows} filters={draft} day={selectedDay.date} navigate={navigate} onFollow={closeDays} />
        </section> : null}
      </ActionSheet>}
    </> : null}
    {result?.status === "known" && <div className="planning-liquidity-help">
      <p>{accountProvenance(result)} {t("planning.liq.helpNote")}</p>
    </div>}
  </Panel>;
}
