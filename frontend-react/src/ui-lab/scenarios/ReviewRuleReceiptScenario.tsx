import {Eye, EyeOff} from "lucide-react";
import {useId, useLayoutEffect, useRef, useState} from "react";
import {formatDate} from "../../format";
import {Button, IconButton} from "../../ui/controls/Button";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {ReviewRuleReceipt} from "../../ui/finance/ReviewRuleReceipt";
import {PageHeader} from "../../ui/layout/PageHeader";
import "./review-rule-receipt.css";

const account = {name: "Santander", color: "var(--entity-1)"};
const category = {name: "Supermercado", color: "var(--entity-3)"};
const movements = [
  {id: 1, description: "Mercadona 0482", date: "2026-12-04", cents: -3480},
  {id: 2, description: "Mercadona 0482", date: "2026-12-03", cents: -1820},
  {id: 3, description: "Mercadona Online", date: "2026-12-02", cents: -1290},
  {id: 4, description: "Mercadona 0482", date: "2026-11-29", cents: -3020},
];

const movementCount = (count: number) => `${count} ${count === 1 ? "movimiento" : "movimientos"}`;

export function ReviewRuleReceiptScenario() {
  const [excluded, setExcluded] = useState<number[]>([]);
  const [incorporatedCount, setIncorporatedCount] = useState(0);
  const [privateAmounts, setPrivateAmounts] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const result = useRef<HTMLParagraphElement>(null);
  const titleId = useId();
  const detailButtonId = `${titleId}-opener`;
  const included = movements.filter(({id}) => !excluded.includes(id));
  const total = included.reduce((sum, {cents}) => sum + cents, 0) / 100;
  const pending = movements.filter(({id}) => excluded.includes(id));

  useLayoutEffect(() => {
    if (incorporatedCount) result.current?.focus();
  }, [incorporatedCount]);

  const privacyAction = (
    <IconButton variant="subtle" aria-label={privateAmounts ? "Mostrar importes" : "Ocultar importes"} onClick={() => setPrivateAmounts(!privateAmounts)}>
      {privateAmounts ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
    </IconButton>
  );

  return (
    <div className="ui-lab-rule-receipt">
      <PageHeader title="Revisión" description="Revisión bancaria · Datos de ejemplo" actions={privacyAction} />
      <section className="ui-lab-rule-receipt__queue" aria-label="Grupos por regla">
        <h2>Grupos por regla</h2>
        {incorporatedCount ? (
          <>
            <p className="ui-lab-rule-receipt__status" ref={result} tabIndex={-1} role="status">
              {movementCount(incorporatedCount)} {incorporatedCount === 1 ? "incorporado" : "incorporados"} a {category.name}.
            </p>
            {pending.length > 0 && <>
              <h3>Pendientes de revisión · {pending.length}</h3>
              <ul className="ui-lab-rule-receipt__rows">
                {pending.map((movement) => <li key={movement.id}>
                  <span><strong>{movement.description}</strong><time dateTime={movement.date}>{formatDate(movement.date)}</time></span>
                  <MoneyAmount value={movement.cents / 100} privateAmounts={privateAmounts} />
                </li>)}
              </ul>
            </>}
            <Button variant="secondary" onClick={() => {
              setExcluded([]);
              setIncorporatedCount(0);
              requestAnimationFrame(() => document.getElementById(detailButtonId)?.focus());
            }}>Reiniciar ejemplo</Button>
          </>
        ) : (
          <div className="ui-lab-rule-receipt__group">
            <div>
              <strong>Mercadona</strong>
              <p>{movementCount(movements.length)} · {category.name} · {account.name}</p>
            </div>
            <Button id={detailButtonId} variant="secondary" aria-haspopup="dialog" onClick={() => setReceiptOpen(true)}>Ver detalle</Button>
          </div>
        )}
      </section>

      {receiptOpen && <ReviewRuleReceipt
        rule="Mercadona"
        category={category}
        account={account}
        rows={movements.map((movement) => ({
          ...movement,
          id: String(movement.id),
          signedAmount: movement.cents / 100,
          included: !excluded.includes(movement.id),
        }))}
        total={total}
        privateAmounts={privateAmounts}
        onTogglePrivateAmounts={() => setPrivateAmounts(!privateAmounts)}
        onInclude={(id, selected) => setExcluded((current) => selected ? current.filter((value) => value !== Number(id)) : [...current, Number(id)])}
        onConfirm={() => {
          setReceiptOpen(false);
          setIncorporatedCount(included.length);
        }}
        onDismiss={() => setReceiptOpen(false)}
      />}
    </div>
  );
}
