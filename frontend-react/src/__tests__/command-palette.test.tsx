import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {useState} from "react";
import {navigateRoute} from "../shared/lib/navigation";
import {Search} from "lucide-react";
import {CommandPalette} from "../app/shell/CommandPalette";
import {commandSearchApi} from "../app/commandSearchApi";
import type {SectionDefinition} from "../app/contracts";

vi.mock("../app/commandSearchApi", () => ({commandSearchApi: {search: vi.fn()}}));

const sections: SectionDefinition[] = [{
  id: "transactions",
  label: "Movimientos",
  Icon: Search,
  navigationGroup: "primary",
  action: {label: "Añadir movimiento", Icon: Search, onClick: () => undefined},
  render: () => null,
}];

const renderPalette = (open = true, extra?: {privacyMode?: boolean; togglePrivacyMode?: () => void}) => {
  const onClose = vi.fn();
  const onOpen = vi.fn();
  const onNavigate = vi.fn();
  const onOpenHref = vi.fn();
  function Palette() {
    const [visible, setVisible] = useState(open);
    return <CommandPalette
      open={visible}
      onOpen={() => {onOpen(); setVisible(true);}}
      onClose={() => {onClose(); setVisible(false);}}
      sections={sections}
      runtime={{activeTab: "dashboard", navigate: onNavigate, openNewMovement: vi.fn(), openPlanningComposer: vi.fn(), openTransactionIntent: vi.fn(), reload: vi.fn(async () => undefined)}}
      onOpenHref={onOpenHref}
      privacyMode={extra?.privacyMode}
      togglePrivacyMode={extra?.togglePrivacyMode}
    />;
  }
  const {unmount} = render(<Palette />);
  return {onClose, onOpen, onNavigate, onOpenHref, unmount};
};

function resetScenario() {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.clearAllMocks();
}

afterEach(resetScenario);

