import {memo, useMemo, useState, type ReactNode} from "react";
import {motion, useReducedMotion} from "motion/react";
import {Paperclip} from "lucide-react";
import {formatDate} from "../../format";
import {MovementIllustration} from "./MovementIllustration";
import {TransactionAmount} from "./TransactionAmount";
import {transactionKindLabels} from "./TransactionIdentity";
import {TransactionMetadata} from "./TransactionMetadata";
import type {LedgerItem, LedgerItemCapabilities} from "./LedgerItem";
import {ledgerItemAccessibleContext} from "./ledgerItemAccessibility";
import {transactionActions, type TransactionRowAction} from "./transactionActions";
import {joinClasses} from "../controls/joinClasses";
import {OverflowMenu, OverflowMenuItem} from "../controls/OverflowMenu";
import {getUiIntlLocale, uiText, useUiLocale, type UiLocale} from "../foundations/locale";

const actionOrder = ["edit", "archive", "reopen", "allocate"] as const;

type StatementLedgerProps = {
  items: readonly LedgerItem[];
  pendingActionIds?: ReadonlySet<string>;
  actionFeedback?: {id: string; kind: "status" | "error"; message: string} | null;
  keepActionMenuOpen?: boolean;
  capabilitiesFor: (item: LedgerItem) => LedgerItemCapabilities;
  privateAmounts: boolean;
  selectionMode: boolean;
  selectedIds: readonly string[];
  onSelect: (id: string, shiftKey?: boolean) => void;
  onAction?: (id: string, action: TransactionRowAction) => void;
  onOpenAttachments?: (id: string) => void;
  contextDetailFor?: (item: LedgerItem) => string | undefined;
  supplementaryDetailFor?: (item: LedgerItem) => ReactNode;
  categoryEditorFor?: (item: LedgerItem) => ReactNode;
};

function groupDays(items: readonly LedgerItem[]) {
  const days = new Map<string, LedgerItem[]>();
  for (const item of items) {
    const group = days.get(item.date);
    if (group) group.push(item);
    else days.set(item.date, [item]);
  }
  return [...days];
}

const DayHeading = memo(function DayHeading({date, locale}: {date: string; locale: UiLocale}) {
  const day = new Date(`${date}T12:00:00`);
  if (!Number.isFinite(day.getTime())) return <h2>{date || uiText("Sin fecha", "No date", locale)}</h2>;
  const intl = getUiIntlLocale(locale);
  const name = new Intl.DateTimeFormat(intl, {weekday: "long"}).format(day);
  const monthName = new Intl.DateTimeFormat(intl, {month: "long"}).format(day);
  return <h2><time dateTime={date}>
    <span>{name[0].toUpperCase() + name.slice(1)}</span>
    <b>{day.getDate()}</b>
    <small>{locale === "es" ? <span>de </span> : null}{monthName}{day.getFullYear() !== new Date().getFullYear() && ` ${day.getFullYear()}`}</small>
  </time></h2>;
});

function LedgerDetail({item, ledger}: {item: LedgerItem; ledger: StatementLedgerProps}) {
  const locale = useUiLocale();
  const {onAction, onOpenAttachments, keepActionMenuOpen} = ledger;
  const actions = onAction ? transactionActions(ledger.capabilitiesFor(item), actionOrder) : [];
  const feedback = ledger.actionFeedback?.id === item.id ? ledger.actionFeedback : null;
  const context = ledgerItemAccessibleContext(item, ledger.privateAmounts);
  const primary = actions.find(({action}) => action === "edit");
  const button = ({action, label, Icon}: typeof actions[number]) => <OverflowMenuItem
    key={action}
    keepOpen={keepActionMenuOpen}
    focusOnSelect="item"
    aria-label={`${label} ${item.description}`}
    aria-description={context}
    aria-disabled={ledger.pendingActionIds?.has(item.id) || undefined}
    data-action={action}
    data-transaction-allocate={action === "allocate" || undefined}
    onClick={() => {if (!ledger.pendingActionIds?.has(item.id)) onAction?.(item.id, action);}}
  ><Icon aria-hidden="true" />{label}</OverflowMenuItem>;
  return <div className="ui-statement-ledger__detail">
    <div className="ui-statement-ledger__line">
      <div>
        <strong>{transactionKindLabels[item.kind]} · {item.account.name}</strong>
        <p>{item.sourceLabel || uiText("Registro", "Record", locale)} · {formatDate(item.date)}</p>
      </div>
      {primary && button(primary)}
    </div>
    {item.kind !== "transfer" && <div className="ui-statement-ledger__line">
      <span>{uiText("Categoría", "Category", locale)}</span>
      {ledger.categoryEditorFor?.(item) ?? <strong>{item.category?.name || uiText("Sin categoría", "Uncategorized", locale)}</strong>}
    </div>}
    {ledger.supplementaryDetailFor?.(item)}
    <TransactionMetadata isRefund={item.isRefund} contextDetail={ledger.contextDetailFor?.(item)} />
    {actions.length > Number(Boolean(primary)) && <div className="ui-statement-ledger__secondary">
      {actions.filter((action) => action !== primary).map(button)}
    </div>}
    {item.attachmentCount > 0 && onOpenAttachments && <OverflowMenuItem keepOpen={keepActionMenuOpen} focusOnSelect="trigger"
      aria-label={uiText(`Ver adjuntos de ${item.description}`, `View attachments for ${item.description}`, locale)} aria-description={context}
      onClick={() => onOpenAttachments(item.id)}>
      <Paperclip aria-hidden="true" />{item.attachmentCount} {locale === "en" ? (item.attachmentCount === 1 ? "attachment" : "attachments") : (item.attachmentCount === 1 ? "adjunto" : "adjuntos")}
    </OverflowMenuItem>}
    {feedback && <div className={`message ${feedback.kind === "error" ? "error" : "success"}`}
      role={feedback.kind === "error" ? "alert" : "status"} aria-atomic="true">{feedback.message}</div>}
  </div>;
}

