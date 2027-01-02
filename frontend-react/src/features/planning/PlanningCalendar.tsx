import {ensureCurrentHistoryEntryId, historyEntryId} from "../../shared/lib/navigation";
import {useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode} from "react";
import {ArrowLeft, Check, ChevronLeft, ChevronRight, CircleAlert, X} from "lucide-react";
import {currency, formatMonth} from "../../format";
import {CalendarDetail} from "./CalendarDetail";
import {CalendarAgenda, CalendarTotal, formatCalendarPayment, PaymentIcon} from "./CalendarPayments";
import type {CalendarSubscription, PlanningCalendarItem, PlanningCalendarPayload, PlanningPayload} from "../../shared/model/planning";
import {joinClasses} from "../../ui/controls/joinClasses";
import {IconButton, TextButton, TextLink} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
import {PlanningMarginPanel, useMarginDecisions} from "./PlanningMarginPanel";
import {usePrivateAmounts} from "./PlanningAmounts";
import type {CalendarActions} from "./PlanningResults";
import type {ComposerRequest} from "./PlanningForms";
import {CalendarPaymentSheet} from "./CalendarPaymentSheet";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {annualCostLabel, calendarActivity, type CalendarFilter} from "./calendarActivity";
import {focusPlanningControl} from "./focusPlanningResult";
import {planningDate} from "./planningDates";

const weekdayKeys = [
  "planning.cal.weekday0", "planning.cal.weekday1", "planning.cal.weekday2",
  "planning.cal.weekday3", "planning.cal.weekday4", "planning.cal.weekday5", "planning.cal.weekday6",
] as const;

function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
  const offset: Record<string, number> = {
    ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -(index % 7), End: 6 - index % 7,
  };
  const distance = offset[event.key];
  if (typeof distance !== "number") return;
  event.preventDefault();
  const days = event.currentTarget.closest(".planning-calendar-month")?.querySelectorAll<HTMLButtonElement>(".planning-calendar-day");
  if (days) focusPlanningControl(days[Math.min(days.length - 1, Math.max(0, index + distance))]);
}

type Props = {
  calendar: PlanningCalendarPayload;
  filter?: CalendarFilter;
  desktop?: boolean;
  isActive?: boolean;
  subscriptions?: CalendarSubscription[];
  onMonth?: (month: string) => void;
  planning?: PlanningPayload;
  children?: ReactNode;
  monthControl?: ReactNode;
  monthNotice?: ReactNode;
  periodNote?: ReactNode;
  actions?: CalendarActions;
  onEdit?: (request: ComposerRequest) => void;
  onMovement?: (date: string) => void;
};

function shiftMonth(month: string, offset: number, onMonth?: Props["onMonth"]) {
  if (!onMonth || (offset < 0 ? month === "0001-01" : month === "9999-12")) return;
  const next = new Date(month + "-01");
  next.setUTCMonth(next.getUTCMonth() + offset);
  onMonth(next.toISOString().slice(0, 7));
}

export function PlanningMonthNavigation({month, monthControl, onMonth}: Pick<Props, "monthControl" | "onMonth"> & {month: string}) {
  const {t} = useI18n();
  return (
    <div className="planning-calendar-navigation">
      <IconButton variant="subtle" aria-label={t("planning.cal.previous")} aria-disabled={!onMonth || month === "0001-01"}
        onClick={() => shiftMonth(month, -1, onMonth)}><ChevronLeft aria-hidden="true" /></IconButton>
      {monthControl ?? <strong aria-live="polite">{formatMonth(month + "-01")}</strong>}
      <IconButton variant="subtle" aria-label={t("planning.cal.next")} aria-disabled={!onMonth || month === "9999-12"}
        onClick={() => shiftMonth(month, 1, onMonth)}><ChevronRight aria-hidden="true" /></IconButton>
    </div>
  );
}

