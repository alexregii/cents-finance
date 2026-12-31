import {useMemo, useRef, useState, type ComponentProps, type KeyboardEvent} from "react";
import {AnimatePresence, motion, useIsPresent, useReducedMotion} from "motion/react";
import {ChevronLeft, ChevronRight, CircleAlert, Cloud, Dumbbell, Music, Tv, Wifi} from "lucide-react";
import {currency, formatMonth} from "../../format";
import {motionEase} from "../../shared/lib/motion";
import type {CalendarSubscription, PlanningCalendarItem, PlanningCalendarPayload} from "../../shared/model/planning";
import {joinClasses} from "../../ui/controls/joinClasses";
import {IconButton, TextButton, TextLink} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import {movementIllustration} from "../../shared/adapters/movementIllustration";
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
  subscriptions?: CalendarSubscription[];
  onMonth?: (month: string) => void;
  onCreate?: (date: string) => void;
};

const serviceIcons = [
  [/\b(music|música|musique|musik|spotify|deezer)\b/i, Music],
  [/\b(cloud|icloud|dropbox|onedrive)\b/i, Cloud],
  [/\b(gym|gimnasio|climbing|fitness|sport)\b/i, Dumbbell],
  [/\b(fibra|fibre|fiber|internet|wifi)\b/i, Wifi],
  [/\b(tv|netflix|streaming|video|vídeo)\b/i, Tv],
] as const;

function DayDetail(props: ComponentProps<typeof motion.article>) {
  const present = useIsPresent();
  return <motion.article {...props} aria-hidden={!present || undefined} inert={!present} />;
}

function ServiceIcon({description}: {description: string}) {
  const Icon = serviceIcons.find(([pattern]) => pattern.test(description))?.[1];
  if (Icon) return <Icon aria-hidden="true" />;
  const motif = movementIllustration(description);
  return motif === "generic"
    ? <span className="planning-calendar-initial" aria-hidden="true">{Array.from(description.trim())[0]}</span>
    : <MovementIllustration kind={motif} />;
}

