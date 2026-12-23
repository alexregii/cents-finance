import {useState, type KeyboardEvent} from "react";
import {AnimatePresence, motion, useReducedMotion} from "motion/react";
import {currency, formatMonth} from "../../format";
import {motionEase} from "../../shared/lib/motion";
import type {PlanningCalendarItem, PlanningCalendarPayload} from "../../shared/model/planning";
import {joinClasses} from "../../ui/controls/joinClasses";
import {TextButton} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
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

export function PlanningCalendar({calendar}: {calendar: PlanningCalendarPayload}) {
  const {t} = useI18n();
  const {days, currency: code} = calendar;
  const today = calendar.period.as_of;
  const [cursor, setCursor] = useState({focused: today.startsWith(calendar.month) ? today : "", selected: "", openedAt: 0});
  const focused = days.find((day) => day.date === cursor.focused) ?? days.find((day) => day.in_month) ?? days[0];
  const weeks = Array.from({length: Math.ceil(days.length / 7)}, (_, index) => days.slice(index * 7, index * 7 + 7));
  const monthLabel = formatMonth(`${calendar.month}-01`);
  const reduceMotion = useReducedMotion();
  const money = (amount: number) => currency(amount, code);
  const compact = (amount: number) => currency(amount, code, {notation: "compact", maximumFractionDigits: 1});
  const totals = (income: number, expense: number) => [
    income > 0 && t("planning.cal.incomeTotal", {amount: money(income)}),
    expense && t("planning.cal.expenseTotal", {amount: money(Math.abs(expense))}),
  ].filter(Boolean).join(t("planning.cal.and"));
  const items = (list: PlanningCalendarItem[], label: string) => list.length ? (
    <ul className="planning-calendar-items" aria-label={label}>{list.map((item) => {
      const confirmed = item.state === "confirmed";
      return <li className={`planning-calendar-item ${confirmed ? "confirmed" : "forecast"} ${item.kind}`} key={`${item.state}-${item.id}`}>
        <span className="planning-calendar-item-state">{t(confirmed ? "planning.cal.confirmed" : "planning.cal.forecast")}</span>
        <span className="planning-calendar-item-description">{item.description}</span>
        <span className="planning-calendar-item-account">{item.account}</span><strong className="money">{money(item.amount)}</strong>
      </li>;
    })}</ul>
  ) : null;

  return <section className="planning-calendar" aria-labelledby="planning-calendar-title">
    <div className="planning-calendar-heading">
      <div><h2 id="planning-calendar-title">{t("planning.cal.title")}</h2><p><strong>{monthLabel}</strong> · {t("planning.cal.subtitle")}</p></div>
      <p className="planning-calendar-legend">
        <span><i className="planning-calendar-marker confirmed" aria-hidden="true" />{t("planning.cal.confirmed")}</span>
        <span><i className="planning-calendar-marker forecast" aria-hidden="true" />{t("planning.cal.forecast")}</span>
      </p>
    </div>
    <div className="planning-calendar-month" role="group" aria-label={t("planning.cal.monthAria", {month: monthLabel})}>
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
            const amounts = totals(income, expense);
            const classes = joinClasses("planning-calendar-day", !day.in_month && "outside-month", Boolean(income || expense) && "has-amounts",
              date === today && "today", selected && "selected");
            return <button className={classes} type="button" key={date} data-date={date} aria-current={date === today ? "date" : undefined}
              tabIndex={day === focused ? 0 : -1} aria-expanded={selected} aria-controls={selected ? detailId : undefined}
              aria-label={t("planning.cal.dayAria", {action: t(selected ? "planning.cal.close" : "planning.cal.open"), date: planningDate.calendar(date), activity, amounts: amounts ? `. ${amounts}.` : ""})}
              onFocus={() => setCursor((current) => ({...current, focused: date}))}
              onKeyDown={(event) => moveFocus(event, row * 7 + column)}
              onClick={() => setCursor({focused: date, selected: selected ? "" : date, openedAt: window.scrollY})}>
              <span className="planning-calendar-day-number">{Number(date.slice(-2))}</span>
              {income || expense ? <span className="planning-calendar-day-amounts" aria-hidden="true">
                {income ? <span className="money income">+{compact(income)}</span> : null}
                {expense ? <span className="money expense">−{compact(expense)}</span> : null}
              </span> : null}
              {count ? <span className="planning-calendar-day-signals" aria-hidden="true">
                {confirmed > 0 && <i className="confirmed">{confirmed}</i>}
                {forecast > 0 && <i className="forecast">{forecast}</i>}
              </span> : null}
            </button>;
          })}</div>
          <AnimatePresence initial={false}>
            {detail && <motion.article key={detail.date} className="planning-calendar-detail" id={detailId}
              aria-labelledby={`planning-calendar-detail-title-${detail.date}`}
              initial={reduceMotion ? false : {height: 0, opacity: 0, y: -2}}
              animate={{height: "auto", opacity: 1, y: 0}}
              exit={reduceMotion ? {height: 0, opacity: 0} : {height: 0, opacity: 0, y: -2}}
              transition={reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase}}
              style={{overflow: "hidden"}}>
              <div>
                <h3 id={`planning-calendar-detail-title-${detail.date}`}>{t("planning.cal.detailTitle", {date: planningDate.long(detail.date)})}</h3>
                {!detail.confirmed.length && !detail.forecast.length && <p>{t("planning.cal.emptyDay")}</p>}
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
                setCursor({focused: detail.date, selected: "", openedAt: 0});
              }}>{t("planning.cal.closeDetail")}</TextButton>
              <div className="planning-calendar-detail-content">
                {items(detail.confirmed, t("planning.cal.confirmedList"))}
                {items(detail.forecast, t("planning.cal.forecastList"))}
              </div>
              <p className="planning-calendar-balance">{t("planning.cal.closingBalance")} <strong className="money">{money(detail.ending_balance)}</strong></p>
            </motion.article>}
          </AnimatePresence>
        </div>;
      })}
    </div>
  </section>;
}