export function PlanningCalendar({
  calendar, desktop = false, isActive = true, subscriptions = [], onMonth, planning, children, monthControl, monthNotice, periodNote, actions, onEdit, onMovement, filter = "all",
}: Props) {
  const {t} = useI18n();
  const [sheet, setSheet] = useState<"month" | "margin" | (Pick<PlanningCalendarItem, "date" | "id" | "state"> & {entry?: string})>();
  const [byAmount, setByAmount] = useState(false);
  const touch = useRef<{clientX: number; clientY: number} | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const {currency: code, month} = calendar;
  const {days, changed, paid, due, annual, pending, payments} = useMemo(
    () => calendarActivity(calendar, subscriptions, filter, planning?.rules), [calendar, subscriptions, filter, planning?.rules],
  );
  const today = calendar.period.as_of;
  const initial = {month, filter, focused: today.startsWith(month) ? today : "", selected: ""};
  const [cursor, setCursor] = useState(initial);
  if (cursor.month !== month || cursor.filter !== filter) {
    setCursor(initial);
    setSheet(undefined);
  }

  function dismiss(restoreFocus: boolean) {
    if (restoreFocus) focusPlanningControl(grid.current?.querySelector<HTMLButtonElement>(".planning-calendar-day.selected"));
    setCursor(current => ({...current, focused: restoreFocus ? current.selected : current.focused, selected: ""}));
  }

  function openFromAgenda(date: string) {
    const day = grid.current?.querySelector<HTMLButtonElement>('[data-date="' + date + '"]');
    day?.scrollIntoView?.({block: "center", behavior: "instant"});
    day?.focus({preventScroll: true});
    setCursor({...cursor, focused: date, selected: date});
  }

  const focused = days.find(day => day.date === cursor.focused) ?? days.find(day => day.in_month) ?? days[0];
  const detail = days.find(day => day.date === cursor.selected);
  const detailId = "planning-calendar-detail-" + cursor.selected;
  const monthLabel = formatMonth(month + "-01");
  const money = (amount: number) => currency(amount, code);
  const compact = (amount: number) => currency(amount, code, {notation: "compact", maximumFractionDigits: 2});
  const totals = (income: number, expense: number) => [
    income > 0 && t("planning.cal.incomeTotal", {amount: money(income)}),
    expense && t("planning.cal.expenseTotal", {amount: money(Math.abs(expense))}),
  ].filter(Boolean).join(t("planning.cal.and"));
  const tracked = filter === "subscriptions";
  const paidOnly = !pending.length && payments.length > 0;
  const charges = paidOnly ? payments : pending;
  const agenda = byAmount ? [...charges].sort((a, b) => b.amount - a.amount) : charges;
  const openMonth = () => {dismiss(false); setSheet("month");};
  // The retained Plan screen can reopen a payment only on its own history entry.
  const selectedItem = isActive && typeof sheet === "object" && (!sheet.entry || sheet.entry === historyEntryId()) ? days.find(day => day.date === sheet.date)
    ?.[sheet.state === "confirmed" ? "confirmed" : "forecast"].find(item => item.id === sheet.id) : undefined;
  const close = () => setSheet(undefined);
  const paymentOrigin = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (sheet || !paymentOrigin.current) return;
    const origin = paymentOrigin.current;
    paymentOrigin.current = null;
    if (isActive && desktop && document.activeElement === document.body) {
      focusPlanningControl(origin.isConnected ? origin : grid.current?.querySelector(".planning-calendar-day.selected"));
    }
  }, [desktop, isActive, sheet]);
  const openPayment = (item: PlanningCalendarItem) => {
    if (!planning) return openFromAgenda(item.date);
    if (desktop && document.activeElement instanceof HTMLElement) paymentOrigin.current = document.activeElement;
    if (cursor.selected && (!desktop || cursor.selected !== item.date)) dismiss(true);
    setSheet({id: item.id, date: item.date, state: item.state, entry: desktop ? ensureCurrentHistoryEntryId() : undefined});
  };
  const items = (list: PlanningCalendarItem[], label: string, showDate = false) => list.length ? (
    <ul className="planning-calendar-items" aria-label={label}>{list.map(item => {
      const confirmed = item.state === "confirmed";
      const previous = changed.get(item.id);
      const {direction, value} = formatCalendarPayment(item, code);
      const state = confirmed ? "planning.cal.confirmed" : item.date < today ? "planning.cal.verify" : "planning.cal.forecast";
      return <li className={"planning-calendar-item " + item.state + " " + item.kind} key={item.id} data-initial-focus-row>
        <PaymentIcon item={item} />
        <div>
          {planning ? <button className="planning-calendar-item-description" type="button" aria-haspopup="dialog"
            aria-label={direction ? [item.description, direction, item.account].join(" · ") : undefined}
            onClick={event => {
              if (desktop) event.currentTarget.focus({preventScroll: true});
              openPayment(item);
            }}>{item.description}</button> :
            <span className="planning-calendar-item-description">{item.description}</span>}
          <small className={direction ? "planning-calendar-transfer" : undefined}>
            {showDate && <time dateTime={item.date}>{planningDate.short(item.date)} · </time>}
            {direction && <b>{direction}</b>}
            <span><span className="planning-calendar-item-state">{t(state)}</span> · {item.account}</span>
          </small>
        </div>
        <strong className="money">{value}</strong>
        {previous !== undefined && <small className="planning-calendar-change">{t("planning.cal.different", {amount: money(previous)})}</small>}
      </li>;
    })}</ul>
  ) : null;

  const title = t(tracked ? "planning.cal.subscriptions" : filter === "recurring" ? "planning.cal.recurring" : "planning.cal.title");
  const amount = paidOnly ? paid : due;
  const label = t(paidOnly ? "planning.cal.paid" : "planning.cal.pending");
  const summary = <div className="planning-calendar-summary">
    <button type="button" aria-haspopup="dialog" aria-label={label + " · " + money(amount)}
      onClick={event => {event.currentTarget.focus({preventScroll: true}); openMonth();}}>
      <strong className="money">{money(amount)}</strong><ChevronRight aria-hidden="true" />
    </button>
  </div>;
  const privateAmounts = usePrivateAmounts();
  const margin = planning ? money(planning.margin.available) : "";
  const decisions = useMarginDecisions(planning);
  const warnings = [
    ...(planning && planning.margin.available < 0 ? [t("planning.margin.negative")] : []),
    ...decisions.map(decision => decision.title),
  ];
  return <section className="planning-calendar" id={"planning-" + filter} tabIndex={-1} aria-labelledby="planning-calendar-title">
    <div className={filter === "all" ? "sr-only" : "planning-calendar-heading"}>
      {filter !== "all" && <TextLink href="#planning-calendar-title" aria-label={t("planning.cal.title")}>
        <ArrowLeft aria-hidden="true" />
      </TextLink>}
      <h2 id="planning-calendar-title" tabIndex={-1}>{title}</h2>
    </div>
    {sheet === "margin" && planning && <ActionSheet className="planning-margin-sheet" title={t("planning.margin.title")} onClose={close}>
      <div onClick={event => {if ((event.target as Element).closest("a")) close();}}>
        <PlanningMarginPanel planning={planning} inSheet periodNote={<>{monthLabel} · {periodNote}</>} />
        <div className="inline-actions">
          <TextButton onClick={openMonth}>{t("planning.cal.review")}</TextButton>
          {!(planning.margin.available < 0 && planning.margin.pending_recurring > 0 && planning.rules.length) &&
            <TextLink href="#planning-recurring-rules">{t("planning.cal.manage")}</TextLink>}
        </div>
      </div>
    </ActionSheet>}
    {selectedItem && planning && <CalendarPaymentSheet item={selectedItem} planning={planning}
      code={code} actions={actions} onEdit={onEdit} keepOnNavigate={desktop} onClose={close} />}
    {sheet === "month" && <ActionSheet title={t("planning.cal.monthSummary", {month: monthLabel})} onClose={close}>
      <dl className="planning-calendar-totals">
        <div><dt>{t("planning.cal.paid")}</dt><CalendarTotal value={money(paid)} /></div>
        <div><dt>{t("planning.cal.pending")}</dt><CalendarTotal value={money(due)} /></div>
        {tracked && <div><dt>{t(annualCostLabel(subscriptions))}</dt><CalendarTotal value={money(annual)} /></div>}
      </dl>
      {items(agenda, t(paidOnly ? "planning.cal.paid" : "planning.cal.pending"), true)}
      {tracked && <p className="planning-period-note">{t("planning.cal.patterns")}</p>}
      {calendar.warning && <p className="planning-period-note">{t("planning.cal.warning")}</p>}
    </ActionSheet>}
    <div className="planning-calendar-layout">
      <div className="planning-calendar-card">
        <PlanningMonthNavigation month={month} monthControl={monthControl} onMonth={onMonth} />
        {monthNotice}
        {planning && <button className="planning-calendar-margin" type="button" aria-haspopup="dialog"
          onClick={event => {dismiss(false); event.currentTarget.focus({preventScroll: true}); setSheet("margin");}}>
          <span>{t("planning.cal.margin")}</span>{" "}
          <strong className={planning.margin.available < 0 ? "money negative" : "money"}
            data-long-amount={(!privateAmounts && margin.length > 12) || undefined}>{margin}</strong>{" "}
          <ChevronRight aria-hidden="true" />
          {warnings.length > 0 && <span className="planning-calendar-warning">
            <CircleAlert aria-hidden="true" />
            {privateAmounts ? t("planning.margin.attention") : <span>
              {warnings[0]}
              {warnings.length > 1 && <> · <span className="planning-warning-rest">{warnings.slice(1).join(" · ")}</span>
                <span className="planning-warning-more">{t("planning.cal.moreAlerts")}</span>
              </>}
            </span>}
          </span>}
        </button>}
        <div ref={grid} className="planning-calendar-month" role="group" aria-label={t("planning.cal.monthAria", {month: monthLabel})}
          onTouchStart={event => {touch.current = event.touches.length === 1 ? event.touches[0] : null;}}
          onTouchCancel={() => {touch.current = null;}}
          onTouchEnd={event => {
            const start = touch.current;
            touch.current = null;
            if (!start || event.touches.length) return;
            const end = event.changedTouches[0];
            const distance = end.clientX - start.clientX;
            if (Math.abs(distance) >= 60 && Math.abs(distance) > 2 * Math.abs(end.clientY - start.clientY)) shiftMonth(month, distance < 0 ? 1 : -1, onMonth);
          }}>
          <div className="planning-calendar-weekdays">
            {days.slice(0, 7).map(({date}) => <span key={date}>{t(weekdayKeys[new Date(date).getUTCDay()])}</span>)}
          </div>
          <div className="planning-calendar-grid">
            {days.map((day, index) => {
              const {date} = day;
              const selected = day === detail;
              const confirmed = day.confirmed.length;
              const forecast = day.forecast.length;
              const count = confirmed + forecast;
              const activity = [
                confirmed && t(confirmed === 1 ? "planning.cal.confirmedOne" : "planning.cal.confirmedMany", {count: confirmed}),
                forecast && t(forecast === 1 ? "planning.cal.forecastOne" : "planning.cal.forecastMany", {count: forecast}),
              ].filter(Boolean).join(", ") || t("planning.cal.noMovements");
              const income = Math.max(0, day.income);
              const expense = Math.abs(day.expense);
              const warning = day.confirmed.some(item => changed.has(item.id)) ? t("planning.cal.changed")
                : forecast && date < today ? t("planning.cal.verify") : "";
              const amounts = [totals(income, expense), warning, ...day.services.map(item => item.description)].filter(Boolean).join(". ");
              const service = day.in_month && day.services[0];
              const classes = joinClasses("planning-calendar-day", !day.in_month && "outside-month", Boolean(income || expense) && "has-amounts",
                date === today && "today", selected && "selected", Boolean(service) && "has-service");
              return <button className={classes} type="button" key={date} data-date={date} aria-current={date === today ? "date" : undefined}
                tabIndex={day === focused ? 0 : -1} aria-expanded={selected} aria-controls={selected ? detailId : undefined}
                aria-label={t("planning.cal.dayAria", {action: t(selected ? "planning.cal.close" : "planning.cal.open"), date: planningDate.calendar(date), activity, amounts: amounts ? ". " + amounts + "." : ""})}
                onFocus={() => setCursor(current => ({...current, focused: date}))}
                onKeyDown={event => moveFocus(event, index)}
                onClick={() => setCursor({...cursor, focused: date, selected: selected ? "" : date})}>
                <span className="planning-calendar-mark" aria-hidden="true">
                  {service && <span className="planning-calendar-services"><PaymentIcon item={service} /></span>}
                  <span className="planning-calendar-day-number">{Number(date.slice(-2))}</span>
                  {day.in_month && count > 0 && (warning || count > 1 || confirmed > 0 || !service) && <span className="planning-calendar-day-signals">
                    {warning ? <CircleAlert /> : count > 1 ? <i>+{count - 1}</i>
                      : confirmed ? <i className="confirmed"><Check /></i> : !service && <i className="forecast" />}
                  </span>}
                </span>
                {day.in_month && (income || expense) ? <span className="planning-calendar-day-amounts" aria-hidden="true">
                  {income ? <span className="money income">+{compact(income)}</span> : null}
                  {expense ? <span className="money expense">{tracked ? money(expense) : "−" + compact(expense)}</span> : null}
                </span> : null}
              </button>;
            })}
          </div>
        </div>
      </div>
      <div className="planning-calendar-side">
        {detail && <CalendarDetail date={detail.date} anchored={focused === detail} onDismiss={dismiss}>
          <header>
            <h3 id={"planning-calendar-detail-title-" + detail.date}>
              {filter === "all" ? t("planning.cal.detailTitle", {date: planningDate.long(detail.date)}) : planningDate.long(detail.date)}
            </h3>
            {tracked && detail.expense > 0 && <strong className="money">{money(detail.expense)}</strong>}
            <IconButton variant="subtle" aria-label={t("planning.cal.closeDetail")} onClick={() => dismiss(true)}><X aria-hidden="true" /></IconButton>
          </header>
          {!detail.confirmed.length && !detail.forecast.length && <>
            <p>{t(filter === "all" ? "planning.cal.emptyDay" : "planning.cal.emptyFiltered")}</p>
          </>}
          {!tracked && detail.confirmed.length + detail.forecast.length > 1 && (detail.income > 0 || detail.expense !== 0) &&
            <p>{t("planning.cal.inTotal", {totals: totals(detail.income, detail.expense)})}</p>}
          {items(detail.confirmed, t("planning.cal.confirmedList"))}
          {items(detail.forecast, t("planning.cal.forecastList"))}
          {filter === "all" && <p className="planning-calendar-balance">{t("planning.cal.closingBalance")} <strong className="money">{money(detail.ending_balance)}</strong></p>}
          {detail.in_month && actions && <div className="inline-actions">
            {onEdit && <TextButton onClick={() => {dismiss(true); onEdit({kind: "recurring", date: detail.date});}}>{t("planning.forms.newRecurring")}</TextButton>}
            {onMovement && <TextButton onClick={() => {dismiss(true); onMovement(detail.date);}}>{t("nav.addMovement")}</TextButton>}
          </div>}
        </CalendarDetail>}
        <CalendarAgenda items={agenda} today={today} code={code} onSelect={openPayment} summary={summary}
          byAmount={byAmount} onSort={() => setByAmount(!byAmount)} onOpen={openMonth} />
        {tracked && !subscriptions.length ? <p className="planning-period-note">
          {t("planning.cal.none")} <TextLink href="#planning-candidates-heading">{t("planning.sub.title")}</TextLink>
        </p> : !agenda.length && <p className="planning-period-note">{t("planning.cal.noPending")}</p>}
        {children}
      </div>
    </div>
  </section>;
}
