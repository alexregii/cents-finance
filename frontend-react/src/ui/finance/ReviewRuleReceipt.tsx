import {Eye, EyeOff, X} from "lucide-react";
import {useId, useLayoutEffect, useRef} from "react";
import {formatDate} from "../../format";
import {Button, IconButton} from "../controls/Button";
import {EntityMarker} from "./EntityMarker";
import type {LedgerEntity} from "./LedgerItem";
import {MoneyAmount} from "./MoneyAmount";
import {uiText, useUiLocale} from "../foundations/locale";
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
  const count = locale === "en"
    ? `${included} ${included === 1 ? "transaction" : "transactions"}`
    : `${included} ${included === 1 ? "movimiento" : "movimientos"}`;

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
          <h2 id={titleId}>{uiText("Importar movimientos", "Import transactions", locale)}</h2>
          <div className="ui-review-rule-receipt__tools">
            {onTogglePrivateAmounts && <IconButton
              variant="subtle"
              aria-label={privateAmounts ? uiText("Mostrar importes", "Show amounts", locale) : uiText("Ocultar importes", "Hide amounts", locale)}
              onClick={onTogglePrivateAmounts}
            >
              {privateAmounts ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </IconButton>}
            <IconButton variant="subtle" aria-label={uiText("Cerrar resumen", "Close summary", locale)} aria-disabled={busy || undefined} onClick={dismiss}>
              <X aria-hidden="true" />
            </IconButton>
          </div>
        </div>
        <dl className="ui-review-rule-receipt__meta">
          <div><dt>{uiText("Regla", "Rule", locale)}</dt><dd id={ruleId}>{rule}</dd></div>
          <div><dt>{uiText("Categoría", "Category", locale)}</dt><dd><EntityMarker entity={category} kind="category" /></dd></div>
          {account && <div><dt>{uiText("Cuenta", "Account", locale)}</dt><dd><EntityMarker entity={account} /></dd></div>}
        </dl>
      </header>
      <div className="ui-review-rule-receipt__detail">
        <p id={hintId}>{uiText("Desmarca los movimientos que quieras revisar por separado.", "Uncheck any transactions you want to review separately.", locale)}</p>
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
                {!row.included && <small>{uiText("Queda pendiente", "Stays pending", locale)}</small>}
              </span>
            </label>
            <MoneyAmount value={row.signedAmount} privateAmounts={privateAmounts} />
          </li>)}
        </ul>
      </div>
      <footer className="ui-review-rule-receipt__footer">
        {error && <p className="ui-review-rule-receipt__error" role="alert">{error}</p>}
        <div className="ui-review-rule-receipt__total" role="status" aria-atomic="true">
          <strong>{count}{!privateAmounts && <> · <MoneyAmount value={total} label="Total" /></>}</strong>
          {pending > 0 && <span>{locale === "en"
            ? (pending === 1 ? "1 remains pending in Review" : `${pending} remain pending in Review`)
            : (pending === 1 ? "1 queda pendiente en Revisión" : `${pending} quedan pendientes en Revisión`)}</span>}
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
          {busy ? uiText("Importando…", "Importing…", locale) : uiText(`Importar ${count}`, `Import ${count}`, locale)}
        </Button>
      </footer>
    </dialog>
  );
}
