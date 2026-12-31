import {useMemo, useRef, useState, type KeyboardEvent} from "react";
import {ArrowLeft, Check, ChevronLeft, ChevronRight, CircleAlert, X} from "lucide-react";
import {currency, formatMonth} from "../../format";
import {CalendarDetail} from "./CalendarDetail";
import {CalendarAgenda, PaymentIcon} from "./CalendarPayments";
import type {CalendarSubscription, PlanningCalendarItem, PlanningCalendarPayload} from "../../shared/model/planning";
import {joinClasses} from "../../ui/controls/joinClasses";
import {IconButton, TextButton, TextLink} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {calendarActivity, type CalendarFilter} from "./calendarActivity";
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
  if (days) days[Math.min(days.length - 1, Math.max(0, index + distance))]?.focus();
}

type Props = {
  calendar: PlanningCalendarPayload;
  filter?: CalendarFilter;
  subscriptions?: CalendarSubscription[];
  onMonth?: (month: string) => void;
  onCreate?: (date: string) => void;
};

export function PlanningCalendar({calendar, subscriptions = [], onMonth, onCreate, filter = "all"}: Props) {
  const {t} = useI18n();
  const [breakdown, setBreakdown] = useState(false);
  const touch = useRef<{clientX: number; clientY: number} | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const {currency: code, month} = calendar;
  const {days, changed, paid, due, annual, pending, payments} = useMemo(
    () => calendarActivity(calendar, subscriptions, filter), [calendar, subscriptions, filter],
  );
  const today = calendar.period.as_of;
  const initial = {month, filter, focused: today.startsWith(month) ? today : "", selected: ""};
  const [cursor, setCursor] = useState(initial);
  if (cursor.month !== month || cursor.filter !== filter) {
    setCursor(initial);
    setBreakdown(false);
  }

  function changeMonth(offset: number) {
    if (!onMonth || (offset < 0 ? month === "0001-01" : month === "9999-12")) return;
    const next = new Date(month + "-01");
    next.setUTCMonth(next.getUTCMonth() + offset);
    onMonth(next.toISOString().slice(0, 7));
  }

  function dismiss(restoreFocus: boolean) {
    if (restoreFocus) grid.current?.querySelector<HTMLButtonElement>(".planning-calendar-day.selected")?.focus({preventScroll: true});
    setCursor(current => ({...current, focused: restoreFocus ? current.selected : current.focused, selected: ""}));
  }

  function openFromAgenda(date: string) {
    const day = grid.current?.querySelector<HTMLButtonElement>('[data-date="' + date + '"]');
    day?.scrollIntoView?.({block: "center", behavior: "instant"});
    day?.focus({preventScroll: true});
    setCursor({...cursor, focused: date, selected: date});
  }

  const focused = days.find(day => day.date === cursor.focused) ?? days.find(day => day.in_month) ?? days[0];
  const weeks = Array.from({length: Math.ceil(days.length / 7)}, (_, index) => days.slice(index * 7, index * 7 + 7));
  const monthLabel = formatMonth(month + "-01");
  const money = (amount: number) => currency(amount, code);
  const compact = (amount: number) => currency(amount, code, {notation: "compact", maximumFractionDigits: 2});
  const totals = (income: number, expense: number) => [
    income > 0 && t("planning.cal.incomeTotal", {amount: money(income)}),
    expense && t("planning.cal.expenseTotal", {amount: money(Math.abs(expense))}),
  ].filter(Boolean).join(t("planning.cal.and"));
  const tracked = filter === "subscriptions";
  const paidOnly = !pending.length && payments.length > 0;
  const agenda = paidOnly ? payments : pending;
  const items = (list: PlanningCalendarItem[], label: string, showDate = false) => list.length ? (
    <ul className="planning-calendar-items" aria-label={label}>{list.map(item => {
      const confirmed = item.state === "confirmed";
      const previous = changed.get(item.id);
      const state = confirmed ? "planning.cal.confirmed" : item.date < today ? "planning.cal.verify" : "planning.cal.forecast";
      return <li className={"planning-calendar-item " + item.state + " " + item.kind} key={item.id}>
        <PaymentIcon description={item.description} />
        <div>
          <span className="planning-calendar-item-description">{item.description}</span>
          <small>{showDate && <time dateTime={item.date}>{planningDate.short(item.date)} · </time>}
            <span className="planning-calendar-item-state">{t(state)}</span> · {item.account}</small>
        </div>
        <strong className="money">{money(item.amount)}</strong>
        {previous !== undefined && <small className="planning-calendar-change">{t("planning.cal.different", {amount: money(previous)})}</small>}
      </li>;
    })}</ul>
  ) : null;

  const navigation = (
    <div className="planning-calendar-navigation">
      <IconButton variant="subtle" aria-label={t("planning.cal.previous")} aria-disabled={!onMonth || month === "0001-01"}
        onClick={() => changeMonth(-1)}><ChevronLeft aria-hidden="true" /></IconButton>
      <strong aria-live="polite">{monthLabel}</strong>
      <IconButton variant="subtle" aria-label={t("planning.cal.next")} aria-disabled={!onMonth || month === "9999-12"}
        onClick={() => changeMonth(1)}><ChevronRight aria-hidden="true" /></IconButton>
    </div>
  );

  const title = t(tracked ? "planning.cal.subscriptions" : filter === "recurring" ? "planning.cal.recurring" : "planning.cal.title");
  const amount = paidOnly ? paid : due;
  const label = t(paidOnly ? "planning.cal.paid" : "planning.cal.pending");
  return <section className="planning-calendar" id={"planning-" + filter} tabIndex={-1} aria-labelledby="planning-calendar-title">
    <div className="planning-calendar-heading">
      {filter !== "all" && <TextLink href="#planning-calendar-title" aria-label={t("planning.cal.title")}>
        <ArrowLeft aria-hidden="true" />
      </TextLink>}
      <h2 id="planning-calendar-title" tabIndex={-1}>{title}</h2>
    </div>
    {breakdown && <ActionSheet title={t("planning.cal.monthSummary", {month: monthLabel})} onClose={() => setBreakdown(false)}>
      <dl className="planning-calendar-totals">
        <div><dt>{t("planning.cal.paid")}</dt><dd className="money">{money(paid)}</dd></div>
        <div><dt>{t("planning.cal.pending")}</dt><dd className="money">{money(due)}</dd></div>
        {tracked && <div><dt>{t("planning.sub.annualEstimate")}</dt><dd className="money">{money(annual)}</dd></div>}
      </dl>
      {items(agenda, t(paidOnly ? "planning.cal.paid" : "planning.cal.pending"), true)}
      {tracked && <p className="planning-period-note">{t("planning.cal.patterns")}</p>}
      {calendar.warning && <p className="planning-period-note">{t("planning.cal.warning")}</p>}
    </ActionSheet>}
    <div className={"planning-calendar-layout" + (agenda.length ? " has-agenda" : "")}>
      <div className="planning-calendar-card">
        <div className="planning-calendar-lead">
          <div className="planning-calendar-summary">
            <button type="button" aria-haspopup="dialog" aria-label={label + " · " + money(amount)}
              onClick={event => {dismiss(false); event.currentTarget.focus({preventScroll: true}); setBreakdown(true);}}>
              <span>{label} <ChevronRight aria-hidden="true" /></span>
              <strong className="money">
                {code === "EUR" ? <MoneyAmount value={amount} tone="inherit" animated={false} separateDecimals /> : money(amount)}
              </strong>
            </button>
          </div>
          {navigation}
        </div>
        <div ref={grid} className="planning-calendar-month" role="group" aria-label={t("planning.cal.monthAria", {month: monthLabel})}
          onTouchStart={event => {touch.current = event.touches.length === 1 ? event.touches[0] : null;}}
          onTouchCancel={() => {touch.current = null;}}
          onTouchEnd={event => {
            const start = touch.current;
            touch.current = null;
            if (!start || event.touches.length) return;
            const end = event.changedTouches[0];
            const distance = end.clientX - start.clientX;
            if (Math.abs(distance) >= 60 && Math.abs(distance) > 2 * Math.abs(end.clientY - start.clientY)) changeMonth(distance < 0 ? 1 : -1);
          }}>
          <div className="planning-calendar-weekdays">
            {days.slice(0, 7).map(({date}) => <span key={date}>{t(weekdayKeys[new Date(date).getUTCDay()])}</span>)}
          </div>
          {weeks.map((week, row) => {
            const detail = week.find(day => day.date === cursor.selected);
            const detailId = "planning-calendar-detail-" + cursor.selected;
            return <div className="planning-calendar-week" key={week[0].date}>
              <div className="planning-calendar-grid">{week.map((day, column) => {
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
                  onKeyDown={event => moveFocus(event, row * 7 + column)}
                  onClick={() => setCursor({...cursor, focused: date, selected: selected ? "" : date})}>
                  <span className="planning-calendar-mark" aria-hidden="true">
                    {service && <span className="planning-calendar-services"><PaymentIcon description={service.description} /></span>}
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
              })}</div>
              {detail && <CalendarDetail date={detail.date} floating={filter !== "all"} onDismiss={dismiss}>
                <header>
                  <h3 id={"planning-calendar-detail-title-" + detail.date}>
                    {filter === "all" ? t("planning.cal.detailTitle", {date: planningDate.long(detail.date)}) : planningDate.long(detail.date)}
                  </h3>
                  {tracked && detail.expense > 0 && <strong className="money">{money(detail.expense)}</strong>}
                  <IconButton variant="subtle" aria-label={t("planning.cal.closeDetail")} onClick={() => dismiss(true)}><X aria-hidden="true" /></IconButton>
                </header>
                {!detail.confirmed.length && !detail.forecast.length && <>
                  <p>{t(filter === "all" ? "planning.cal.emptyDay" : "planning.cal.emptyFiltered")}</p>
                  {detail.in_month && onCreate && <TextButton onClick={() => {dismiss(false); onCreate(detail.date);}}>{t("planning.forms.newRecurring")}</TextButton>}
                </>}
                {!tracked && detail.confirmed.length + detail.forecast.length > 1 && (detail.income > 0 || detail.expense !== 0) &&
                  <p>{t("planning.cal.inTotal", {totals: totals(detail.income, detail.expense)})}</p>}
                {items(detail.confirmed, t("planning.cal.confirmedList"))}
                {items(detail.forecast, t("planning.cal.forecastList"))}
                {filter === "all" && <p className="planning-calendar-balance">{t("planning.cal.closingBalance")} <strong className="money">{money(detail.ending_balance)}</strong></p>}
              </CalendarDetail>}
            </div>;
          })}
        </div>
      </div>
      {agenda.length > 0 && <CalendarAgenda items={agenda} today={today} code={code} onSelect={openFromAgenda} />}
    </div>
    {tracked && !subscriptions.length ? <p className="planning-period-note">
      {t("planning.cal.none")} <TextLink href="#planning-candidates-heading">{t("planning.sub.title")}</TextLink>
    </p> : !agenda.length && <p className="planning-period-note">{t("planning.cal.noPending")}</p>}
  </section>;
}
