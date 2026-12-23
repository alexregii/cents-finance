import type {ComponentProps} from "react";
import {TransactionEditor} from "./TransactionEditor";
import {uiText, useUiLocale} from "../foundations/locale";

type Props = Omit<ComponentProps<typeof TransactionEditor>, "title" | "submitLabel" | "allowedKinds" | "categoryEditor">;

export function ReviewTransactionEditor({secondaryOnly = false, ...props}: Props) {
  const locale = useUiLocale();
  return <div className="ui-review-transaction-editor">
    <TransactionEditor
      {...props}
      title={secondaryOnly ? uiText("Información adicional", "Additional information", locale) : uiText("Datos del movimiento", "Transaction details", locale)}
      submitLabel={secondaryOnly ? uiText("Guardar detalles", "Save details", locale) : uiText("Aplicar cambios", "Apply changes", locale)}
      allowedKinds={["expense", "income", "transfer"]}
      secondaryOnly={secondaryOnly}
    />
  </div>;
}
