import type {ReactNode} from "react";
import {ArrowDownWideNarrow, CalendarDays} from "lucide-react";
import {transactionIllustration} from "../../shared/adapters/transactionLedgerItem";
import {amountWidth} from "../../ui/finance/amountWidth";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import {currency} from "../../format";
import {t, useI18n} from "../../shared/i18n/catalog";
import type {PlanningCalendarItem} from "../../shared/model/planning";
import {TextButton} from "../../ui/controls/Button";
import {planningDate} from "./planningDates";

export function PaymentIcon({item}: {item: PlanningCalendarItem}) {
  return <MovementIllustration kind={transactionIllustration(item)} />;
}

export function CalendarTotal({value}: {value: string}) {
  return <dd className="money" data-amount-width={amountWidth(value)}>{value}</dd>;
}

export function formatCalendarPayment({kind, amount}: PlanningCalendarItem, code: string) {
  if (kind === "transfer_in" || kind === "transfer_out") {
    const incoming = kind === "transfer_in";
    return {
      direction: t(incoming ? "tx.kindTransferIn" : "tx.kindTransferOut"),
      value: currency(incoming ? amount : -amount, code, {signDisplay: "always"}),
    };
  }
  return {direction: "", value: currency(amount, code)};
}

export function CalendarAgenda({items, today, code, onSelect, onOpen, summary, byAmount, onSort}: {
  items: PlanningCalendarItem[];
  today: string;
  code: string;
  onSelect: (item: PlanningCalendarItem) => void;
  onOpen: () => void;
  summary: ReactNode;
  byAmount: boolean;
  onSort: () => void;
}) {
  const {t} = useI18n();
  const paid = items[0]?.state === "confirmed";
  const limit = 3;
  const order = t(byAmount ? "planning.cal.byAmount" : "planning.cal.byDate");
  return <div className="planning-calendar-agenda">
    <div>
      <h3>{t(paid ? "planning.cal.paid" : "planning.cal.upcoming")}</h3>
      {summary}
    </div>
    <ul>{items.slice(0, limit).map(item =>
      <li key={item.id}>
        <button type="button" onClick={event => {event.currentTarget.focus({preventScroll: true}); onSelect(item);}}>
          <PaymentIcon item={item} />
          <span>{item.description}
            <time dateTime={item.date}>{planningDate.row(item.date)} · {t(paid ? "planning.cal.confirmed" :
              item.date < today ? "planning.cal.verify" : "planning.cal.forecast")}</time>
          </span>
          <strong className="money">{currency(item.amount, code)}</strong>
        </button>
      </li>)}
    </ul>
    {items.length > 1 && <div>
      {items.length > limit && <TextButton aria-haspopup="dialog" onClick={onOpen}>
        {t("planning.cal.more", {count: items.length})}
      </TextButton>}
      <TextButton aria-label={order + ". " + t(byAmount ? "planning.cal.sortDate" : "planning.cal.sortAmount")} onClick={onSort}>
        {byAmount ? <ArrowDownWideNarrow aria-hidden="true" /> : <CalendarDays aria-hidden="true" />}
        {order}
      </TextButton>
    </div>}
  </div>;
}
