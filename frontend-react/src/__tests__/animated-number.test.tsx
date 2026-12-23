import {cleanup, render, screen} from "@testing-library/react";
import {createElement, type AriaAttributes} from "react";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {displayEuro} from "../format";
import {AnimatedNumber} from "../ui/finance/AnimatedNumber";
import {TransactionAmount} from "../ui/finance/TransactionAmount";

// A moving number wheel contains all ten digits, even when only one is visible.
vi.mock("@number-flow/react", () => ({
  default: (props: AriaAttributes) => createElement("number-flow-react", {"aria-hidden": props["aria-hidden"]}, "0123456789"),
}));

beforeEach(() => {
  vi.spyOn(customElements, "get").mockReturnValue(HTMLElement);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps the wheel mounted but exposes only the current value in a control's accessible name", () => {
  const format = {maximumFractionDigits: 1};
  const action = (value: number) => (
    <button>Revisados <AnimatedNumber value={value} format={format} suffix=" %" /></button>
  );
  const {rerender} = render(action(1.25));
  const button = screen.getByRole("button");
  const wheel = screen.getByText("0123456789");
  expect(button).toHaveAccessibleName("Revisados 1,3 %");
  expect(wheel).toHaveAttribute("aria-hidden", "true");
  rerender(action(12));
  expect(screen.getByText("0123456789")).toBe(wheel);
  expect(button).toHaveAccessibleName("Revisados 12 %");
  rerender(<button>Resumen <AnimatedNumber value={12} label="Una docena" /></button>);
  expect(button).toHaveAccessibleName("Resumen Una docena");
  rerender(<button>Resumen <AnimatedNumber value={12} decorative /></button>);
  expect(button).toHaveAccessibleName("Resumen");
});

it("keeps the formatted reading and the animation together, and removes both in private mode", () => {
  const value = -109.37;
  const visible = displayEuro(value, false);
  const {container, rerender} = render(<TransactionAmount value={value} label="Neto" />);
  const amount = screen.getByRole("img");
  expect(amount).toHaveAttribute("aria-label", `Neto: ${visible}`);
  expect(amount.textContent).toContain(visible);
  expect(screen.getByText("0123456789")).toHaveAttribute("aria-hidden", "true");
  rerender(<TransactionAmount value={value} label="Neto" privateAmounts />);
  expect(screen.queryByText("0123456789")).toBeNull();
  expect(container.innerHTML).not.toContain(visible);
  expect(screen.getByLabelText("Importe oculto")).toHaveTextContent(displayEuro(value, true));
});
