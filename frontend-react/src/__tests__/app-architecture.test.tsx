import {act, cleanup, fireEvent, render, renderHook, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {useAppNavigation} from "../app/hooks/useAppNavigation";
import {useMoreSheet} from "../app/hooks/useMoreSheet";
import {useOfflineStatus} from "../app/hooks/useOfflineStatus";
import {useUnhandledAppError} from "../app/hooks/useUnhandledAppError";
import {sectionDefinitions} from "../app/sections";
import type {AppNavigationState, SectionRuntime} from "../app/contracts";
import type {AppBootstrapController} from "../app/hooks/useAppBootstrap";
import {AppContent} from "../app/shell/AppContent";
import {AppHeader} from "../app/shell/AppHeader";
import {DesktopRail} from "../app/shell/DesktopRail";
import {MoreSheet} from "../app/shell/MoreSheet";

describe("app architecture", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps retained screens out of other tabs' filter updates and still masks their data", () => {
    const tx = vi.spyOn(sectionDefinitions.find(({id}) => id === "transactions")!, "render").mockReturnValue(<p>Movimientos</p>);
    const review = vi.spyOn(sectionDefinitions.find(({id}) => id === "review")!, "render").mockReturnValue(<p>Revisión</p>);
    const data = {} as SectionRuntime["bootstrap"];
    const bootstrapState = {bootstrap: data} as AppBootstrapController;
    const runtime = {
      activeTab: "transactions", bootstrap: data, cachedTabs: ["transactions", "review"],
      routeKey: "/?tab=transactions", cachedRoutes: {review: "/?tab=review"}, privacyMode: false,
    } as unknown as SectionRuntime;
    const page = (props: SectionRuntime) => <AppContent runtime={props} bootstrapState={bootstrapState} />;
    const {rerender} = render(page(runtime));
    const query = "/?tab=transactions&q=pan";
    const next = {...runtime, routeKey: query, cachedRoutes: {...runtime.cachedRoutes, transactions: query}};
    rerender(page(next));
    expect(tx).toHaveBeenCalledTimes(2);
    expect(tx).toHaveBeenLastCalledWith(expect.objectContaining({routeKey: query, isActive: true}));
    expect(review).toHaveBeenCalledOnce();
    rerender(page({...next, privacyMode: true}));
    expect(review).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenLastCalledWith(expect.objectContaining({routeKey: "/?tab=review", isActive: false, privacyMode: true}));
  });

  it("registers sections, applies deep links on bootstrap ready, tracks offline/cache state, locks More sheet, and reports unhandled rejections", async () => {
    expect(sectionDefinitions.map(({id, navigationGroup, action}) => ({id, navigationGroup, action: action.label}))).toEqual([
      {id: "dashboard", navigationGroup: "primary", action: "Añadir movimiento"},
      {id: "transactions", navigationGroup: "primary", action: "Añadir movimiento"},
      {id: "review", navigationGroup: "primary", action: "Importar CSV"},
      {id: "planning", navigationGroup: "secondary", action: "Añadir al plan"},
      {id: "accounts", navigationGroup: "secondary", action: "Actualizar cuentas"},
      {id: "statistics", navigationGroup: "primary", action: "Ver movimientos"},
      {id: "settings", navigationGroup: "secondary", action: "Añadir movimiento"},
    ]);

    const runtime = {
      openNewMovement: vi.fn(),
      navigate: vi.fn(),
      reload: vi.fn(async () => undefined),
    } as unknown as SectionRuntime;
    await sectionDefinitions[0].action.onClick(runtime);
    expect(runtime.openNewMovement).toHaveBeenCalledOnce();
    expect(runtime.reload).not.toHaveBeenCalled();
    await sectionDefinitions[2].action.onClick(runtime);
    expect(runtime.navigate).toHaveBeenCalledWith("review", {search: new URLSearchParams("focus=csv-import")});
    expect(runtime.reload).not.toHaveBeenCalled();
    await sectionDefinitions[4].action.onClick(runtime);
    expect(runtime.reload).toHaveBeenCalledOnce();
    await sectionDefinitions[5].action.onClick(runtime);
    expect(runtime.openNewMovement).toHaveBeenCalledOnce();
    expect(runtime.reload).toHaveBeenCalledOnce();
    expect(runtime.navigate).toHaveBeenCalledWith("transactions");

    window.history.replaceState({}, "", "/?tab=settings&action=new-expense&focus=bank");
    const onNavigate = vi.fn();
    const onOpenNewMovement = vi.fn();
    const navHook = renderHook(({ready}) => useAppNavigation({ready, onNavigate, onOpenNewMovement}), {initialProps: {ready: false}});
    expect(navHook.result.current.activeTab).toBe("settings");
    expect(onOpenNewMovement).not.toHaveBeenCalled();
    navHook.rerender({ready: true});
    await waitFor(() => expect(navHook.result.current.activeTab).toBe("review"));
    expect(navHook.result.current.newMovementToken).toBe(1);
    expect(onOpenNewMovement).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get("tab")).toBe("review");
    navHook.unmount();

    const offlineHook = renderHook(() => useOfflineStatus());
    act(() => window.dispatchEvent(new CustomEvent("miscuentas:offline-cache", {detail: {cachedAt: "2026-07-13T10:00:00Z"}})));
    expect(offlineHook.result.current.message).toContain("Sin conexión. Mostrando datos guardados del");
    act(() => window.dispatchEvent(new Event("online")));
    expect(offlineHook.result.current.message).toBe("");
    act(() => window.dispatchEvent(new Event("offline")));
    expect(offlineHook.result.current.message).toContain("Puedes consultar los datos recientes de esta pestaña");
    offlineHook.unmount();

    const trigger = document.createElement("button");
    const sheet = document.createElement("aside");
    sheet.append(document.createElement("button"));
    document.body.append(trigger, sheet);
    const moreHook = renderHook(() => useMoreSheet());
    moreHook.result.current.triggerRef.current = trigger;
    moreHook.result.current.sheetRef.current = sheet;
    act(() => moreHook.result.current.toggle());
    expect(document.body.style.position).toBe("fixed");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"})));
    await waitFor(() => expect(moreHook.result.current.open).toBe(false));
    expect(document.body.style.position).toBe("");
    expect(document.activeElement).toBe(trigger);
    moreHook.unmount();
    trigger.remove();
    sheet.remove();

    const reportError = vi.fn();
    const errorHook = renderHook(() => useUnhandledAppError(reportError));
    const event = new Event("unhandledrejection", {cancelable: true}) as PromiseRejectionEvent;
    Object.defineProperty(event, "reason", {value: new Error("Operación fallida")});
    act(() => window.dispatchEvent(event));
    expect(reportError).toHaveBeenCalledWith("Operación fallida");
    expect(event.defaultPrevented).toBe(true);
    errorHook.unmount();
  });

  it("offers the amount action in the desktop rail and mobile MoreSheet, keeping AppHeader clear", () => {
    const close = vi.fn();
    const togglePrivacyMode = vi.fn();
    const navigation = {
      activeTab: "dashboard",
      navigate: vi.fn(),
      openNewMovement: vi.fn(),
      openTransactionIntent: vi.fn(),
      preload: vi.fn(),
      cachedTabs: ["dashboard"],
      routeKey: "/",
      cachedRoutes: {},
      newMovementToken: 0,
    } as unknown as AppNavigationState;
    const pwaUpdate = {updateAvailable: false, applying: false, hasDirtyForm: false, hint: "app.pwaDirtyHint" as const, applyUpdate: vi.fn()};
    const openCommandPalette = vi.fn();
    render(<>
      <DesktopRail
        navigation={navigation}
        pendingReviews={0}
        offlineMessage=""
        pwaUpdate={pwaUpdate}
        collapsed={false}
        toggleCollapsed={vi.fn()}
        openCommandPalette={openCommandPalette}
        privacyMode={false}
        privacyPending={false}
        togglePrivacyMode={togglePrivacyMode}
        onLogout={vi.fn()}
      />
      <AppHeader
        activeLabel="Resumen"
        navigation={navigation}
        sectionAction={null}
        offlineMessage=""
        appError=""
        pwaUpdate={pwaUpdate}
        openCommandPalette={openCommandPalette}
      />
      <MoreSheet
        pwaUpdate={pwaUpdate}
        more={{open: true, close, toggle: vi.fn(), sheetRef: {current: null}, triggerRef: {current: null}}}
        navigation={navigation}
        sectionAction={null}
        privacyMode={false}
        togglePrivacyMode={togglePrivacyMode}
        onLogout={vi.fn()}
      />
    </>);
    const privacy = {name: "Ocultar importes"};
    const search = within(screen.getByRole("complementary")).getByRole("button", {name: "Buscar y ejecutar"});
    expect(search).toHaveAttribute("aria-keyshortcuts", "Control+k Meta+k");
    expect(search.querySelector("kbd")).toHaveTextContent("Ctrl+K");
    fireEvent.click(search);
    expect(openCommandPalette).toHaveBeenCalledOnce();
    expect(within(screen.getByRole("banner")).queryByRole("button", privacy)).toBeNull();
    const railButton = within(screen.getByRole("complementary")).getByRole("button", privacy);
    expect(railButton).toHaveAccessibleDescription("Importes visibles");
    expect(railButton).not.toHaveAttribute("aria-pressed");
    fireEvent.click(railButton);
    expect(togglePrivacyMode).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    const privacyButton = within(screen.getByRole("dialog", {name: "Más secciones"})).getByRole("button", privacy);
    expect(privacyButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(privacyButton);
    expect(close).toHaveBeenCalledOnce();
    expect(togglePrivacyMode).toHaveBeenCalledTimes(2);
  });
});
