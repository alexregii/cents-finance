import {act, fireEvent, render, screen} from "@testing-library/react";
import {expect, it, vi} from "vitest";
import {CategoryCombobox} from "../ui/finance/CategoryCombobox";
import {ReviewInlineChoice} from "../ui/finance/ReviewInlineChoice";

function active(input: HTMLElement) {
  const id = input.getAttribute("aria-activedescendant");
  return id ? document.getElementById(id) : null;
}

it("leaves space for the active outline unless a single option fills the list", () => {
  const categories = [{id: 1, label: "Casa"}, {id: 2, label: "Ocio y salidas"}];
  render(<CategoryCombobox categories={categories} value="1" allowUncategorized={false} onChange={vi.fn()} />);
  const input = screen.getByRole("combobox");
  act(() => input.focus());
  const list = screen.getByRole("listbox");
  const [first, second] = screen.getAllByRole("option");
  let height = 150;
  Object.defineProperty(list, "clientHeight", {get: () => height});
  Object.defineProperties(first, {offsetTop: {value: 0}, offsetHeight: {value: 80}});
  Object.defineProperties(second, {offsetTop: {value: 80}, offsetHeight: {value: 93}});
  fireEvent.keyDown(input, {key: "ArrowDown"});
  expect(list.scrollTop + height).toBeGreaterThan(second.offsetTop + second.offsetHeight);
  height = first.offsetHeight;
  fireEvent.keyDown(input, {key: "ArrowUp"});
  expect(list.scrollTop).toBe(first.offsetTop);
});

it("keeps the selected category separate from the query and returns string IDs, including the empty choice", () => {
  const categories = [{id: 0, label: "Casa"}, {id: 8, label: "Café"}];
  const onChange = vi.fn();
  const onCancel = vi.fn();
  render(<CategoryCombobox categories={categories} value="8" ariaLabel="Categoría" onChange={onChange} onCancel={onCancel} />);
  const input = screen.getByRole("combobox", {name: "Categoría"});
  expect(input).toHaveValue("Café");
  expect(input).toHaveAttribute("aria-expanded", "false");
  act(() => input.focus());
  expect(input).toHaveValue("");
  expect(screen.getByRole("listbox", {name: "Categorías disponibles"}).id).toBe(input.getAttribute("aria-controls"));
  expect(active(input)).toBe(screen.getByRole("option", {selected: true}));
  fireEvent.keyDown(input, {key: "ArrowDown"});
  expect(active(input)).toHaveTextContent("Café");
  fireEvent.change(input, {target: {value: "  CA  "}});
  expect(screen.queryByRole("option", {name: "Sin categoría"})).toBeNull();
  expect(active(input)).toHaveTextContent("Casa");
  fireEvent.keyDown(input, {key: "Enter"});
  expect(onChange).toHaveBeenLastCalledWith("0");
  expect(input).toHaveAttribute("aria-expanded", "false");
  expect(input).toHaveValue("Café");
  fireEvent.change(input, {target: {value: "zzz"}});
  expect(active(input)).toBeNull();
  expect(screen.getByText("No hay coincidencias")).toBeVisible();
  expect(fireEvent.keyDown(input, {key: "Enter"})).toBe(false);
  expect(onChange).toHaveBeenCalledOnce();
  fireEvent.change(input, {target: {value: " "}});
  const empty = screen.getByRole("option", {name: "Sin categoría"});
  expect(fireEvent.pointerDown(empty)).toBe(false);
  fireEvent.click(empty);
  expect(onChange).toHaveBeenLastCalledWith("");
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, {key: "ArrowUp"});
  fireEvent.keyDown(input, {key: "Escape"});
  expect(input).toHaveAttribute("aria-expanded", "false");
  expect(onCancel).toHaveBeenCalledExactlyOnceWith(true);
});

it("does not offer an empty choice when a category is required for a batch", () => {
  const onChange = vi.fn();
  render(<CategoryCombobox categories={[{id: 5, label: "Viajes"}]} allowUncategorized={false}
    value="" ariaLabel="Categoría requerida" onChange={onChange} />);
  const input = screen.getByRole("combobox", {name: "Categoría requerida"});
  expect(input).toHaveValue("");
  act(() => input.focus());
  expect(screen.queryByRole("option", {name: "Sin categoría"})).toBeNull();
  expect(active(input)).toBeNull();
  fireEvent.keyDown(input, {key: "Enter"});
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(input, {key: "ArrowDown"});
  fireEvent.keyDown(input, {key: "Enter"});
  expect(onChange).toHaveBeenCalledWith("5");
});

