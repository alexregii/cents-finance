import {Eye, EyeOff, X} from "lucide-react";
import {useId, useLayoutEffect, useRef} from "react";
import {formatDate} from "../../format";
import {Button, IconButton} from "../controls/Button";
import {EntityMarker} from "./EntityMarker";
import type {LedgerEntity} from "./LedgerItem";
import {MoneyAmount} from "./MoneyAmount";
import {transactionNoun, uiText, useUiLocale} from "../foundations/locale";
import "./review-rule-receipt.css";

export type ReviewRuleReceiptRow = Readonly<{
  id: string;
  description: string;
  date: string;
  signedAmount: number;
  included: boolean;
}>;

type ReviewRuleReceiptProps = {
  rule: string;
  category: LedgerEntity;
  account: LedgerEntity | null;
  rows: readonly ReviewRuleReceiptRow[];
  total: number;
  privateAmounts: boolean;
  busy?: boolean;
  error?: string;
  onTogglePrivateAmounts?: () => void;
  onInclude: (id: string, included: boolean) => void;
  onConfirm: () => void;
  onDismiss: () => void;
};

export function ReviewRuleReceipt(props: ReviewRuleReceiptProps) {
  const locale = useUiLocale();
  const {rule, category, account, rows, total, privateAmounts, busy = false, error} = props;
  const {onTogglePrivateAmounts, onInclude, onConfirm, onDismiss} = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const ruleId = useId();
  const hintId = useId();
  const included = rows.filter((row) => row.included).length;
  const pending = rows.length - included;
  const count = `${included} ${transactionNoun(included, locale)}`;

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const root = document.documentElement;
    const previousOverflow = root.style.overflow;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    root.style.overflow = "hidden";
    return () => {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      root.style.overflow = previousOverflow;
    };
  }, []);

  function dismiss() {
    if (!busy) onDismiss();
  }

  return (
    <dialog
      ref={dialogRef}
      className="ui-review-rule-receipt"
      aria-labelledby={`${titleId} ${ruleId}`}
      aria-describedby={hintId}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header className="ui-review-rule-receipt__header">
        <div className="ui-review-rule-receipt__heading">
          <h2 id={titleId}>{uiText("importTransactions", locale)}</h2>
          <div className="ui-review-rule-receipt__tools">
            {onTogglePrivateAmounts && <IconButton
              variant="subtle"
              aria-label={privateAmounts ? uiText("showAmounts", locale) : uiText("hideAmounts", locale)}
              onClick={onTogglePrivateAmounts}
            >
              {privateAmounts ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </IconButton>}
            <IconButton variant="subtle" aria-label={uiText("closeSummary", locale)} aria-disabled={busy || undefined} onClick={dismiss}>
              <X aria-hidden="true" />
            </IconButton>
          </div>
        </div>
        <dl className="ui-review-rule-receipt__meta">
          <div><dt>{uiText("rule", locale)}</dt><dd id={ruleId}>{rule}</dd></div>
          <div><dt>{uiText("category", locale)}</dt><dd><EntityMarker entity={category} kind="category" /></dd></div>
          {account && <div><dt>{uiText("account", locale)}</dt><dd><EntityMarker entity={account} /></dd></div>}
        </dl>
      </header>
      <div className="ui-review-rule-receipt__detail">
        <p id={hintId}>{uiText("uncheckTransactions", locale)}</p>
        <ul className="ui-review-rule-receipt__rows">
          {rows.map((row) => <li key={row.id}>
            <label>
              <input
                type="checkbox"
                checked={row.included}
                aria-disabled={busy || undefined}
                onChange={(event) => {
                  if (!busy) onInclude(row.id, event.currentTarget.checked);
                }}
              />
              <span>
                <strong>{row.description}</strong>{" "}
                <time dateTime={row.date}>{formatDate(row.date)}</time>
                {!row.included && <small>{uiText("staysPending", locale)}</small>}
              </span>
            </label>
            <MoneyAmount value={row.signedAmount} privateAmounts={privateAmounts} />
          </li>)}
        </ul>
      </div>
      <footer className="ui-review-rule-receipt__footer">
        {error && <p className="ui-review-rule-receipt__error" role="alert">{error}</p>}
        <div className="ui-review-rule-receipt__total" role="status" aria-atomic="true">
          <strong>{count}{!privateAmounts && <> · <MoneyAmount value={total} label={uiText("total", locale)} /></>}</strong>
          {pending > 0 && <span>{uiText(pending === 1 ? "pendingOne" : "pendingMany", locale, {count: pending})}</span>}
        </div>
        <Button
          variant="primary"
          disabled={!included}
          aria-busy={busy || undefined}
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy && included) onConfirm();
          }}
        >
          {busy ? uiText("importing", locale) : uiText("importCount", locale, {count})}
        </Button>
      </footer>
    </dialog>
  );
}