export function PlanningCalendar({calendar, subscriptions = [], onMonth, onCreate}: Props) {
  const {t} = useI18n();
  const [filter, setFilter] = useState<CalendarFilter>("all");
  const [breakdown, setBreakdown] = useState(false);
  const touch = useRef<{clientX: number; clientY: number} | null>(null);
  const {currency: code, month} = calendar;
  const {days, changed, paid, due, annual, pending} = useMemo(
    () => calendarActivity(calendar, subscriptions, filter), [calendar, subscriptions, filter],
  );
  const today = calendar.period.as_of;
  const initial = {month, focused: today.startsWith(month) ? today : "", selected: "", openedAt: 0};
  const [cursor, setCursor] = useState(initial);
  if (cursor.month !== month) {
    setCursor(initial);
    setBreakdown(false);
  }
  function changeMonth(offset: number) {
    if (!onMonth || (offset < 0 ? month === "0001-01" : month === "9999-12")) return;
    const next = new Date(month + "-01");
    next.setUTCMonth(next.getUTCMonth() + offset);
    onMonth(next.toISOString().slice(0, 7));
  }
  const focused = days.find((day) => day.date === cursor.focused) ?? days.find((day) => day.in_month) ?? days[0];
  const weeks = Array.from({length: Math.ceil(days.length / 7)}, (_, index) => days.slice(index * 7, index * 7 + 7));
  const monthLabel = formatMonth(`${calendar.month}-01`);
  const reduceMotion = useReducedMotion();
  const money = (amount: number) => currency(amount, code);
  const compact = (amount: number) => currency(amount, code, {notation: "compact", maximumFractionDigits: 2});
  const totals = (income: number, expense: number) => [
    income > 0 && t("planning.cal.incomeTotal", {amount: money(income)}),
    expense && t("planning.cal.expenseTotal", {amount: money(Math.abs(expense))}),
  ].filter(Boolean).join(t("planning.cal.and"));
  const items = (list: PlanningCalendarItem[], label: string, showDate = false) => list.length ? (
    <ul className="planning-calendar-items" aria-label={label}>{list.map((item) => {
      const confirmed = item.state === "confirmed";
      const previous = changed.get(item.id);
      const state = confirmed ? "planning.cal.confirmed" : item.date < today ? "planning.cal.verify" : "planning.cal.forecast";
      return <li className={`planning-calendar-item ${confirmed ? "confirmed" : "forecast"} ${item.kind}`} key={`${item.state}-${item.id}`}>
        <span className="planning-calendar-item-state">{t(state)}</span>
        <span className="planning-calendar-item-description">{showDate && <time dateTime={item.date}>{planningDate.short(item.date)} · </time>}{item.description}</span>
        <span className="planning-calendar-item-account">{item.account}</span><strong className="money">{money(item.amount)}</strong>
        {previous !== undefined && <small className="planning-calendar-change">{t("planning.cal.different", {amount: money(previous)})}</small>}
      </li>;
    })}</ul>
  ) : null;

  return <section className="planning-calendar" aria-labelledby="planning-calendar-title">
    <div className="planning-calendar-heading">
      <div><h2 id="planning-calendar-title" tabIndex={-1}>{t("planning.cal.title")}</h2><p>{t("planning.cal.subtitle")}</p></div>
      <div className="planning-calendar-navigation">
        <IconButton variant="subtle" aria-label={t("planning.cal.previous")} aria-disabled={!onMonth || month === "0001-01"}
          onClick={() => changeMonth(-1)}><ChevronLeft aria-hidden="true" /></IconButton>
        <strong aria-live="polite">{monthLabel}</strong>
        <IconButton variant="subtle" aria-label={t("planning.cal.next")} aria-disabled={!onMonth || month === "9999-12"}
          onClick={() => changeMonth(1)}><ChevronRight aria-hidden="true" /></IconButton>
      </div>
    </div>
    <div className="planning-calendar-tools">
      <SegmentedControl className="planning-calendar-filter" aria-label={t("planning.cal.filter")}>
        {(["all", "subscriptions", "recurring"] as const).map(value =>
          <SegmentedItem key={value} selected={filter === value} onClick={() => setFilter(value)}>
            {t(value === "all" ? "common.all" : value === "subscriptions" ? "planning.cal.subscriptions" : "planning.cal.recurring")}
          </SegmentedItem>)}
      </SegmentedControl>
      <p className="planning-calendar-legend">
        <span><i className="planning-calendar-marker confirmed" aria-hidden="true" />{t("planning.cal.confirmed")}</span>
        <span><i className="planning-calendar-marker forecast" aria-hidden="true" />{t("planning.cal.forecast")}</span>
      </p>
    </div>
    <div className="planning-calendar-summary">
      <div><span>{t("planning.cal.paid")}</span><strong className="money">{money(paid)}</strong></div>
      <button type="button" disabled={!pending.length} aria-haspopup="dialog"
        onClick={event => {event.currentTarget.focus({preventScroll: true}); setBreakdown(true);}}>
        <span>{t("planning.cal.pending")}</span><strong className="money">{money(due)}</strong>
        {pending.length > 0 && <ChevronRight aria-hidden="true" />}
      </button>
      {filter === "subscriptions" && <div><span>{t("planning.sub.annualEstimate")}</span><strong className="money">{money(annual)}</strong></div>}
    </div>
    {filter === "subscriptions" && <p className="planning-period-note">
      {t(subscriptions.length ? "planning.cal.patterns" : "planning.cal.none")}
      {!subscriptions.length && <TextLink href="#planning-candidates-heading">{t("planning.sub.title")}</TextLink>}
    </p>}
    {breakdown && <ActionSheet title={t("planning.cal.breakdown", {month: monthLabel})} onClose={() => setBreakdown(false)}>
      {items(pending, t("planning.cal.pending"), true)}
    </ActionSheet>}
    <motion.div key={month} className="planning-calendar-month" role="group"
      initial={reduceMotion ? false : {opacity: 0.6, rotateX: -4}}
      animate={{opacity: 1, rotateX: 0}} transition={{duration: 0.18, ease: motionEase}} aria-label={t("planning.cal.monthAria", {month: monthLabel})}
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
        const detail = week.find((day) => day.date === cursor.selected);
        const detailId = `planning-calendar-detail-${cursor.selected}`;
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
            const classes = joinClasses("planning-calendar-day", !day.in_month && "outside-month", Boolean(income || expense) && "has-amounts",
              date === today && "today", selected && "selected");
            return <button className={classes} type="button" key={date} data-date={date} aria-current={date === today ? "date" : undefined}
              tabIndex={day === focused ? 0 : -1} aria-expanded={selected} aria-controls={selected ? detailId : undefined}
              aria-label={t("planning.cal.dayAria", {action: t(selected ? "planning.cal.close" : "planning.cal.open"), date: planningDate.calendar(date), activity, amounts: amounts ? `. ${amounts}.` : ""})}
              onFocus={() => setCursor((current) => ({...current, focused: date}))}
              onKeyDown={(event) => moveFocus(event, row * 7 + column)}
              onClick={() => setCursor({month, focused: date, selected: selected ? "" : date, openedAt: window.scrollY})}>
              <span className="planning-calendar-day-number">{Number(date.slice(-2))}</span>
              {day.services.length > 0 && <span className="planning-calendar-services" aria-hidden="true">
                {day.services.slice(0, 2).map(item => <ServiceIcon key={item.id} description={item.description} />)}
              </span>}
              {income || expense ? <span className="planning-calendar-day-amounts" aria-hidden="true">
                {income ? <span className="money income">+{compact(income)}</span> : null}
                {expense ? <span className="money expense">−{compact(expense)}</span> : null}
              </span> : null}
              {count ? <span className="planning-calendar-day-signals" aria-hidden="true">
                {warning && <CircleAlert />}
                {confirmed > 0 && <i className="confirmed">{confirmed}</i>}
                {forecast > 0 && <i className="forecast">{forecast}</i>}
              </span> : null}
            </button>;
          })}</div>
          <AnimatePresence initial={false}>
            {detail && <DayDetail key={detail.date} className="planning-calendar-detail" id={detailId}
              aria-labelledby={`planning-calendar-detail-title-${detail.date}`}
              initial={reduceMotion ? false : {height: 0, opacity: 0, y: -2}}
              animate={{height: "auto", opacity: 1, y: 0}}
              exit={reduceMotion ? {height: 0, opacity: 0} : {height: 0, opacity: 0, y: -2}}
              transition={reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase}}
              style={{overflow: "hidden"}}>
              <div>
                <h3 id={`planning-calendar-detail-title-${detail.date}`}>{t("planning.cal.detailTitle", {date: planningDate.long(detail.date)})}</h3>
                {!detail.confirmed.length && !detail.forecast.length && <p>{t(filter === "all" ? "planning.cal.emptyDay" : "planning.cal.emptyFiltered")}</p>}
                {detail.confirmed.length + detail.forecast.length > 1 && (detail.income > 0 || detail.expense !== 0) &&
                  <p>{t("planning.cal.inTotal", {totals: totals(detail.income, detail.expense)})}</p>}
              </div>
              <TextButton onClick={(event) => {
                const day = event.currentTarget.closest(".planning-calendar-week")?.querySelector<HTMLButtonElement>(".planning-calendar-day.selected");
                day?.focus({preventScroll: true});
                // Tabbing to the close button can scroll the selected week out of place.
                if (day && window.scrollY !== cursor.openedAt) {
                  const {top, bottom} = day.getBoundingClientRect();
                  const shift = window.scrollY - cursor.openedAt;
                  if (top + shift >= 0 && bottom + shift <= innerHeight) window.scrollTo(0, cursor.openedAt);
                }
                setCursor({month, focused: detail.date, selected: "", openedAt: 0});
              }}>{t("planning.cal.closeDetail")}</TextButton>
              <div className="planning-calendar-detail-content">
                {!detail.confirmed.length && !detail.forecast.length && detail.in_month && onCreate &&
                  <TextButton onClick={() => onCreate(detail.date)}>{t("planning.forms.newRecurring")}</TextButton>}
                {items(detail.confirmed, t("planning.cal.confirmedList"))}
                {items(detail.forecast, t("planning.cal.forecastList"))}
              </div>
              {filter === "all" && <p className="planning-calendar-balance">{t("planning.cal.closingBalance")} <strong className="money">{money(detail.ending_balance)}</strong></p>}
            </DayDetail>}
          </AnimatePresence>
        </div>;
      })}
    </motion.div>
  </section>;
}