it("opens an inline choice focused, navigates without a selection and distinguishes Escape from blur", () => {
  const options = [{id: "a", label: "Una"}, {id: "b", label: "Otra"}];
  const onCancel = vi.fn();
  const onChange = vi.fn();
  render(<ReviewInlineChoice ariaLabel="Cuenta" placeholder="Buscar" options={options} value="x"
    ariaInvalid ariaDescribedBy="error" onChange={onChange} onCancel={onCancel} />);
  const input = screen.getByRole("combobox", {name: "Cuenta"});
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(input).toHaveAttribute("aria-describedby", "error");
  expect(screen.getByRole("listbox", {name: "Cuenta disponibles"})).toBeVisible();
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(active(input)).toBeNull();
  expect(fireEvent.keyDown(input, {key: "Enter"})).toBe(true);
  fireEvent.keyDown(input, {key: "ArrowUp"});
  expect(active(input)).toHaveTextContent("Otra");
  fireEvent.keyDown(input, {key: "ArrowUp"});
  fireEvent.keyDown(input, {key: "ArrowUp"});
  expect(active(input)).toHaveTextContent("Una");
  fireEvent.keyDown(input, {key: "Enter"});
  expect(onChange).toHaveBeenCalledExactlyOnceWith("a");
  expect(input).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(input, {key: "Escape"});
  expect(onCancel).toHaveBeenCalledExactlyOnceWith(true);
  vi.useFakeTimers();
  try {
    act(() => { input.blur(); input.focus(); vi.runAllTimers(); });
    expect(onCancel).toHaveBeenCalledOnce();
    act(() => { input.blur(); vi.runAllTimers(); });
    expect(onCancel).toHaveBeenLastCalledWith(false);
  } finally {
    vi.useRealTimers();
  }
});

it("tracks the active option by ID when choices reorder and follows a new controlled selection", () => {
  const options = [{id: "a", label: "Alfa"}, {id: "b", label: "Beta"}, {id: "c", label: "Gamma"}];
  const props = {ariaLabel: "Cuenta", placeholder: "Buscar", onChange: vi.fn(), onCancel: vi.fn()};
  const {rerender} = render(<ReviewInlineChoice {...props} options={options} value="a" />);
  const input = screen.getByRole("combobox");
  fireEvent.keyDown(input, {key: "ArrowDown"});
  expect(active(input)).toHaveTextContent("Beta");
  rerender(<ReviewInlineChoice {...props} options={[options[1], options[2], options[0]]} value="a" />);
  expect(active(input)).toHaveTextContent("Beta");
  fireEvent.keyDown(input, {key: "Enter"});
  expect(props.onChange).toHaveBeenCalledExactlyOnceWith("b");
  rerender(<ReviewInlineChoice {...props} options={options} value="c" />);
  expect(active(input)).toHaveTextContent("Gamma");
  rerender(<ReviewInlineChoice {...props} options={[]} value="c" />);
  expect(active(input)).toBeNull();
  expect(input).not.toHaveAttribute("aria-activedescendant");
});

it("leaves composition keys to the input and starts at the boundary when reopening with arrows", () => {
  const categories = [{id: 5, label: "Azul"}, {id: 8, label: "Rojo"}];
  const onChange = vi.fn();
  const onCancel = vi.fn();
  render(<CategoryCombobox categories={categories} value="5" onChange={onChange} onCancel={onCancel} />);
  const input = screen.getByRole("combobox");
  act(() => input.focus());
  for (const key of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) {
    expect(fireEvent.keyDown(input, {key, isComposing: true})).toBe(true);
  }
  expect(active(input)).toHaveTextContent("Azul");
  expect(onChange).not.toHaveBeenCalled();
  expect(onCancel).not.toHaveBeenCalled();
  fireEvent.keyDown(input, {key: "Escape"});
  fireEvent.keyDown(input, {key: "ArrowDown"});
  expect(active(input)).toHaveTextContent("Sin categoría");
  fireEvent.keyDown(input, {key: "Escape"});
  fireEvent.keyDown(input, {key: "ArrowUp"});
  expect(active(input)).toHaveTextContent("Rojo");
});
