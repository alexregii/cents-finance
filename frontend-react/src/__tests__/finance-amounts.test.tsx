import {fireEvent, render, screen} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import {displayCompactEuro, displayEuro, maskedEuro, setPrivacyMode} from "../format";
import {MoneyAmountPrivacy, TransactionAmount} from "../ui/finance/TransactionAmount";
import {ReviewRuleReceipt} from "../ui/finance/ReviewRuleReceipt";

afterEach(() => {
  setPrivacyMode(false);
});

it("keeps explicit, scoped and global masks out of the animated amount, including compact values", () => {
  const value = 1234567.89;
  const amount = (scoped: boolean, explicit = false) => (
    <MoneyAmountPrivacy value={scoped}>
      <TransactionAmount value={value} privateAmounts={explicit} compact label="Saldo" />
    </MoneyAmountPrivacy>
  );
  const {container, rerender} = render(amount(false));
  const visible = displayCompactEuro(value);
  expect(screen.getByRole("img")).toHaveAttribute("aria-label", `Saldo: ${visible}`);
  for (const [scoped, explicit, global] of [[false, true, false], [true, false, false], [true, true, true], [false, false, true]]) {
    setPrivacyMode(global);
    rerender(amount(scoped, explicit));
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByLabelText("Importe oculto").textContent).toBe(explicit ? "••••••" : maskedEuro);
    expect(container.innerHTML).not.toContain(visible.split(/\s/)[0]);
    expect(container.innerHTML).not.toContain(String(value));
  }
  setPrivacyMode(false);
  rerender(amount(false));
  expect(screen.getByRole("img")).toHaveAttribute("aria-label", `Saldo: ${visible}`);
  rerender(<TransactionAmount value={value} animated={false} />);
  expect(screen.queryByRole("img")).toBeNull();
  expect(container.textContent).toBe(displayEuro(value, false));
});

it("never exposes the width of an amount through a masked row", () => {
  const row = (value: number, scoped = false, explicit = false) => <MoneyAmountPrivacy value={scoped}>
    <TransactionAmount value={value} privateAmounts={explicit} animated={false} showPlus fitToRow />
  </MoneyAmountPrivacy>;
  const large = 1_234_567_890_123.45;
  const {container, rerender} = render(row(large));
  expect(container.firstChild).toHaveAttribute("data-amount-width", "long");
  expect(container.textContent).toBe("+" + displayEuro(large, false));
  for (const [scoped, explicit, global] of [[false, true, false], [true, false, false], [false, false, true]]) {
    setPrivacyMode(global);
    rerender(row(large, scoped, explicit));
    const masked = container.innerHTML;
    expect(container.firstChild).not.toHaveAttribute("data-amount-width");
    rerender(row(-1, scoped, explicit));
    expect(container.innerHTML).toBe(masked);
  }
});

it("keeps the receipt private and guards confirmation, selection and dismissal during submission", () => {
  const row = {id: "row", description: "Compra de prueba", date: "2026-09-10", signedAmount: -42.5, included: true};
  const props = {
    rule: "Regla de prueba", category: {name: "Casa", color: "var(--entity-1)"}, account: null,
    rows: [row], total: row.signedAmount, privateAmounts: false, onTogglePrivateAmounts: vi.fn(),
    onInclude: vi.fn(), onDismiss: vi.fn(), onConfirm: vi.fn(),
  };
  const overflow = document.documentElement.style.overflow;
  const {rerender, unmount} = render(<ReviewRuleReceipt {...props} />);
  const dialog = screen.getByRole("dialog", {name: /Regla de prueba/});
  const visible = displayEuro(row.signedAmount, false);
  expect(document.documentElement.style.overflow).toBe("hidden");
  expect(dialog.textContent).toContain(visible);
  expect(screen.getByRole("img", {name: /Total/})).toHaveAttribute("aria-label", `Total: ${visible}`);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(props.onInclude).toHaveBeenCalledExactlyOnceWith("row", false);
  fireEvent.click(screen.getByRole("button", {name: "Importar 1 movimiento"}));
  expect(props.onConfirm).toHaveBeenCalledOnce();
  rerender(<ReviewRuleReceipt {...props} busy privateAmounts />);
  expect(screen.getByLabelText("Importe oculto")).toBeVisible();
  expect(dialog.innerHTML).not.toContain(visible.split(/\s/)[0]);
  expect(dialog.innerHTML).not.toContain(String(row.signedAmount));
  fireEvent.click(screen.getByRole("button", {name: "Mostrar importes"}));
  expect(props.onTogglePrivateAmounts).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", {name: "Importando…"}));
  fireEvent.click(screen.getByRole("button", {name: "Cerrar resumen"}));
  expect(fireEvent(dialog, new Event("cancel", {cancelable: true}))).toBe(false);
  expect(props.onDismiss).not.toHaveBeenCalled();
  expect(props.onConfirm).toHaveBeenCalledOnce();
  expect(props.onInclude).toHaveBeenCalledOnce();
  rerender(<ReviewRuleReceipt {...props} rows={[{...row, included: false}]} total={0} />);
  expect(screen.getByRole("button", {name: "Importar 0 movimientos"})).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("1 queda pendiente en Revisión");
  fireEvent(dialog, new Event("cancel", {cancelable: true}));
  expect(props.onDismiss).toHaveBeenCalledOnce();
  unmount();
  expect(document.documentElement.style.overflow).toBe(overflow);
});