type RowProps = {
  item: LedgerItem;
  privateAmounts: boolean;
  expanded: boolean;
  selected: boolean;
  pending: boolean;
  trigger?: string;
  reduced: boolean;
  onSelect?: StatementLedgerProps["onSelect"];
  expand: (id: string | null) => void;
  children?: ReactNode;
};

// Closed rows have no action tree and receive no per-render callbacks from the feature.
const StatementRow = memo(function StatementRow({item, privateAmounts, expanded, selected, pending, trigger, reduced, onSelect, expand, children}: RowProps) {
  const locale = useUiLocale();
  const context = ledgerItemAccessibleContext(item, privateAmounts);
  const summary = <span className="ui-statement-ledger__summary">
    {onSelect ? <input type="checkbox" checked={selected} readOnly aria-label={uiText(`Seleccionar ${item.description}`, `Select ${item.description}`, locale)}
      aria-description={context} onClick={(event) => onSelect(item.id, event.shiftKey)} />
      : <MovementIllustration kind={item.illustration} />}
    <span className="ui-statement-ledger__concept">{item.description}</span>
    <span className="ui-statement-ledger__category">{item.category?.name || (item.kind === "transfer" ? uiText("Traspaso", "Transfer", locale) : uiText("Sin categoría", "Uncategorized", locale))}</span>
    <span className="ui-statement-ledger__account">{item.account.name}</span>
    <span className="ui-statement-ledger__amount">
      <TransactionAmount value={item.signedAmount} privateAmounts={privateAmounts} label={uiText("Importe", "Amount", locale)} animated={false}
        tone={item.kind === "income" && item.signedAmount > 0 ? "income" : "neutral"} showPlus />
    </span>
  </span>;
  return <motion.li layout={reduced ? false : "position"} transition={{layout: {duration: reduced ? 0 : 0.18, ease: "easeOut"}}}
    data-ledger-item-id={item.id} aria-busy={pending || undefined} tabIndex={-1}
    className={joinClasses("ui-statement-ledger__row", onSelect && "is-selection-mode", selected && "is-selected",
      expanded && "is-expanded", !item.category && item.kind !== "transfer" && "is-uncategorized")}>
    {onSelect ? <label className="ui-statement-ledger__selection">{summary}</label> : trigger ?
      <OverflowMenu className="ui-statement-ledger__menu" label={`${trigger} ${item.description}`} description={context}
        inlineTrigger={summary} open={expanded} onOpenChange={(open) => expand(open ? item.id : null)}>
        {children}
      </OverflowMenu> : summary}
  </motion.li>;
});

function triggerFor(item: LedgerItem, props: StatementLedgerProps, locale: UiLocale) {
  if (props.selectionMode) return;
  if (props.categoryEditorFor || (props.onOpenAttachments && item.attachmentCount > 0) ||
      (props.onAction && Object.values(props.capabilitiesFor(item)).some(Boolean))) return uiText("Acciones para", "Actions for", locale);
  if (props.onAction || props.contextDetailFor || props.supplementaryDetailFor) return uiText("Detalles de", "Details for", locale);
}

export function StatementLedger(props: StatementLedgerProps) {
  const locale = useUiLocale();
  const {items, privateAmounts, selectionMode, onSelect} = props;
  const days = useMemo(() => groupDays(items), [items]);
  const selectedIds = new Set(props.selectedIds);
  const [expanded, setExpanded] = useState<string | null>(null);
  const reduced = Boolean(useReducedMotion());
  if (expanded !== null && (selectionMode || !items.some((item) => item.id === expanded))) setExpanded(null);

  return <div className="ui-statement-ledger" role="region" aria-label={uiText("Movimientos del ledger", "Ledger transactions", locale)}>
    {days.map(([date, rows]) => <section key={date} className="ui-statement-ledger__day">
      <DayHeading date={date} locale={locale} />
      <ol>
        {rows.map((item) => <StatementRow key={item.id} item={item} privateAmounts={privateAmounts}
          expanded={expanded === item.id} expand={setExpanded} selected={selectedIds.has(item.id)} reduced={reduced}
          pending={props.pendingActionIds?.has(item.id) ?? false} onSelect={selectionMode ? onSelect : undefined}
          trigger={triggerFor(item, props, locale)}>
          {expanded === item.id ? <LedgerDetail ledger={props} item={item} /> : null}
        </StatementRow>)}
      </ol>
    </section>)}
  </div>;
}