describe("CommandPalette", () => {
  it.each(["native", "aria"])("leaves shortcuts with the active %s dialog until it closes", kind => {
    const palette = renderPalette(false);
    const sheet = render(kind === "native"
      ? <dialog open><input defaultValue="Borrador" /></dialog>
      : <div role="dialog" aria-modal="true"><input defaultValue="Borrador" /></div>);
    const draft = screen.getByDisplayValue("Borrador");
    draft.focus();
    for (const modifier of [{ctrlKey: true}, {metaKey: true}]) {
      expect(fireEvent.keyDown(draft, {key: "k", ...modifier})).toBe(false);
      expect(draft).toHaveFocus();
      expect(draft).toHaveValue("Borrador");
      expect(palette.onOpen).not.toHaveBeenCalled();
    }
    sheet.unmount();
    expect(fireEvent.keyDown(window, {key: "k", metaKey: true, isComposing: true})).toBe(true);
    expect(palette.onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(window, {key: "k", metaKey: true});
    expect(screen.getByRole("searchbox")).toHaveFocus();
  });

  it.each([{isComposing: true}, {keyCode: 229}])("leaves keyboard commands to the IME during composition (%j)", (composition) => {
    const palette = renderPalette();
    const input = screen.getByRole("searchbox");
    const first = screen.getAllByRole("option")[0];
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      expect(fireEvent.keyDown(input, {key, ...composition})).toBe(true);
    }
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(palette.onClose).not.toHaveBeenCalled();
    expect(palette.onNavigate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, {key: "Enter"});
    expect(palette.onNavigate).toHaveBeenCalledWith("transactions");
  });

  it("finds secondary actions without adding them to the initial menu", () => {
    const togglePrivacyMode = vi.fn();
    const {onNavigate} = renderPalette(true, {privacyMode: false, togglePrivacyMode});
    expect(screen.queryByText("Aplicar regla a pendientes")).toBeNull();
    expect(screen.queryByText("Ocultar importes")).toBeNull();
    const input = screen.getByPlaceholderText("Buscar movimientos, cuentas, categorías…");
    fireEvent.change(input, {target: {value: "privacidad"}});
    fireEvent.click(screen.getByText("Ocultar importes"));
    expect(togglePrivacyMode).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();

    resetScenario();
    const next = renderPalette();
    const nextInput = screen.getByPlaceholderText("Buscar movimientos, cuentas, categorías…");
    fireEvent.change(nextInput, {target: {value: "categorias"}});
    expect(screen.getByText("Categorías")).toBeVisible();
    fireEvent.change(nextInput, {target: {value: "Reglas"}});
    fireEvent.click(screen.getByText("Aplicar regla a pendientes"));
    expect(next.onNavigate).toHaveBeenCalledWith("review", {search: new URLSearchParams("focus=review-rules")});
  });

  it("opens on Ctrl+K, traps Tab focus with opener restore on Escape, and searches/opens canonical movement links", async () => {
    const closed = renderPalette(false);
    fireEvent.keyDown(window, {key: "k", ctrlKey: true});
    expect(closed.onOpen).toHaveBeenCalledOnce();

    resetScenario();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const focused = renderPalette();
    let input = screen.getByPlaceholderText("Buscar movimientos, cuentas, categorías…");
    const options = screen.getAllByRole("option");
    const lastOption = options[options.length - 1];
    expect(input).toHaveFocus();
    act(() => lastOption.focus());
    expect(lastOption).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document, {key: "Tab"});
    expect(input).toHaveFocus();
    fireEvent.keyDown(document, {key: "Tab", shiftKey: true});
    expect(lastOption).toHaveFocus();
    fireEvent.keyDown(document, {key: "Escape"});
    expect(focused.onClose).toHaveBeenCalledOnce();
    expect(opener).toHaveFocus();
    focused.unmount();
    opener.remove();

    resetScenario();
    vi.mocked(commandSearchApi.search).mockResolvedValue({
      query: "super",
      groups: [{id: "transactions", label: "Movimientos", items: [{id: "transaction:3", title: "Supermercado", detail: "Hoy · Cuenta diaria", href: "/?tab=transactions&q=Supermercado"}]}],
    });
    const searched = renderPalette();
    input = screen.getByPlaceholderText("Buscar movimientos, cuentas, categorías…");
    fireEvent.change(input, {target: {value: "super"}});
    await waitFor(() => expect(commandSearchApi.search).toHaveBeenCalledWith("super", expect.any(AbortSignal)));
    fireEvent.click(await screen.findByRole("option", {name: /Supermercado/}));
    expect(searched.onClose).toHaveBeenCalledOnce();
    expect(searched.onOpenHref).toHaveBeenCalledWith("/?tab=transactions&q=Supermercado");
  });

  it("keeps a unique active option when the same command is both recent and frequent", () => {
    localStorage.setItem("app.command-palette.recent", JSON.stringify(["section:transactions"]));
    const {onNavigate} = renderPalette();
    const search = screen.getByRole("searchbox");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(new Set(options.map(({id}) => id)).size).toBe(3);
    expect(screen.getAllByRole("option", {selected: true})).toEqual([options[0]]);
    fireEvent.keyDown(search, {key: "ArrowDown"});
    expect(search).toHaveAttribute("aria-activedescendant", options[1].id);
    expect(screen.getAllByRole("option", {selected: true})).toEqual([options[1]]);
    fireEvent.keyDown(search, {key: "Enter"});
    expect(onNavigate).toHaveBeenCalledWith("transactions");
  });

  it("never runs an old option while a different search is waiting for debounce", () => {
    const {onNavigate, onClose} = renderPalette();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, {target: {value: "consulta nueva"}});
    fireEvent.keyDown(search, {key: "Enter"});
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(search).not.toHaveAttribute("aria-activedescendant");
  });

  it("keeps the selected local action when remote results arrive before Enter", async () => {
    let reply!: () => void;
    vi.mocked(commandSearchApi.search).mockImplementationOnce(() => new Promise(resolve => {
      reply = () => resolve({query: "movim", groups: [{id: "transactions", label: "Movimientos", items: [
        {id: "transaction:8", title: "Movimiento de prueba", detail: "Hoy", href: "/?tab=transactions&q=movim"},
      ]}]});
    }));
    const {onClose, onNavigate, onOpenHref} = renderPalette();
    const input = screen.getByRole("searchbox", {name: "Buscar en toda la app"});
    fireEvent.change(input, {target: {value: "movim"}});
    await waitFor(() => expect(commandSearchApi.search).toHaveBeenCalledOnce());
    fireEvent.keyDown(input, {key: "ArrowDown"});
    const choice = screen.getByRole("option", {name: /Añadir movimiento/});
    expect(choice).toHaveAttribute("aria-selected", "true");
    await act(async () => reply());
    expect(screen.getByRole("option", {name: /Movimiento de prueba/})).toBeVisible();
    expect(input).toHaveAttribute("aria-activedescendant", choice.id);
    expect(choice).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, {key: "Enter"});
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onOpenHref).not.toHaveBeenCalled();
  });

  it("restores each search across repeated category URLs without putting text in browser history", async () => {
    const {onOpenHref} = renderPalette(false);
    onOpenHref.mockImplementation(() => navigateRoute({tab: "settings", search: new URLSearchParams("category=21")}));
    const entry = () => ({href: location.href, state: window.history.state});
    function restore({href, state}: ReturnType<typeof entry>) {
      window.history.replaceState(state, "", href);
      fireEvent.popState(window, {state});
    }
    const source = entry();
    async function select(query: string) {
      vi.mocked(commandSearchApi.search).mockResolvedValue({
        query,
        groups: [{id: "categories", label: "Categorías", items: [
          {id: "category:21", title: "Comida", detail: "Categoría", href: "/?tab=settings&category=21"},
        ]}],
      });
      fireEvent.keyDown(window, {key: "k", ctrlKey: true});
      fireEvent.change(screen.getByRole("searchbox"), {target: {value: query}});
      fireEvent.click(await screen.findByRole("option", {name: /Comida/}));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(JSON.stringify(entry())).not.toContain(query);
      return entry();
    }
    const first = await select("alimentos");
    const second = await select("restaurante");
    expect(first.href).toBe(second.href);
    expect(first.state).not.toEqual(second.state);
    restore(first);
    expect(screen.getByRole("searchbox")).toHaveValue("restaurante");
    restore(source);
    expect(screen.getByRole("searchbox")).toHaveValue("alimentos");
    expect(screen.getByRole("searchbox")).toHaveFocus();
    restore(second);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ignores an earlier search failure after newer results arrived", async () => {
    let fail!: (error: Error) => void;
    vi.mocked(commandSearchApi.search)
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce({
        query: "café",
        groups: [{id: "transactions", label: "Movimientos", items: [
          {id: "transaction:7", title: "Cafetería", detail: "Hoy", href: "/?tab=transactions&q=café"},
        ]}],
      });
    renderPalette();
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, {target: {value: "antigua"}});
    await waitFor(() => expect(commandSearchApi.search).toHaveBeenCalledWith("antigua", expect.any(AbortSignal)));
    fireEvent.change(input, {target: {value: "café"}});
    expect(await screen.findByRole("option", {name: /Cafetería/})).toBeVisible();
    expect(vi.mocked(commandSearchApi.search).mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => fail(new Error("old request")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("option", {name: /Cafetería/})).toBeVisible();
  });
});
