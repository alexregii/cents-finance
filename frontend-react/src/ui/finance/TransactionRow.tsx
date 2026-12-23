import {TransactionAmount} from "./TransactionAmount";
import {TransactionCategory} from "./TransactionCategory";
import {TransactionIdentity, transactionKindLabels} from "./TransactionIdentity";
import {TransactionMetadata} from "./TransactionMetadata";
import type {LedgerItem, LedgerItemCapabilities} from "./LedgerItem";
import {ledgerItemAccessibleContext} from "./ledgerItemAccessibility";
import {transactionActions, type TransactionRowAction} from "./transactionActions";
import {OverflowMenu, OverflowMenuItem} from "../controls/OverflowMenu";
import {joinClasses} from "../controls/joinClasses";
import {uiText, useUiLocale} from "../foundations/locale";

export type TransactionRowItem = LedgerItem;
export type {TransactionRowAction} from "./transactionActions";

const actionOrder = ["reopen", "edit", "allocate", "archive"] as const;

type TransactionRowProps = {
  item: TransactionRowItem;
  capabilities: LedgerItemCapabilities;
  compact?: boolean;
  privateAmounts?: boolean;
  selected?: boolean;
  onSelect?: (id: string, shiftKey?: boolean) => void;
  onAction?: (id: string, action: TransactionRowAction) => void;
};

export function TransactionRow(props: TransactionRowProps) {
  const locale = useUiLocale();
  const {item, capabilities, compact = false, privateAmounts = false, selected = false, onSelect, onAction} = props;
  const actions = onAction ? transactionActions(capabilities, actionOrder) : [];
  const hasActions = actions.length > 0;
  const accessibleContext = ledgerItemAccessibleContext(item, privateAmounts);

  return (
    <article className={joinClasses(
      "ui-transaction-row",
      `ui-transaction-row--${item.kind}`,
      Boolean(onSelect) && "is-selectable",
      hasActions && "has-actions",
      selected && "is-selected",
      compact && "is-compact",
    )}>
      {onSelect && <span className="ui-transaction-row__select">
        <input
          type="checkbox"
          checked={selected}
          readOnly
          aria-label={uiText(`Seleccionar ${item.description}`, `Select ${item.description}`, locale)}
          aria-description={accessibleContext}
          onClick={(event) => onSelect(item.id, event.shiftKey)}
        />
      </span>}
      <div className="ui-transaction-row__body">
        <div className="ui-transaction-row__headline">
          <TransactionIdentity description={item.description} />
          <TransactionAmount
            value={item.signedAmount}
            privateAmounts={privateAmounts}
            tone={item.kind === "transfer" ? "neutral" : item.kind}
            label={transactionKindLabels[item.kind]}
            animated={false}
          />
        </div>
        <div className="ui-transaction-row__metadata">
          <TransactionIdentity date={item.date} account={item.account} kind={item.kind} sourceLabel={item.sourceLabel} />
          <TransactionCategory category={item.category} />
        </div>
        {!compact && <div className="ui-transaction-row__detail">
          <TransactionMetadata
            isRefund={item.isRefund}
            isTransfer={item.kind === "transfer"}
            attachmentCount={item.attachmentCount}
          />
        </div>}
      </div>
      {hasActions ? <OverflowMenu
        className="ui-transaction-row__actions"
        label={uiText(`Acciones para ${item.description}`, `Actions for ${item.description}`, locale)}
        triggerText={uiText("Acciones", "Actions", locale)}
      >
        {actions.map(({action, label, Icon}) => <OverflowMenuItem
          key={action}
          data-action={action}
          data-transaction-allocate={action === "allocate" ? "true" : undefined}
          aria-label={`${label} ${item.description}`}
          aria-description={accessibleContext}
          onClick={() => onAction?.(item.id, action)}
        >
          <Icon aria-hidden="true" />{label}
        </OverflowMenuItem>)}
      </OverflowMenu> : null}
    </article>
  );
}
