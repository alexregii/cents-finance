import {deferred, expectPendingButton} from "../test-fixtures/async";
import {createAccountAndCategory} from "../test-fixtures/catalog";
import {act, cleanup, fireEvent, render, renderHook, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ApiError, clearSession} from "../shared/api/client";
import {AdvancedCatalog} from "../features/settings/AdvancedCatalog";
import {AutomationsView} from "../features/settings/AutomationsView";
import {RuleSettingsPanels} from "../features/settings/CategorySettingsPanels";
import {CategoryEditor, useCategoryEditor} from "../features/settings/CategoryEditor";
import {CsvProfilesPanel} from "../features/settings/CsvProfilesPanel";
import {useSettingsCategories} from "../features/settings/useSettingsCategories";
import {SettingsView} from "../features/settings/SettingsView";
import type {CategoryRule, CategoryRuleApplication} from "../features/settings/types";
import type {Connection} from "../shared/model/accounts";
import type {Category} from "../shared/model/categories";
import type {ImportPayload} from "../shared/model/imports";
import type {AppPreferences} from "../shared/lib/appPreferences";
import {setPrivacyMode} from "../format";
import {setLocale} from "../shared/i18n/locale";
import {storeCategoryRuleDraftHandoff} from "../shared/lib/categoryRuleDraftHandoff";

const apiMock = vi.hoisted(() => ({
  applyCategoryRule: vi.fn(),
  automation: vi.fn(),
  categories: vi.fn(),
  previewCategoryMerge: vi.fn(),
  mergeCategories: vi.fn(),
  undoCategoryMerge: vi.fn(),
  categoryDuplicates: vi.fn(),
  categoryOrder: vi.fn(),
  categoryRules: vi.fn(),
  categoryRuleConflicts: vi.fn(),
  categoryRuleApplications: vi.fn(),
  categoryUnused: vi.fn(),
  createCategory: vi.fn(),
  createCategoryRule: vi.fn(),
  createImportProfile: vi.fn(),
  deactivateCategory: vi.fn(),
  deleteCategoryRule: vi.fn(),
  deletePasskey: vi.fn(),
  imports: vi.fn(),
  mcpClients: vi.fn(),
  mcpIssue: vi.fn(),
  mcpRevoke: vi.fn(),
  passkeyRegisterFinish: vi.fn(),
  passkeyRegisterStart: vi.fn(),
  passkeys: vi.fn(),
  previewCategoryRule: vi.fn(),
  previewDeactivateCategory: vi.fn(),
  recovery: vi.fn(),
  runtimeHealth: vi.fn(),
  updateCategory: vi.fn(),
  updateCategoryRule: vi.fn(),
  undoCategoryRule: vi.fn(),
}));

vi.mock("../features/settings/api", () => ({settingsApi: apiMock}));
vi.mock("../shared/api/imports", () => ({importsApi: apiMock}));

afterEach(() => {
  cleanup();
  setPrivacyMode(false);
  vi.unstubAllGlobals();
});

const bankConnection: Connection = {
  id: 8,
  bank_name: "Banco principal",
  bank_country: "ES",
  status: "authorized",
  status_display: "Autorizada",
  sync_status: "idle",
  sync_status_display: "Sincronizada",
  sync_started_at: "",
  sync_started_at_display: "",
  last_synced_at: "2026-10-20T10:00:00Z",
  last_synced_at_display: "20/10/2026 10:00",
  last_error: "",
  authorized_until: "",
  accounts: [],
};

const {account, category: baseCategory} = createAccountAndCategory();
const category: Category = {...baseCategory, transaction_count: 4, child_count: 0};

const secondCategory: Category = {...category, id: 4, name: "Hogar", display_name: "Hogar", sort_order: 2};

const rule: CategoryRule = {
  id: 3,
  description: "Supermercado",
  kind: "expense",
  category,
  active: true,
  updated_at: "2026-07-01T00:00:00Z",
  priority: 1,
  match_mode: "contains",
  account: null,
  amount_min: null,
  amount_max: null,
  last_tested_at: "",
  last_test_result: {},
  application_count: 0,
};

const imports: ImportPayload = {
  profiles: [],
  default_profile_id: 0,
  batches: [],
  accounts: [account],
};

const csvProfile: ImportPayload["profiles"][number] = {
  id: 5,
  name: "Extracto de pruebas",
  delimiter: ",",
  date_format: "%Y-%m-%d",
  date_column: "date",
  description_column: "description",
  amount_column: "amount",
  category_column: "category",
  subcategory_column: "subcategory",
};

function resetBaseMocks() {
  cleanup();
  vi.resetAllMocks();
  setPrivacyMode(false);
  apiMock.categoryRuleApplications.mockResolvedValue({applications: [], next_offset: null});
}

function resetSettingsScenario(url = "/?tab=settings") {
  resetBaseMocks();
  window.history.replaceState({}, "", url);
  apiMock.categories.mockResolvedValue({categories: [category], roots: [{...category, children: []}]});
  apiMock.categoryRules.mockResolvedValue({rules: [rule]});
  apiMock.categoryRuleConflicts.mockResolvedValue({conflicts: []});
  apiMock.imports.mockResolvedValue(imports);
  apiMock.mcpClients.mockResolvedValue({clients: []});
  apiMock.passkeys.mockResolvedValue({enabled: true, encrypted: true, keys: []});
  apiMock.runtimeHealth.mockResolvedValue({status: "ok", date: "2026-10-21"});
  apiMock.recovery.mockResolvedValue({
    ok: true,
    latest_backup: null,
    backup_status: {
      worker: "healthy",
      schedule: "missing",
      heartbeat_at: "2026-10-21T10:00:00Z",
      last_failure_at: null,
      last_success_at: null,
    },
    restore: {available: true, status: null},
  });
}

function resetCatalogScenario() {
  resetBaseMocks();
  window.history.replaceState({}, "", "/?tab=settings");
  apiMock.updateCategory.mockResolvedValue({ok: true, category});
  apiMock.previewDeactivateCategory.mockResolvedValue({
    ok: true,
    impact: {transactions: 4, budgets: 1, rules: 1, imports: 0},
  });
  apiMock.deactivateCategory.mockResolvedValue({ok: true, category: {...category, active: false}});
  apiMock.previewCategoryRule.mockResolvedValue({ok: true, result: {impact_version: "a".repeat(64), transactions: 1, bank_rows: 1, csv_rows: 1, total: 3, changes: 2, already_categorized: 1, examples: [{description: "Supermercado", amount: ""}]}});
  apiMock.applyCategoryRule.mockResolvedValue({ok: true, result: {application_id: 7, transactions: 1, bank_rows: 1, csv_rows: 1, total: 3}});
  apiMock.undoCategoryRule.mockResolvedValue({ok: true, partial: false});
}

function resetAutomationsScenario(url = "/") {
  resetBaseMocks();
  sessionStorage.removeItem("mis-cuentas:settings:category-rule-drafts");
  window.history.replaceState({}, "", url);
  apiMock.categoryRules.mockResolvedValue({rules: [rule]});
  apiMock.categoryRuleConflicts.mockResolvedValue({conflicts: [{rule_a: rule, rule_b: {...rule, id: 5, description: "Mercado", priority: 2}, reason: "Condiciones solapadas."}]});
}

function selectCategoryFilter(name: string) {
  const toggle = screen.getByRole("button", {name: "Filtros de categorías"});
  fireEvent.click(toggle);
  const filters = within(screen.getByRole("dialog", {name: "Filtros de categorías"}));
  fireEvent.click(filters.getByRole("button", {name}));
  fireEvent.click(filters.getByRole("button", {name: /^Ver \d+ categoría/}));
  expect(toggle).toHaveFocus();
}

describe("SettingsView", () => {
  it("recovers from a missing profiles payload and keeps technical failures out of the notice", async () => {
    resetSettingsScenario("/?tab=settings&settings_section=imports");
    apiMock.imports.mockResolvedValueOnce(null).mockRejectedValueOnce(new TypeError("NetworkError"));
    render(<SettingsView />);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await screen.findByRole("alert")).toHaveTextContent("No se pudieron cargar los perfiles CSV.");
      fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    }
    await waitFor(() => expect(screen.getByRole("button", {name: /Nuevo perfil/i})).toHaveFocus());
    expect(apiMock.imports).toHaveBeenCalledTimes(3);
  });

  beforeEach(() => {
    resetSettingsScenario();
  });

  it("distinguishes runtime health from bank freshness", async () => {
    const rawProviderError = "Bearer SECRET_TOKEN from provider.internal";
    render(<SettingsView connections={[{...bankConnection, last_error: rawProviderError}]} />);
    fireEvent.click(screen.getByRole("button", {name: /Datos y copias/}));
    expect(await screen.findByText("Disponible")).toBeInTheDocument();
    expect(screen.getByText("Conexión con Cents")).toBeInTheDocument();
    expect(screen.getByText("Estado de la sincronización bancaria")).toBeInTheDocument();
    expect(screen.getByText("Una conexión requiere revisión")).toBeInTheDocument();
    expect(screen.getByText(/Última sincronización completada: 20\/10\/2026 10:00/)).toBeInTheDocument();
    expect(screen.queryByText(rawProviderError)).not.toBeInTheDocument();

    resetSettingsScenario();
    apiMock.runtimeHealth.mockRejectedValueOnce(new Error(rawProviderError));
    render(<SettingsView connections={[bankConnection]} />);
    fireEvent.click(screen.getByRole("button", {name: /Datos y copias/}));
    expect(await screen.findByText("No se pudo comprobar")).toBeInTheDocument();
    expect(screen.getByText("20/10/2026 10:00")).toBeInTheDocument();
    expect(screen.queryByText(rawProviderError)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar comprobación"}));
    expect(await screen.findByText("Disponible")).toBeInTheDocument();
  });

  it("keeps a health retry focused and reads the latest completed sync from active connections", async () => {
    let finish!: (value: {status: string}) => void;
    apiMock.runtimeHealth.mockRejectedValueOnce(new Error("Unavailable"))
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const connections = [
      {...bankConnection, id: 2, last_synced_at: "invalid", last_synced_at_display: "Fecha inválida"},
      {...bankConnection, id: 3, last_synced_at: "2026-10-19T10:00:00Z", last_synced_at_display: "Anterior"},
      bankConnection,
      {...bankConnection, id: 4, status: "disconnected", last_synced_at: "2026-10-22T10:00:00Z", last_synced_at_display: "Desconectada"},
    ];
    render(<SettingsView connections={connections} routeKey="http://localhost/?settings_section=data" />);
    const retry = await screen.findByRole("button", {name: "Reintentar comprobación"});
    expect(screen.getByText("20/10/2026 10:00")).toBeVisible();
    const status = retry.closest('[role="status"]');
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(apiMock.runtimeHealth).toHaveBeenCalledTimes(2);
    await act(async () => finish({status: "ok"}));
    expect(status).toHaveFocus();
    expect(status).toHaveTextContent("Disponible");
    expect(retry).not.toBeInTheDocument();
  });

  it("retries rejected preferences without claiming the change was applied for the session", async () => {
    const preferences: AppPreferences = {theme: "mineral", privacyMode: false};
    const onChange = vi.fn().mockRejectedValueOnce(new Error("Detalle interno"))
      .mockResolvedValueOnce({persisted: true, preferences: {...preferences, privacyMode: true}});
    render(<SettingsView globalPreferences={{savedPreferences: preferences, preferences, onChange}} routeKey="http://localhost/?settings_section=general" />);
    const hide = screen.getByRole("switch", {name: "Ocultar importes"});
    fireEvent.click(hide);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudieron actualizar las preferencias. Inténtalo otra vez.");
    expect(screen.queryByText("Detalle interno")).not.toBeInTheDocument();
    expect(hide).toHaveFocus();
    expect(hide).toHaveAttribute("aria-checked", "false");
    fireEvent.click(hide);
    expect(await screen.findByRole("status")).toHaveTextContent("Preferencias guardadas en este dispositivo.");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("loads imports only on opening and keeps quick controls and credits on the index", async () => {
    const preferences: AppPreferences = {theme: "mineral", privacyMode: false};
    render(<SettingsView categories={[category]} globalPreferences={{savedPreferences: preferences, preferences, onChange: vi.fn(() => ({preferences, persisted: true}))}} />);
    expect(await screen.findByRole("heading", {name: "Más ajustes"})).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /General/})).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Mineral Claro/})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Basalt Oscuro/})).toBeInTheDocument();
    expect(screen.getByRole("switch", {name: "Ocultar importes"})).toBeInTheDocument();
    expect(screen.getByRole("heading", {name: "Créditos"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Clasificación/})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Importación/})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Datos y copias/})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Seguridad/})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Asistentes de IA · MCP/})).toBeInTheDocument();
    expect(screen.queryByLabelText("Porcentaje")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Archivo CSV")).not.toBeInTheDocument();
    expect(apiMock.imports).not.toHaveBeenCalled();
    expect(apiMock.automation).not.toHaveBeenCalled();
    expect(apiMock.recovery).not.toHaveBeenCalled();
    expect(apiMock.passkeys).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: /Importación/}));
    expect(await screen.findByRole("button", {name: /Nuevo perfil/i})).toBeInTheDocument();
    await waitFor(() => expect(apiMock.imports).toHaveBeenCalledOnce());
    expect(screen.queryByLabelText("Archivo CSV")).not.toBeInTheDocument();
  });

  it("navigates settings, restores focus on return and retries failed imports", async () => {
    const navigateSettings = vi.fn();
    render(<SettingsView navigateSettings={navigateSettings} />);
    fireEvent.click(screen.getByRole("button", {name: /Importación/}));
    expect(navigateSettings.mock.calls[0][0].toString()).toBe("settings_section=imports");
    expect(navigateSettings.mock.calls[0][1]).toBe("push");
    const secondary = screen.getByRole("navigation", {name: "Secciones de ajustes"});
    fireEvent.click(within(secondary).getByRole("button", {name: /Datos y copias/}));
    expect(navigateSettings.mock.calls[1][0].toString()).toBe("settings_section=data");
    expect(navigateSettings.mock.calls[1][1]).toBe("replace");
    fireEvent.click(screen.getByRole("button", {name: "Volver a Ajustes"}));
    expect(navigateSettings.mock.calls[2][0].toString()).toBe("");
    expect(navigateSettings.mock.calls[2][1]).toBe("replace");
    expect(screen.getByRole("button", {name: /Datos y copias/})).toHaveFocus();

    resetSettingsScenario();
    apiMock.imports.mockRejectedValueOnce(new Error("Perfiles no disponibles"));
    render(<SettingsView />);
    expect(await screen.findByRole("heading", {name: "Más ajustes"})).toBeInTheDocument();
    expect(apiMock.imports).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: /Importación/}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Perfiles no disponibles");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByRole("button", {name: /Nuevo perfil/i})).toBeInTheDocument();
    expect(apiMock.imports).toHaveBeenCalledTimes(2);
  });

  it("resolves rule and category deep-links including inactive and missing IDs", async () => {
    resetSettingsScenario("/?tab=automations&settings_section=data&focus=new-rule&focus=rules&rule=3");
    render(<SettingsView categories={[category]} accounts={[account]} />);
    const description = await screen.findByLabelText("Texto a reconocer");
    expect(description).toHaveValue("Supermercado");
    expect(description).toHaveFocus();
    expect(screen.queryByRole("heading", {name: "Datos y copias"})).not.toBeInTheDocument();

    resetSettingsScenario("/?tab=settings&settings_section=general&focus=new-rule&rule=999");
    render(<SettingsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByText("Regla no disponible")).toBeInTheDocument();
    expect(screen.queryByLabelText("Texto a reconocer")).not.toBeInTheDocument();
    expect(await screen.findByText("Supermercado → Comida")).toBeInTheDocument();

    const inactive = {...category, id: 9, name: "Archivada", display_name: "Archivada", active: false};
    resetSettingsScenario(`/?tab=settings&settings_section=general&category=${inactive.id}`);
    apiMock.categories.mockResolvedValueOnce({categories: [inactive], roots: [{...inactive, children: []}]});
    render(<SettingsView categories={[category]} accounts={[account]} />);
    const row = (await screen.findByText("Archivada")).closest<HTMLElement>(".catalog-row");
    expect(row).toBeVisible();
    expect(row).toHaveAttribute("aria-current", "location");
    expect(row).toHaveFocus();
    expect(apiMock.categories).toHaveBeenCalledWith({cache: "no-store"});
    expect(screen.getByRole("heading", {name: "Categorías"})).toBeVisible();

    resetSettingsScenario("/?tab=settings&category=9999");
    const navigateSettings = vi.fn();
    render(<SettingsView categories={[category]} navigateSettings={navigateSettings} />);
    const recovery = await screen.findByRole("button", {name: "Volver al catálogo"});
    expect(screen.getByText("No se encontró esa categoría.")).toBeVisible();
    expect(recovery).toHaveFocus();
    fireEvent.click(recovery);
    expect(navigateSettings).toHaveBeenCalledWith(new URLSearchParams([["settings_section", "classification"]]), "replace");
  });

  it("ignores an old category lookup after A → B → A and retries only the current destination", async () => {
    const route = (id: number) => <SettingsView categories={[category]} routeKey={`http://localhost/?category=${id}`} />;
    let finish!: (payload: {categories: Category[]}) => void;
    apiMock.categories.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}))
      .mockRejectedValueOnce(new Error("Sin respuesta"))
      .mockResolvedValueOnce({categories: [secondCategory]});
    const view = render(route(secondCategory.id));
    expect(screen.getByText("Cargando categoría…")).toBeInTheDocument();
    view.rerender(route(category.id));
    expect(screen.getByText("Comida").closest(".catalog-row")).toHaveFocus();
    view.rerender(route(secondCategory.id));
    const retry = await screen.findByRole("button", {name: "Reintentar"});
    await act(async () => finish({categories: [secondCategory]}));
    expect(screen.getByRole("button", {name: "Volver al catálogo"})).toHaveFocus();
    fireEvent.click(retry);
    expect((await screen.findByText("Hogar")).closest(".catalog-row")).toHaveFocus();
    expect(apiMock.categories).toHaveBeenCalledTimes(3);
  });

  it("restores the latest visited section on browser back and rejects ambiguous category URLs locally", async () => {
    const route = (params: string) => <SettingsView categories={[category]} routeKey={`http://localhost/?tab=settings${params}`} />;
    const view = render(route(""));
    fireEvent.click(screen.getByRole("button", {name: /Seguridad/}));
    view.rerender(route("&settings_section=security"));
    view.rerender(route("&category=2&category=3"));
    expect(screen.getByRole("button", {name: "Volver al catálogo"})).toHaveFocus();
    expect(apiMock.categories).not.toHaveBeenCalled();
    view.rerender(route(""));
    expect(screen.getByRole("button", {name: /Clasificación/})).toHaveFocus();
  });

  it("keeps active categories and focus when a favorite response contains only the changed fields", async () => {
    resetCatalogScenario();
    apiMock.updateCategory.mockResolvedValueOnce({category: {id: category.id, is_favorite: true}});
    render(<SettingsView categories={[category]} routeKey="http://localhost/?settings_section=classification" />);
    const toggle = screen.getByRole("button", {name: "Marcar Comida como favorita"});
    fireEvent.click(toggle);
    await screen.findByText("Categoría marcada como favorita.");
    expect(toggle).toHaveFocus();
    expect(apiMock.categories).not.toHaveBeenCalled();
  });

  it("prevents creating a third level or breaking the type of existing subcategories", async () => {
    resetCatalogScenario();
    const child = {...category, id: 8, name: "Pan", display_name: "Comida · Pan", parent_id: category.id};
    render(<SettingsView categories={[category, child, secondCategory]} routeKey="http://localhost/?settings_section=classification" />);
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    const editor = within(await screen.findByRole("dialog", {name: "Editar categoría"}));
    expect(editor.getByLabelText("Nombre")).toBeEnabled();
    expect(editor.getByLabelText("Categoría principal")).toBeDisabled();
    expect(editor.getByLabelText("Tipo")).toBeDisabled();
  });

  it.each(["edit", "reactivate"])("preserves the favorite flag on %s", async (action) => {
    resetCatalogScenario();
    const favorite = {...category, active: action === "edit", is_favorite: true};
    apiMock.categories.mockResolvedValueOnce({categories: [favorite]}).mockResolvedValue({categories: [{...favorite, active: true}]});
    render(<SettingsView categories={[favorite]} routeKey="http://localhost/?settings_section=classification" />);
    if (!favorite.active) selectCategoryFilter("Inactivas");
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    if (favorite.active) {
      fireEvent.click(screen.getByRole("button", {name: "Editar"}));
      fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Alimentación"}});
      await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"})); });
    } else {
      await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Reactivar"})); });
    }
    expect(apiMock.updateCategory).toHaveBeenCalledWith(category.id, expect.objectContaining({is_favorite: true, active: true}));
  });

  it.each(["favorite", "reactivate"])("prevents a competing category update during %s", async (first) => {
    resetCatalogScenario();
    const inactive = {...category, active: false};
    let finish!: (value: {category: Category}) => void;
    apiMock.updateCategory.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<AdvancedCatalog categories={[inactive]} onRefresh={vi.fn()} />);
    selectCategoryFilter("Inactivas");
    const star = screen.getByRole("button", {name: "Marcar Comida como favorita"});
    if (first === "favorite") fireEvent.click(star);
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    const reactivate = screen.getByRole("button", {name: "Reactivar"});
    fireEvent.click(reactivate);
    if (first === "reactivate") fireEvent.click(star);
    expect(apiMock.updateCategory).toHaveBeenCalledOnce();
    if (first === "favorite") expect(reactivate).toBeDisabled();
    else expect(star).toHaveAttribute("aria-disabled", "true");
    await act(async () => finish({category: first === "favorite" ? {...inactive, is_favorite: true} : category}));
    expect(star).not.toHaveAttribute("aria-disabled");
  });

  it.each([false, true])("waits for the full catalog after reloading an inactive link (reactivate %s)", async (reactivate) => {
    const inactive = {...secondCategory, active: false};
    const reload = deferred<void>();
    const catalog = deferred<{categories: Category[]}>();
    apiMock.categories.mockResolvedValueOnce({categories: [category, inactive]}).mockReturnValueOnce(catalog.promise);
    const {result, rerender} = renderHook((rows: Category[]) => useSettingsCategories(inactive.id, rows, () => reload.promise),
      {initialProps: [category]});
    await waitFor(() => expect(result.current.status).toBe("resolved"));
    const settled = vi.fn();
    act(() => {void result.current.refresh(reactivate ? secondCategory : undefined).then(settled, settled);});
    rerender(reactivate ? [category, secondCategory] : [{...category}]);
    await act(async () => { reload.resolve(); });
    expect(apiMock.categories).toHaveBeenCalledTimes(2);
    expect(settled).not.toHaveBeenCalled();
    const failure = new Error("Sin respuesta");
    await act(async () => {catalog.reject(failure);});
    expect(settled).toHaveBeenCalledWith(failure);
    expect(result.current.categories.find(row => row.id === inactive.id)?.active).toBe(reactivate);
  });

  it("keeps the catalog busy until older inactive rows join a confirmed deactivation", async () => {
    const catalog = deferred<{categories: Category[]}>();
    apiMock.categories.mockReturnValueOnce(catalog.promise);
    const {result} = renderHook(() => useSettingsCategories(undefined, [category], async () => undefined));
    const inactive = {...category, active: false};
    await act(async () => { void result.current.refresh(inactive); });
    expect(result.current.catalogLoading).toBe(true);
    await act(async () => { catalog.resolve({categories: [inactive, {...secondCategory, active: false}]}); });
    expect(result.current.catalogLoading).toBe(false);
    expect(result.current.categories.map(item => item.id)).toEqual([inactive.id, secondCategory.id]);
  });

  it("loads existing inactive rows without a deep link and preserves both after an active-only reload", async () => {
    resetCatalogScenario();
    let rows = [category, {...secondCategory, active: false}];
    apiMock.categories.mockImplementation(async () => ({categories: rows}));
    const reload = vi.fn(async (): Promise<void> => view.rerender(page()));
    const page = () => <SettingsView categories={rows.filter((item) => item.active)} onCategoriesChanged={reload}
      routeKey="http://localhost/?settings_section=classification" />;
    const view = render(page());
    selectCategoryFilter("Inactivas");
    expect(await screen.findByText("Hogar")).toBeVisible();
    expect(apiMock.categories).toHaveBeenCalledWith({cache: "no-store"});
    selectCategoryFilter("Activas");
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    fireEvent.click(screen.getByRole("button", {name: "Desactivar"}));
    rows = rows.map((item) => ({...item, active: false}));
    const confirm = await screen.findByRole("button", {name: "Confirmar desactivación"});
    await act(async () => { fireEvent.click(confirm); });
    expect(reload).toHaveBeenCalledOnce();
    selectCategoryFilter("Inactivas");
    expect(screen.getByText("Comida")).toBeVisible();
    expect(screen.getByText("Hogar")).toBeVisible();
    for (const item of [category, secondCategory]) {
      rows = rows.map((row) => row.id === item.id ? item : row);
      apiMock.updateCategory.mockResolvedValueOnce({category: item});
      fireEvent.click(screen.getByRole("button", {name: "Acciones de " + item.name}));
      await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Reactivar"})); });
      expect(apiMock.updateCategory).toHaveBeenLastCalledWith(item.id, {active: true, is_favorite: false});
      expect(screen.queryByText(item.name)).toBeNull();
    }
    selectCategoryFilter("Activas");
    expect(screen.getByText("Comida")).toBeVisible();
    expect(screen.getByText("Hogar")).toBeVisible();
  });

  it("retains newer bootstrap edits when reactivating a row from an older catalog", async () => {
    resetCatalogScenario();
    const archived = {...secondCategory, active: false};
    apiMock.categories.mockResolvedValueOnce({categories: [category, archived]})
      .mockRejectedValueOnce(new Error("Sin respuesta"));
    apiMock.updateCategory.mockResolvedValueOnce({category: secondCategory});
    const page = (item: Category) => <SettingsView categories={[item]} routeKey="http://localhost/?settings_section=classification" />;
    const view = render(page(category));
    selectCategoryFilter("Todas");
    await screen.findByText("Hogar");
    view.rerender(page({...category, name: "Alimentación", display_name: "Alimentación"}));
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Hogar"}));
    await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Reactivar"})); });
    expect(screen.getByText("Alimentación")).toBeVisible();
    expect(screen.queryByText("Comida")).toBeNull();
    selectCategoryFilter("Activas");
    expect(screen.getByText("Hogar")).toBeVisible();
  });

  it("retries a failed full catalog read without losing the active rows", async () => {
    apiMock.categories.mockRejectedValueOnce(new Error("Sin respuesta"))
      .mockResolvedValueOnce({categories: [category, {...secondCategory, active: false}]});
    render(<SettingsView categories={[category]} routeKey="http://localhost/?settings_section=classification" />);
    selectCategoryFilter("Todas");
    const retry = await screen.findByRole("button", {name: "Reintentar"});
    expect(screen.getByRole("alert")).toHaveTextContent("No se pudo cargar el catálogo completo.");
    expect(screen.getByText("Comida")).toBeVisible();
    fireEvent.click(retry);
    expect(await screen.findByText("Hogar")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    const parents = within(screen.getByLabelText("Categoría principal"));
    expect(parents.getByRole("option", {name: "Comida"})).toBeEnabled();
    expect(parents.queryByRole("option", {name: "Hogar"})).toBeNull();
  });

  it("keeps a confirmed deactivation in the open draft if both category refreshes fail", async () => {
    resetCatalogScenario();
    const onCategoriesChanged = vi.fn().mockRejectedValue(new Error("Sin conexión"));
    apiMock.categories.mockRejectedValue(new Error("Sin conexión"));
    render(<SettingsView categories={[category]} onCategoriesChanged={onCategoriesChanged} routeKey="http://localhost/?settings_section=classification" />);
    const menu = () => fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    menu();
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Borrador actual"}});
    menu();
    fireEvent.click(screen.getByRole("button", {name: "Desactivar"}));
    fireEvent.click(await screen.findByRole("button", {name: "Confirmar desactivación"}));
    await screen.findByText("La categoría se desactivó, pero no se pudo actualizar la lista.");
    expect(apiMock.categories).toHaveBeenCalledWith({cache: "no-store"});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.updateCategory).toHaveBeenCalledWith(category.id, expect.objectContaining({name: "Borrador actual", active: false})));
  });

  it("keeps a later reactivation and the user's focus when an older read finishes", async () => {
    resetCatalogScenario();
    let finish!: (value: {categories: Category[]}) => void;
    apiMock.categories.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce({categories: [category]});
    apiMock.updateCategory.mockResolvedValueOnce({category});
    render(<SettingsView categories={[category]} routeKey="http://localhost/?settings_section=classification" />);
    const menu = () => fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    menu();
    fireEvent.click(screen.getByRole("button", {name: "Desactivar"}));
    const confirm = await screen.findByRole("button", {name: "Confirmar desactivación"});
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() => expect(apiMock.categories).toHaveBeenCalledOnce());
    selectCategoryFilter("Inactivas");
    menu();
    fireEvent.click(screen.getByRole("button", {name: "Reactivar"}));
    await waitFor(() => expect(apiMock.categories).toHaveBeenCalledTimes(2));
    selectCategoryFilter("Activas");
    const search = screen.getByLabelText("Buscar categorías");
    search.focus();
    await act(async () => finish({categories: [{...category, active: false}]}));
    expect(screen.getByRole("button", {name: "Acciones de Comida"})).toBeVisible();
    expect(search).toHaveFocus();
    expect(apiMock.updateCategory).toHaveBeenCalledWith(category.id, {active: true, is_favorite: false});
  });

  it("does not reactivate a category from a favorite reply that predates deactivation", async () => {
    resetCatalogScenario();
    let finish!: (value: {category: Category}) => void;
    apiMock.updateCategory.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    apiMock.categories.mockRejectedValue(new Error("Sin respuesta"));
    render(<SettingsView categories={[category]} routeKey="http://localhost/?settings_section=classification" />);
    fireEvent.click(screen.getByRole("button", {name: "Marcar Comida como favorita"}));
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    fireEvent.click(screen.getByRole("button", {name: "Desactivar"}));
    fireEvent.click(await screen.findByRole("button", {name: "Confirmar desactivación"}));
    await screen.findByText("La categoría se desactivó, pero no se pudo actualizar la lista.");
    await act(async () => finish({category: {...category, active: true, is_favorite: true}}));
    expect(screen.queryByRole("button", {name: "Acciones de Comida"})).not.toBeInTheDocument();
    selectCategoryFilter("Inactivas");
    expect(screen.getByRole("button", {name: "Acciones de Comida"})).toBeVisible();
  });

  it("preserves category drafts across Classification views", async () => {
    render(<SettingsView categories={[category]} />);
    fireEvent.click(screen.getByRole("button", {name: /Clasificación/}));
    fireEvent.click(await screen.findByRole("button", {name: "Nueva categoría"}));
    const name = await screen.findByLabelText("Nombre");
    fireEvent.change(name, {target: {value: "Casa nueva"}});
    fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
    expect(await screen.findByText("Supermercado → Comida")).toBeInTheDocument();
    expect(screen.queryByLabelText("IA para sugerencias")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Categorías"}));
    expect(await screen.findByLabelText("Nombre")).toHaveValue("Casa nueva");
    expect(screen.getAllByRole("region", {name: "Árbol de categorías"})).toHaveLength(1);
  });

  it("keeps the handoff message after a StrictMode remount", async () => {
    storeCategoryRuleDraftHandoff({
      description: "Viaje mensual", kind: "expense", category: category.id, priority: 2,
      match_mode: "contains", account: null, amount_min: null, amount_max: null, active: true,
    });
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=new-rule" />, {reactStrictMode: true});
    expect(await screen.findByDisplayValue("Viaje mensual")).toHaveAccessibleName("Texto a reconocer");
    expect(screen.getByText(/Sugerencia preparada/)).toBeInTheDocument();
    expect(screen.queryByText(/Se recuperó un borrador de regla/)).not.toBeInTheDocument();
  });

  it("explains inside the editor when another suggestion would replace the current draft", async () => {
    const view = (entry: number) => <AutomationsView categories={[category]} routeKey={`http://localhost/?focus=new-rule&__appEntry=${entry}`} />;
    const {rerender} = render(view(1));
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Borrador A"}});
    storeCategoryRuleDraftHandoff({
      description: "Sugerencia B", kind: "expense", category: category.id, priority: 2,
      match_mode: "contains", account: null, amount_min: null, amount_max: null, active: true,
    });
    rerender(view(2));
    const editor = within(await screen.findByRole("dialog", {name: "Nueva regla"}));
    expect(editor.getByText(/Se conservó tu borrador/)).toBeVisible();
    expect(editor.getByLabelText("Texto a reconocer")).toHaveValue("Borrador A");
    fireEvent.change(editor.getByLabelText("Texto a reconocer"), {target: {value: ""}});
  });

  it.each(["open", "closed"])("does not restore the previous session's rule when signing out with the editor %s", async (state) => {
    const view = <AutomationsView categories={[category]} routeKey="http://localhost/?focus=new-rule" />;
    const previous = render(view);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Compra privada"}});
    if (state === "closed") previous.unmount();
    await clearSession();
    if (state === "open") previous.unmount();
    render(view);
    expect(await screen.findByLabelText("Texto a reconocer")).toHaveValue("");
  });

  it("does not save a hidden rule again after clearing local data from Settings", async () => {
    const view = <SettingsView categories={[category]} routeKey="http://localhost/?tab=settings&settings_section=classification&focus=new-rule" />;
    const previous = render(view);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Compra privada"}});
    fireEvent.keyDown(document, {key: "Escape"});
    const navigation = screen.getByRole("navigation", {name: "Secciones de ajustes"});
    fireEvent.click(within(navigation).getByRole("button", {name: /Datos y copias/}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    await screen.findByText(/Datos sin conexión eliminados/);
    previous.unmount();
    render(view);
    expect(await screen.findByLabelText("Texto a reconocer")).toHaveValue("");
  });

  it("restores rule drafts after visiting categories first", async () => {
    const draft = render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=new-rule" />);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Borrador pendiente"}});
    draft.unmount();

    const route = "http://localhost/?settings_section=classification";
    const settings = render(<SettingsView categories={[category]} routeKey={route} />);
    expect(screen.queryByText("Se recuperó un borrador de regla sin guardar.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
    settings.rerender(<SettingsView categories={[category]} routeKey={route + "&focus=rules"} />);
    expect(await screen.findByText("Se recuperó un borrador de regla sin guardar.")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Nueva regla"}));
    expect(await screen.findByLabelText("Texto a reconocer")).toHaveValue("Borrador pendiente");
    await waitFor(() => expect(screen.getByLabelText("Texto a reconocer")).toBeVisible());
    expect(screen.getByText("Se recuperó un borrador de regla sin guardar.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Texto a reconocer"), {target: {value: ""}});
  });

  it("relee el historial al volver de aplicar una regla en Revisión", async () => {
    const view = (isActive: boolean) => <SettingsView categories={[category]} isActive={isActive} routeKey="http://localhost/?tab=settings&focus=rules" />;
    const settings = render(view(true));
    await waitFor(() => expect(apiMock.categoryRuleApplications).toHaveBeenCalledOnce());
    settings.rerender(view(false));
    apiMock.categoryRuleApplications.mockResolvedValueOnce({applications: [{
      id: 33, rule_id: rule.id, rule_description: "Compra del banco", status: "completed", reversible: true,
      applied_at: "2026-10-23T12:00:00Z", transactions: 0, bank_rows: 1, csv_rows: 0, total: 1,
    }], next_offset: null});
    settings.rerender(view(true));
    expect(await screen.findByText("Compra del banco")).toBeVisible();
    expect(screen.getByText("1 operación bancaria")).toBeVisible();
    expect(screen.getByRole("button", {name: "Deshacer aplicación"})).toBeEnabled();
  });

  it("permite reintentar una lectura fallida sin afirmar que el historial está vacío", async () => {
    apiMock.categoryRuleApplications.mockRejectedValueOnce(new Error("Sin respuesta del historial"));
    render(<AutomationsView categories={[category]} />);
    expect(await screen.findByText("Sin respuesta del historial")).toBeVisible();
    expect(screen.queryByText(/Todavía no hay aplicaciones/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar historial"}));
    expect(await screen.findByText(/Todavía no hay aplicaciones/)).toBeVisible();
    expect(screen.queryByText("Sin respuesta del historial")).not.toBeInTheDocument();
    expect(apiMock.categoryRuleApplications).toHaveBeenCalledTimes(2);
  });

  it("retains rule undo across navigation", async () => {
    apiMock.previewCategoryRule.mockResolvedValue({ok: true, result: {impact_version: "b".repeat(64), transactions: 1, bank_rows: 0, csv_rows: 0, total: 1, changes: 1, already_categorized: 0, examples: []}});
    apiMock.applyCategoryRule.mockResolvedValue({ok: true, result: {application_id: 9, transactions: 1, bank_rows: 0, csv_rows: 0, total: 1}});
    render(<SettingsView categories={[category]} accounts={[account]} />);
    const index = within(document.querySelector<HTMLElement>(".settings-index")!);
    fireEvent.click(index.getByRole("button", {name: /Clasificación/}));
    const tabs = within(screen.getByLabelText("Vistas de clasificación"));
    fireEvent.click(tabs.getByRole("button", {name: "Reglas"}));
    expect(await screen.findByRole("heading", {name: "Reglas"})).toBeInTheDocument();
    const ruleList = within(document.querySelector<HTMLElement>(".automation-rule-list")!);
    expect(ruleList.getByRole("button", {name: "Nueva regla"})).toBeVisible();
    fireEvent.click(ruleList.getByRole("button", {name: "Probar"}));
    const apply = await screen.findByText("Aplicar cambios", {selector: "button"});
    expect(apply).toHaveAccessibleName("Aplicar cambios");
    fireEvent.click(apply);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Aplicar cambios"}));
    const undo = await screen.findByText("Deshacer aplicación", {selector: "button"});
    expect(undo).toHaveAccessibleName("Deshacer aplicación");
    fireEvent.click(screen.getByText("Volver a Ajustes", {selector: "button"}));
    fireEvent.click(index.getByRole("button", {name: /Clasificación/}));
    fireEvent.click(tabs.getByRole("button", {name: "Reglas"}));
    const application = within(undo.closest<HTMLElement>(".category-rule-result-motion")!);
    expect(application.getByRole("heading", {name: "Regla aplicada"})).toBeInTheDocument();
    expect(application.getByRole("button", {name: "Deshacer aplicación"})).toBeInTheDocument();
    expect(apiMock.applyCategoryRule).toHaveBeenCalledOnce();
    expect(apiMock.applyCategoryRule).toHaveBeenCalledWith(rule.id, "b".repeat(64));
    await waitFor(() => expect(screen.queryByText("Cargando historial…")).toBeNull());
  });

  it("keeps the selected parent and name when a new category draft is reopened from the toolbar", async () => {
    render(<SettingsView categories={[category]} />);
    fireEvent.click(screen.getByRole("button", {name: /Clasificación/}));
    const create = await screen.findByRole("button", {name: "Nueva categoría"});
    fireEvent.click(create);
    fireEvent.change(screen.getByLabelText("Nombre"), {target: {value: "Desayunos"}});
    fireEvent.change(screen.getByLabelText("Categoría principal"), {target: {value: String(category.id)}});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de categoría"}));
    fireEvent.click(create);
    expect(screen.getByLabelText("Nombre")).toHaveValue("Desayunos");
    expect(screen.getByLabelText("Categoría principal")).toHaveValue(String(category.id));
    expect(apiMock.createCategory).not.toHaveBeenCalled();
  });

  it("edits categories from single tree and refreshes global categories on creation", async () => {
    render(<SettingsView categories={[category, secondCategory]} />);
    fireEvent.click(screen.getByRole("button", {name: /Clasificación/}));
    fireEvent.click(await screen.findByRole("button", {name: "Acciones de Comida"}));
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    expect(await screen.findByLabelText("Nombre")).toHaveValue("Comida");
    const parent = within(screen.getByLabelText("Categoría principal"));
    expect(parent.getByRole("option", {name: "Hogar"})).toBeInTheDocument();
    expect(parent.queryByRole("option", {name: "Comida"})).toBeNull();
    expect(screen.getAllByRole("region", {name: "Árbol de categorías"})).toHaveLength(1);
    expect(screen.queryByText("Catálogo avanzado")).not.toBeInTheDocument();

    resetSettingsScenario();
    const onCategoriesChanged = vi.fn(async () => undefined);
    apiMock.createCategory.mockResolvedValue({ok: true, category: {...category, id: 8, name: "Hogar", display_name: "Hogar"}});
    render(<SettingsView categories={[category]} onCategoriesChanged={onCategoriesChanged} />);
    expect(await screen.findByRole("heading", {name: "Más ajustes"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: /Clasificación/}));
    fireEvent.click(await screen.findByRole("button", {name: "Nueva categoría"}));
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Hogar"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.createCategory).toHaveBeenCalledOnce());
    await waitFor(() => expect(onCategoriesChanged).toHaveBeenCalledOnce());
    expect(await screen.findByRole("status")).toHaveTextContent("Categoría creada.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", {name: "Nueva categoría"})).toHaveFocus();
  });

  it("retries only an unsaved language after reopening settings", async () => {
    const preferences: AppPreferences = {theme: "mineral", privacyMode: false};
    const onChange = vi.fn();
    setLocale("en", {storage: null});
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => undefined);
    try {
      render(<SettingsView globalPreferences={{preferences, savedPreferences: preferences, onChange}} />);
      expect(screen.queryByRole("alert")).toBeNull();
      const retry = screen.getByRole("button", {name: "Retry"});
      expect(retry).toHaveAccessibleDescription(/language applies only to this session/);
      fireEvent.click(retry);
      await waitFor(() => expect(retry).not.toBeInTheDocument());
      expect(write).toHaveBeenCalledWith("app.locale.v1", "en");
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByRole("button", {name: "English"})).toHaveFocus();
    } finally {write.mockRestore();}
  });

  it("locks pending quick preference writes with focus and surfaces session-only fallback", async () => {
    const preferences: AppPreferences = {theme: "mineral", privacyMode: false};
    let resolve!: () => void;
    const onChange = vi.fn((next: AppPreferences) => new Promise<{preferences: AppPreferences; persisted: boolean}>((done) => {
      resolve = () => done({preferences: next, persisted: false});
    }));
    const view = render(<SettingsView globalPreferences={{savedPreferences: preferences, preferences, onChange}} />);
    const index = within(document.querySelector<HTMLElement>(".settings-index")!);
    expect(within(screen.getByRole("navigation", {name: "Secciones de ajustes"})).queryByRole("switch")).toBeNull();
    const privacy = index.getByRole("switch", {name: "Ocultar importes"});
    const basalt = index.getByRole("button", {name: /Basalt Oscuro/});
    expect(index.getByRole("button", {name: /Mineral Claro/})).toHaveAttribute("aria-pressed", "true");
    expect(privacy).toHaveAttribute("aria-checked", "false");
    fireEvent.click(basalt);
    expect(basalt).toHaveFocus();
    expect(basalt).toHaveAttribute("aria-busy", "true");
    expect(privacy).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(privacy);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith({theme: "basalt", privacyMode: false});
    fireEvent.click(index.getByRole("button", {name: /Clasificación/}));
    await act(async () => resolve());
    view.rerender(<SettingsView globalPreferences={{savedPreferences: preferences, preferences: {...preferences, theme: "basalt"}, onChange}} />);
    fireEvent.click(screen.getByRole("button", {name: "Volver a Ajustes"}));
    expect(basalt).toHaveAttribute("aria-pressed", "true");
    expect(index.getByRole("alert")).toHaveTextContent(/durante esta sesión/);
    fireEvent.click(privacy);
    expect(onChange).toHaveBeenLastCalledWith({theme: "basalt", privacyMode: true});
    await act(async () => resolve());
    view.rerender(<SettingsView globalPreferences={{savedPreferences: preferences, preferences: {theme: "basalt", privacyMode: true}, onChange}} />);
    expect(privacy).toHaveAttribute("aria-checked", "true");
    expect(privacy).toHaveFocus();
    apiMock.categoryRules.mockResolvedValueOnce({rules: [{...rule, amount_min: 12.34, amount_max: 45.67}]});
    fireEvent.click(index.getByRole("button", {name: /Clasificación/}));
    fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
    const row = (await screen.findByText("Supermercado → Comida")).closest(".rule-catalog-item");
    expect(row).toHaveTextContent("Importe: ••••••–••••••");
    expect(row).not.toHaveTextContent(/12,34|45,67/u);
  });

  it("keeps MCP as an independent settings section and hides it completely in demo mode", async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", {name: /Asistentes de IA · MCP/}));
    expect(await screen.findByRole("heading", {name: "Asistentes de IA · MCP"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Descargar resumen mensual"})).toBeInTheDocument();
    expect(apiMock.recovery).not.toHaveBeenCalled();

    resetSettingsScenario();
    render(<SettingsView demoMode routeKey="http://localhost/?settings_section=mcp" />);
    expect(screen.getByRole("heading", {name: "Más ajustes"})).toBeVisible();
    expect(screen.queryByRole("button", {name: /MCP/i})).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Descargar resumen mensual"})).not.toBeInTheDocument();
  });

  it("preserves MCP choices on failure and the new key when revoking a different client", async () => {
    const client = {id: "old", name: "Desktop", months: 1, expires: 2000000000};
    apiMock.mcpClients.mockResolvedValue({clients: [client]});
    apiMock.mcpIssue.mockRejectedValueOnce(new ApiError("Comprueba tu contraseña.", 403))
      .mockResolvedValueOnce({id: "new", token: "synthetic-token"});
    apiMock.mcpRevoke.mockResolvedValueOnce({ok: true});
    render(<SettingsView routeKey="http://localhost/?settings_section=mcp" />);
    fireEvent.click(screen.getByRole("button", {name: "Gestionar acceso en directo"}));
    const name = await screen.findByLabelText("Nombre del asistente");
    const password = screen.getByLabelText("Contraseña");
    fireEvent.change(name, {target: {value: "  Mobile "}});
    fireEvent.change(password, {target: {value: "wrong"}});
    fireEvent.click(screen.getByRole("button", {name: "Dar acceso de lectura"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Comprueba tu contraseña.");
    expect(password).toHaveValue("");
    expect(name).toHaveValue("  Mobile ");
    fireEvent.change(password, {target: {value: "fixture"}});
    fireEvent.click(screen.getByRole("button", {name: "Dar acceso de lectura"}));
    expect(await screen.findByDisplayValue("synthetic-token")).toBeVisible();
    expect(apiMock.mcpIssue).toHaveBeenLastCalledWith({name: "Mobile", months: 3, days: 7, password: "fixture"});
    fireEvent.click(screen.getByRole("button", {name: "Revocar el acceso de Desktop"}));
    await waitFor(() => expect(apiMock.mcpRevoke).toHaveBeenCalledWith("old"));
    expect(screen.getByDisplayValue("synthetic-token")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Ocultar clave"}));
    expect(screen.queryByDisplayValue("synthetic-token")).toBeNull();
  });

  it("renders Security encryption status, lists passkeys, registers a new passkey, handles cancellation/errors, and deletes with password confirmation", async () => {
    const rawId = new Uint8Array([1, 2, 3]);
    const clientData = new TextEncoder().encode('{"type":"webauthn.create"}');
    const attestation = new Uint8Array([4, 5, 6]);
    const create = vi.fn().mockResolvedValueOnce({
      id: "AQID",
      rawId: rawId.buffer,
      type: "public-key",
      response: {
        clientDataJSON: clientData.buffer,
        attestationObject: attestation.buffer,
        getTransports: () => ["internal"],
      },
      getClientExtensionResults: () => ({}),
    });
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(window, "isSecureContext", {value: true, configurable: true});
    vi.stubGlobal("navigator", {credentials: {create, get: vi.fn()}});

    apiMock.passkeys
      .mockResolvedValueOnce({
        enabled: true,
        encrypted: false,
        keys: [{id: 10, name: "iPhone", created_at: "2026-10-20T09:00:00Z"}],
      })
      .mockResolvedValueOnce({
        enabled: true,
        encrypted: true,
        keys: [
          {id: 10, name: "iPhone", created_at: "2026-10-20T09:00:00Z"},
          {id: 11, name: "MacBook", created_at: "2026-10-21T10:00:00Z"},
        ],
      })
      .mockResolvedValueOnce({
        enabled: true,
        encrypted: true,
        keys: [{id: 11, name: "MacBook", created_at: "2026-10-21T10:00:00Z"}],
      });
    apiMock.passkeyRegisterStart.mockResolvedValueOnce({
      challenge_id: "reg-1",
      publicKey: {
        rp: {name: "Cents", id: "localhost"},
        user: {id: "AQID", name: "operator", displayName: "Operator"},
        challenge: "BAUG",
        pubKeyCredParams: [{type: "public-key", alg: -7}],
      },
    });
    apiMock.passkeyRegisterFinish.mockResolvedValueOnce({ok: true});
    apiMock.deletePasskey
      .mockRejectedValueOnce(new ApiError("La contraseña actual no es correcta.", 403, undefined, "passkey_password"))
      .mockResolvedValueOnce({ok: true});

    render(<SettingsView routeKey="http://localhost/?settings_section=security" />);
    expect(await screen.findByText("Sin cifrado")).toBeInTheDocument();
    expect(document.querySelector(".settings-security-status")).toHaveAttribute("data-state", "attention");
    expect(screen.getByText("iPhone")).toBeInTheDocument();

    const name = screen.getByLabelText("Nombre de la passkey");
    const password = screen.getByLabelText("Contraseña actual");
    expect(name).toHaveAttribute("name", "name");
    expect(name).toHaveAttribute("maxlength", "64");
    expect(name).toHaveAttribute("autocomplete", "off");
    expect(password).toHaveAttribute("name", "password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
    expect(name).toBeRequired();
    expect(password).toBeRequired();
    fireEvent.change(name, {target: {value: "MacBook"}});
    fireEvent.change(password, {target: {value: "my-pass"}});
    fireEvent.click(screen.getByRole("button", {name: "Registrar passkey"}));
    expect(name).toBeDisabled();
    expect(password).toBeDisabled();

    expect(await screen.findByText("MacBook")).toBeInTheDocument();
    expect(screen.getByText("Cifrado activo")).toBeInTheDocument();
    expect(apiMock.passkeyRegisterStart).toHaveBeenCalledWith({name: "MacBook", password: "my-pass"});
    expect(apiMock.passkeyRegisterFinish).toHaveBeenCalledWith({
      challenge_id: "reg-1",
      credential: expect.objectContaining({id: "AQID", rawId: "AQID", type: "public-key"}),
    });

    // Delete with password confirmation (wrong password keeps dialog open, right password deletes)
    fireEvent.click(screen.getByRole("button", {name: "Eliminar iPhone"}));
    const dialog = within(await screen.findByRole("dialog", {name: "Eliminar passkey"}));
    fireEvent.change(dialog.getByLabelText("Contraseña actual"), {target: {value: "wrong"}});
    await act(async () => { fireEvent.click(dialog.getByRole("button", {name: "Eliminar passkey"})); });
    expect(await dialog.findByRole("alert")).toHaveTextContent("La contraseña actual no es correcta.");
    expect(dialog.getByLabelText("Contraseña actual")).toHaveValue("");
    fireEvent.change(dialog.getByLabelText("Contraseña actual"), {target: {value: "my-pass"}});
    await act(async () => { fireEvent.click(dialog.getByRole("button", {name: "Eliminar passkey"})); });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(apiMock.deletePasskey).toHaveBeenLastCalledWith({id: 10, password: "my-pass"});
    expect(screen.queryByText("iPhone")).not.toBeInTheDocument();

    // Registration cancellation in EN
    resetSettingsScenario();
    setLocale("en", {persist: false});
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(window, "isSecureContext", {value: true, configurable: true});
    vi.stubGlobal("navigator", {
      credentials: {
        create: vi.fn().mockRejectedValueOnce(new DOMException("cancelled", "NotAllowedError")),
        get: vi.fn(),
      },
    });
    apiMock.passkeyRegisterStart.mockResolvedValueOnce({
      challenge_id: "reg-2",
      publicKey: {
        rp: {name: "Cents", id: "localhost"},
        user: {id: "AQID", name: "operator", displayName: "Operator"},
        challenge: "BAUG",
        pubKeyCredParams: [{type: "public-key", alg: -7}],
      },
    });
    render(<SettingsView routeKey="http://localhost/?settings_section=security" />);
    expect(await screen.findByText("Encryption active")).toBeInTheDocument();
    expect(screen.getByText("No passkeys registered yet.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Passkey name"), {target: {value: "Laptop"}});
    fireEvent.change(screen.getByLabelText("Current password"), {target: {value: "my-pass"}});
    await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Register passkey"})); });
    expect(await screen.findByText("Passkey registration cancelled.")).toBeInTheDocument();
  });
});

describe("CsvProfilesPanel", () => {
  beforeEach(() => resetBaseMocks());

  it("validates required CSV mapping fields, blocks duplicate create submits, and creates from empty state", async () => {
    let completeCreate!: () => void;
    const setStatus = vi.fn();
    const load = vi.fn(async () => undefined);
    apiMock.createImportProfile.mockImplementation(() => new Promise((resolve) => {
      completeCreate = () => resolve({ok: true, profile: csvProfile});
    }));
    render(<CsvProfilesPanel imports={imports} load={load} setStatus={setStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    expect(await screen.findByLabelText("Nombre")).toBeRequired();
    expect(screen.getByLabelText("Separador")).toBeRequired();
    expect(screen.getByLabelText("Formato de fecha")).toBeRequired();
    expect(screen.getByLabelText("Columna de fecha")).toBeRequired();
    expect(screen.getByLabelText("Columna de concepto")).toBeRequired();
    expect(screen.getByLabelText("Columna de importe")).toBeRequired();
    expect(screen.getByRole("button", {name: "Guardar perfil"})).toBeDisabled();
    expect(apiMock.createImportProfile).not.toHaveBeenCalled();

    const name = await screen.findByLabelText("Nombre");
    fireEvent.change(name, {target: {value: "Perfil nuevo"}});
    const save = screen.getByRole("button", {name: "Guardar perfil"});
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.createImportProfile).toHaveBeenCalledOnce());
    expectPendingButton(save);
    expect(save).toHaveTextContent("Guardando perfil");
    expect(screen.getByLabelText("Nombre")).toBeDisabled();
    fireEvent.click(save);
    expect(apiMock.createImportProfile).toHaveBeenCalledOnce();
    completeCreate();
    await waitFor(() => expect(setStatus).toHaveBeenCalledWith("Perfil CSV creado."));
    expect(load).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", {name: "Nuevo perfil"})).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue("");
    expect(screen.getByLabelText("Nombre")).toHaveFocus();
    expect(screen.getByRole("button", {name: "Guardar perfil"})).toBeDisabled();

    resetBaseMocks();
    const emptyLoad = vi.fn(async () => undefined);
    const emptySetStatus = vi.fn();
    const profile = {
      id: 10,
      name: "Extracto banco",
      delimiter: ";",
      date_format: "%d/%m/%Y",
      date_column: "fecha",
      description_column: "concepto",
      amount_column: "importe",
      category_column: "categoria",
      subcategory_column: "subcategoria",
    };
    apiMock.createImportProfile.mockResolvedValue({ok: true, profile});
    const {rerender} = render(<CsvProfilesPanel imports={{...imports, profiles: [], batches: []}} load={emptyLoad} setStatus={emptySetStatus} />);
    expect(screen.getByText("Guarda un formato para cada tipo de extracto.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: profile.name}});
    fireEvent.change(screen.getByLabelText("Separador"), {target: {value: profile.delimiter}});
    fireEvent.change(screen.getByLabelText("Formato de fecha"), {target: {value: profile.date_format}});
    fireEvent.change(screen.getByLabelText("Columna de fecha"), {target: {value: profile.date_column}});
    fireEvent.change(screen.getByLabelText("Columna de concepto"), {target: {value: profile.description_column}});
    fireEvent.change(screen.getByLabelText("Columna de importe"), {target: {value: profile.amount_column}});
    fireEvent.change(screen.getByLabelText("Columna de categoría"), {target: {value: profile.category_column}});
    fireEvent.change(screen.getByLabelText("Columna de subcategoría"), {target: {value: profile.subcategory_column}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar perfil"}));
    await waitFor(() => expect(apiMock.createImportProfile).toHaveBeenCalledWith({
      name: "Extracto banco",
      delimiter: ";",
      date_format: "%d/%m/%Y",
      date_column: "fecha",
      description_column: "concepto",
      amount_column: "importe",
      category_column: "categoria",
      subcategory_column: "subcategoria",
    }));
    expect(emptySetStatus).toHaveBeenCalledWith("Perfil CSV creado.");
    expect(emptyLoad).toHaveBeenCalledOnce();
    const batch = {id: 21, filename: "septiembre.csv", account, profile, status: "pending", status_display: "Pendiente", created_at: "2026-09-24T00:00:00Z", pending_count: 2, row_count: 2};
    rerender(<CsvProfilesPanel imports={{...imports, profiles: [profile], batches: [batch]}} load={emptyLoad} setStatus={emptySetStatus} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("1 perfil guardado")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    expect(await screen.findByText("Extracto banco")).toBeInTheDocument();
    expect(screen.getByText("fecha · concepto · importe")).toBeInTheDocument();
    expect(screen.queryByText("septiembre.csv")).not.toBeInTheDocument();
  });

  it("accepts tab-separated data, preserves an unfinished mapping on collapse and focuses the new profile only once", async () => {
    const profile = {...csvProfile, delimiter: "\t", category_column: "", subcategory_column: ""};
    apiMock.createImportProfile.mockResolvedValue({ok: true, profile});
    let view!: ReturnType<typeof render>;
    const load = vi.fn(async () => view.rerender(
      <CsvProfilesPanel imports={{...imports, profiles: [profile]}} load={load} setStatus={vi.fn()} />,
    ));
    view = render(<CsvProfilesPanel imports={imports} load={load} setStatus={vi.fn()} />);
    const open = () => fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    const close = () => fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de perfil"}));
    open();
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: profile.name}});
    fireEvent.change(screen.getByLabelText("Separador"), {target: {value: profile.delimiter}});
    fireEvent.change(screen.getByLabelText("Columna de categoría"), {target: {value: ""}});
    fireEvent.change(screen.getByLabelText("Columna de subcategoría"), {target: {value: ""}});
    close();
    await waitFor(() => expect(screen.queryByLabelText("Nombre")).not.toBeInTheDocument());
    open();
    expect(await screen.findByLabelText("Nombre")).toHaveValue(profile.name);
    fireEvent.click(screen.getByRole("button", {name: "Guardar perfil"}));
    const card = await screen.findByRole("group", {name: "Perfil " + profile.name});
    await waitFor(() => expect(card).toHaveFocus());
    expect(card).toHaveTextContent("Separado por tabulador");
    expect(apiMock.createImportProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: profile.name, delimiter: "\t", category_column: "", subcategory_column: "",
    }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(card).toBeVisible();
    open();
    await screen.findByText("Separado por tabulador");
    expect(screen.getByLabelText("Nombre")).toHaveFocus();
    close();
    expect(screen.getByRole("button", {name: "Nuevo perfil"})).toHaveFocus();
  });

  it("preserves draft on server rejection and separates created profile from refresh failure", async () => {
    apiMock.createImportProfile.mockRejectedValueOnce(new Error("Ya existe un perfil con ese nombre."));
    render(<CsvProfilesPanel imports={imports} load={vi.fn(async () => undefined)} setStatus={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    const name = await screen.findByLabelText("Nombre");
    fireEvent.change(name, {target: {value: "Perfil duplicado"}});
    const save = screen.getByRole("button", {name: "Guardar perfil"});
    save.focus();
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent("Ya existe un perfil con ese nombre.");
    expect(name).toHaveValue("Perfil duplicado");
    expect(save).toBeEnabled();
    expect(save).toHaveFocus();

    resetBaseMocks();
    const setStatus = vi.fn();
    const load = vi.fn().mockRejectedValue(new Error("El refresco falló."));
    apiMock.createImportProfile.mockResolvedValue({ok: true, profile: csvProfile});
    render(<CsvProfilesPanel imports={imports} load={load} setStatus={setStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Perfil guardado"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar perfil"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("El perfil se creó, pero no se pudo actualizar la lista.");
    expect(setStatus).toHaveBeenCalledWith("Perfil CSV creado.");
    expect(apiMock.createImportProfile).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", {name: "Nuevo perfil"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue("");
    expect(screen.getByRole("button", {name: "Guardar perfil"})).toBeDisabled();
  });
});

describe("RuleSettingsPanels", () => {
  beforeEach(() => resetCatalogScenario());

  it("shows rule bounds and redacts both in private mode", () => {
    const protectedRule = {...rule, description: "Regla protegida", amount_min: 12.34, amount_max: 45.67};
    const props = {categories: [category], rules: [protectedRule], load: vi.fn(), setStatus: vi.fn()};
    const view = render(<RuleSettingsPanels {...props} privateAmounts={false} />);
    const row = screen.getByText("Regla protegida → Comida").closest(".rule-catalog-item");
    expect(row).toHaveTextContent(/12,34.*45,67/u);
    view.rerender(<RuleSettingsPanels {...props} privateAmounts />);
    expect(row).toHaveTextContent("Importe: ••••••–••••••");
    expect(row).not.toHaveTextContent(/12,34|45,67/u);
  });

  it("requires confirmation to apply the preview and restores focus after undo", async () => {
    const load = vi.fn(async () => undefined);
    const setStatus = vi.fn();
    render(<RuleSettingsPanels categories={[category]} rules={[rule]} load={load} setStatus={setStatus} />);
    const test = screen.getByRole("button", {name: "Probar"});
    fireEvent.click(test);
    const preview = await screen.findByRole("dialog", {name: /Vista previa/});
    expect(preview).toHaveTextContent("2 cambios de 3 coincidencias");
    expect(preview).toHaveTextContent("1 movimiento · 1 operación bancaria · 1 fila CSV");
    expect(within(preview).getByRole("listitem")).toHaveTextContent("Supermercado");
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
    fireEvent.click(within(preview).getByRole("button", {name: "Aplicar cambios"}));
    const dialog = await screen.findByRole("dialog", {name: "¿Aplicar «Supermercado» al histórico?"});
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", {name: "Aplicar cambios"}));
    await waitFor(() => expect(apiMock.applyCategoryRule).toHaveBeenCalledWith(3, "a".repeat(64)));
    expect(apiMock.applyCategoryRule).toHaveBeenCalledOnce();
    expect(setStatus).toHaveBeenCalledWith("Regla aplicada a 3 registros.");
    expect(load).toHaveBeenCalledOnce();
    fireEvent.click(await screen.findByRole("button", {name: "Deshacer aplicación"}));
    await waitFor(() => expect(test).toHaveFocus());
    expect(apiMock.undoCategoryRule).toHaveBeenCalledWith(3, 7);
    expect(apiMock.undoCategoryRule).toHaveBeenCalledOnce();
    expect(setStatus).toHaveBeenCalledWith("Aplicación deshecha.");
  });

  it("requires a fresh preview if the rule changes during confirmation", async () => {
    const props = {categories: [category, secondCategory], load: vi.fn(), setStatus: vi.fn()};
    const view = render(<RuleSettingsPanels {...props} rules={[rule]} />);
    fireEvent.click(screen.getByRole("button", {name: "Probar"}));
    fireEvent.click(await screen.findByRole("button", {name: "Aplicar cambios"}));
    expect(await screen.findByRole("dialog", {name: /al histórico/})).toBeVisible();
    await act(async () => view.rerender(<RuleSettingsPanels {...props} rules={[{...rule, category: secondCategory}]} />));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Aplicar cambios"})).not.toBeInTheDocument();
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Probar"}));
    expect(await screen.findByRole("button", {name: "Aplicar cambios"})).toBeEnabled();
    expect(apiMock.previewCategoryRule).toHaveBeenCalledTimes(2);
    expect(apiMock.previewCategoryRule).toHaveBeenLastCalledWith(rule.id, secondCategory.id);
  });
});

describe("AdvancedCatalog", () => {
  beforeEach(() => resetCatalogScenario());

  it("opens exact category results and previews a compatible merge before allowing a reversible change", async () => {
    const onViewCategory = vi.fn();
    const onLocateCategory = vi.fn();
    const onRefresh = vi.fn(async () => undefined);
    const income = {...category, id: 21, name: "Salario", display_name: "Salario", kind: "income" as const};
    const inactive = {...category, id: 22, name: "Otra", display_name: "Otra", active: false};
    const impact = {ok: true, impact_version: "e".repeat(64), sources: [{category}], destination: secondCategory,
      totals: {transactions: 4, budgets: 0, bank_transactions: 1, imports: 1, predictions: 0, rules: 1},
      can_merge: true, budget_conflicts: [], rule_conflicts: []};
    apiMock.categoryUnused.mockResolvedValueOnce({categories: [secondCategory]});
    apiMock.previewCategoryMerge.mockResolvedValueOnce({...impact, impact_version: "f".repeat(64), can_merge: false, budget_conflicts: ["2026-03"]}).mockResolvedValue(impact);
    apiMock.mergeCategories.mockResolvedValue({ok: true, operation: {id: 12, reversible: true}, category: secondCategory});
    apiMock.undoCategoryMerge.mockResolvedValue({ok: true, partial: true});
    render(<AdvancedCatalog categories={[category, secondCategory, income, inactive]}
      onViewCategory={onViewCategory} onLocateCategory={onLocateCategory} onRefresh={onRefresh} />);
    fireEvent.click(screen.getByRole("button", {name: "Revisar sin uso"}));
    fireEvent.click(await within(document.querySelector<HTMLElement>(".catalog-maintenance")!).findByRole("button", {name: /Hogar/}));
    expect(onLocateCategory).toHaveBeenCalledWith(secondCategory.id);
    const menu = () => fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    menu();
    fireEvent.click(screen.getByRole("button", {name: "Ver movimientos"}));
    expect(onViewCategory).toHaveBeenCalledWith(category.id);
    menu();
    fireEvent.click(screen.getByRole("button", {name: "Fusionar con otra"}));
    const sheet = within(screen.getByRole("dialog"));
    const destination = sheet.getByLabelText("Categoría de destino");
    expect(sheet.getAllByRole("option")).toHaveLength(2);
    expect(sheet.getByRole("button", {name: "Ver impacto"})).toBeDisabled();
    const check = () => {
      fireEvent.change(destination, {target: {value: String(secondCategory.id)}});
      fireEvent.click(sheet.getByRole("button", {name: "Ver impacto"}));
    };
    check();
    expect(await sheet.findByRole("alert")).toHaveTextContent("2026-03");
    expect(sheet.getByRole("button", {name: "Confirmar fusión"})).toBeDisabled();
    expect(apiMock.mergeCategories).not.toHaveBeenCalled();
    fireEvent.change(destination, {target: {value: ""}});
    check();
    const confirm = await sheet.findByRole("button", {name: "Confirmar fusión"});
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(apiMock.mergeCategories).toHaveBeenCalledOnce();
    expect(apiMock.mergeCategories).toHaveBeenCalledWith([category.id], secondCategory.id, impact);
    fireEvent.click(await sheet.findByRole("button", {name: "Deshacer fusión"}));
    expect(await sheet.findByText(/deshecha en parte/)).toBeVisible();
    expect(apiMock.undoCategoryMerge).toHaveBeenCalledWith(12);
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("filters categories by activity, favorites and use", () => {
    const favorite = {...secondCategory, id: 5, name: "Favorita", display_name: "Favorita", is_favorite: true, transaction_count: 2};
    const inactive = {...secondCategory, id: 6, name: "Inactiva", display_name: "Inactiva", active: false, transaction_count: 1};
    const unused = {...secondCategory, id: 7, name: "Sin uso", display_name: "Sin uso", transaction_count: 0, child_count: 0};
    render(<AdvancedCatalog categories={[category, favorite, inactive, unused]} onRefresh={vi.fn(async () => undefined)} />);
    expect(screen.getByText("Comida")).toBeInTheDocument();
    expect(screen.getByText("Favorita")).toBeInTheDocument();
    expect(screen.queryByText("Inactiva")).not.toBeInTheDocument();
    selectCategoryFilter("Inactivas");
    expect(screen.getAllByText("Inactiva")).toHaveLength(1);
    expect(screen.queryByText("Comida")).not.toBeInTheDocument();
    selectCategoryFilter("Favoritas");
    expect(screen.getByText("Favorita")).toBeInTheDocument();
    expect(screen.queryByText("Comida")).not.toBeInTheDocument();
    expect(screen.queryByText("Inactiva")).not.toBeInTheDocument();
    selectCategoryFilter("Sin movimientos");
    expect(screen.getAllByText("Sin uso")).toHaveLength(1);
    expect(screen.queryByText("Comida")).not.toBeInTheDocument();
    selectCategoryFilter("Todas");
    expect(screen.getByText("Comida")).toBeInTheDocument();
    expect(screen.getByText("Favorita")).toBeInTheDocument();
    expect(screen.getAllByText("Inactiva")).toHaveLength(1);
    expect(screen.getAllByText("Sin uso")).toHaveLength(1);
  });

  it("searches categories by name and shows an empty result", () => {
    render(<AdvancedCatalog categories={[category, secondCategory]} onRefresh={vi.fn(async () => undefined)} />);
    const search = screen.getByLabelText("Buscar categorías");
    fireEvent.change(search, {target: {value: "Hogar"}});
    expect(screen.getByText("Hogar")).toBeInTheDocument();
    expect(screen.queryByText("Comida")).not.toBeInTheDocument();
    fireEvent.change(search, {target: {value: "No existe"}});
    expect(screen.getByText("No hay categorías para este filtro.")).toBeInTheDocument();
  });

  it("preserves the parent when filtering subcategories", () => {
    const child = {...secondCategory, id: 5, name: "Gas", display_name: "Comida · Gas", parent_id: category.id, transaction_count: 0, child_count: 0};
    render(<AdvancedCatalog categories={[category, child]} onRefresh={vi.fn(async () => undefined)} />);
    let rows = document.querySelectorAll(".catalog-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Comida");
    expect(rows[1]).toHaveTextContent("Gas");
    expect(rows[1]).toHaveStyle({"--catalog-depth": "1"});
    selectCategoryFilter("Sin movimientos");
    rows = document.querySelectorAll(".catalog-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Gas");
    expect(rows[0]).toHaveTextContent("Dentro de Comida");
    expect(rows[0]).toHaveStyle({"--catalog-depth": "1"});
  });

  it("keeps the hierarchy visible while filtering and clearing a search", () => {
    const childA = {...secondCategory, id: 10, name: "Supermercado", display_name: "Comida · Supermercado", parent_id: category.id, transaction_count: 8, child_count: 0};
    const childB = {...secondCategory, id: 11, name: "Restaurantes", display_name: "Comida · Restaurantes", parent_id: category.id, transaction_count: 4, child_count: 0};
    render(<AdvancedCatalog categories={[category, childA, childB]} onRefresh={vi.fn(async () => undefined)} />);
    expect(screen.getByText("Supermercado")).toBeInTheDocument();
    expect(screen.getByText("Restaurantes")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /Contraer|Expandir/})).not.toBeInTheDocument();
    const groupSearch = screen.getByLabelText("Buscar categorías");
    fireEvent.change(groupSearch, {target: {value: "Supermercado"}});
    expect(screen.getByText("Supermercado").closest(".catalog-row")).toHaveTextContent("Dentro de Comida");
    expect(screen.queryByText("Restaurantes")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Limpiar búsqueda de categorías"}));
    expect(groupSearch).toHaveValue("");
    expect(screen.getByText("Supermercado")).toBeVisible();
    expect(screen.getByText("Restaurantes")).toBeVisible();
  });

  it("filters by income or expense", () => {
    const incomeCategory: Category = {...secondCategory, id: 20, name: "Nómina", display_name: "Nómina", kind: "income"};
    render(<AdvancedCatalog categories={[category, incomeCategory]} onRefresh={vi.fn(async () => undefined)} />);
    expect(screen.getByText("Comida")).toBeInTheDocument();
    expect(screen.getByText("Nómina")).toBeInTheDocument();
    selectCategoryFilter("Ingresos");
    expect(screen.getByText("Nómina")).toBeInTheDocument();
    expect(screen.queryByText("Comida")).not.toBeInTheDocument();
    selectCategoryFilter("Gastos");
    expect(screen.getByText("Comida")).toBeInTheDocument();
    expect(screen.queryByText("Nómina")).not.toBeInTheDocument();
    selectCategoryFilter("Todos");
    expect(screen.getByText("Comida")).toBeInTheDocument();
    expect(screen.getByText("Nómina")).toBeInTheDocument();
  });

  it("manages favorite toggles, focus transfer on empty favorites, pending/error guards and deactivation confirmation", async () => {
    const onRefresh = vi.fn(async () => undefined);
    render(<AdvancedCatalog categories={[category]} onRefresh={onRefresh} />);
    const categoryRow = document.querySelector(".catalog-row") as HTMLElement;
    fireEvent.click(screen.getByRole("button", {name: "Marcar Comida como favorita"}));
    await waitFor(() => expect(apiMock.updateCategory).toHaveBeenCalledWith(2, {is_favorite: true}));
    await waitFor(() => expect(within(categoryRow).getByRole("status")).toHaveTextContent("Categoría marcada como favorita."));
    expect(screen.getAllByText("Categoría marcada como favorita.")).toHaveLength(1);
    fireEvent.click(within(categoryRow).getByRole("button", {name: "Acciones de Comida"}));
    const deactivate = within(categoryRow).getByRole("button", {name: "Desactivar"});
    deactivate.focus();
    fireEvent.click(deactivate);
    expect(await screen.findByText("¿Desactivar «Comida»?")).toBeInTheDocument();
    expect(screen.getByText("4 movimientos · 1 presupuesto · 1 regla · 0 importaciones")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Confirmar desactivación"}));
    await waitFor(() => expect(apiMock.deactivateCategory).toHaveBeenCalledWith(2));
    await waitFor(() => expect(within(screen.getByRole("region", {name: "Árbol de categorías"})).getByRole("status")).toHaveTextContent("Categoría desactivada; el histórico se conserva."));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(onRefresh).toHaveBeenCalledTimes(2);

    resetCatalogScenario();
    const favoriteCategory = {...category, is_favorite: true};
    let view!: ReturnType<typeof render>;
    const emptyFavRefresh = vi.fn(async () => {
      await act(async () => {
        view.rerender(<AdvancedCatalog categories={[]} onRefresh={emptyFavRefresh} />);
      });
    });
    view = render(<AdvancedCatalog categories={[favoriteCategory]} onRefresh={emptyFavRefresh} />);
    selectCategoryFilter("Favoritas");
    const favBtn = screen.getByRole("button", {name: "Quitar Comida de favoritas"});
    favBtn.focus();
    fireEvent.click(favBtn);
    const tree = screen.getByRole("region", {name: "Árbol de categorías"});
    await waitFor(() => expect(tree).toHaveFocus());
    expect(await screen.findByText("Categoría retirada de favoritas.")).toBeInTheDocument();
    expect(within(tree).getByRole("status")).toHaveTextContent("Categoría retirada de favoritas.");
    expect(screen.getByText("No hay categorías para este filtro.")).toBeInTheDocument();
    expect(favBtn).not.toBeInTheDocument();
    expect(apiMock.updateCategory).toHaveBeenCalledWith(category.id, {is_favorite: false});
    expect(screen.getAllByRole("status")).toHaveLength(1);

    resetCatalogScenario();
    let finishUpdate!: (value: {ok: true; category: Category}) => void;
    apiMock.updateCategory.mockImplementationOnce(() => new Promise((resolve) => {finishUpdate = resolve;}));
    const errFavRefresh = vi.fn().mockRejectedValueOnce(new Error("Refresh agotado."));
    render(<AdvancedCatalog categories={[category]} onRefresh={errFavRefresh} />);
    const errRow = document.querySelector(".catalog-row") as HTMLElement;
    const favoriteButton = screen.getByRole("button", {name: "Marcar Comida como favorita"});
    favoriteButton.focus();
    fireEvent.click(favoriteButton);
    expectPendingButton(favoriteButton);
    fireEvent.click(favoriteButton);
    expect(apiMock.updateCategory).toHaveBeenCalledOnce();
    finishUpdate({ok: true, category: {...category, is_favorite: true}});
    await waitFor(() => expect(within(errRow).getByRole("alert")).toHaveTextContent("La categoría se actualizó, pero no se pudo actualizar la lista."));
    await waitFor(() => expect(favoriteButton).toHaveFocus());
    apiMock.updateCategory.mockRejectedValueOnce(new Error("Guardado rechazado."));
    fireEvent.click(favoriteButton);
    await waitFor(() => expect(within(errRow).getByRole("alert")).toHaveTextContent("No se pudo actualizar la categoría favorita."));
    expect(apiMock.updateCategory).toHaveBeenCalledTimes(2);
    expect(favoriteButton).toHaveAccessibleName("Marcar Comida como favorita");
    expect(favoriteButton).toHaveFocus();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps favorites pinned when moving by buttons or dragging onto another group", async () => {
    const favorite = {...secondCategory, is_favorite: true};
    render(<AdvancedCatalog categories={[category, favorite]} onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", {name: "Ordenar"}));
    const rows = document.querySelectorAll(".catalog-row");
    expect(rows[0]).toHaveTextContent("Hogar");
    expect(screen.getByRole("button", {name: "Subir Hogar"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Bajar Comida"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Bajar Hogar"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Subir Comida"})).toBeDisabled();
    fireEvent.dragStart(rows[0]);
    await act(async () => { fireEvent.drop(rows[1]); });
    expect(screen.getByRole("alert")).toHaveTextContent("Las favoritas van primero. Arrastra la categoría dentro de su grupo.");
    expect(apiMock.categoryOrder).not.toHaveBeenCalled();
  });

  it("moves past hidden categories to the next visible sibling", async () => {
    const third = {...category, id: 8, name: "Comedor", display_name: "Comedor", sort_order: 3};
    apiMock.categoryOrder.mockResolvedValue({ok: true});
    render(<AdvancedCatalog categories={[category, secondCategory, third]} onRefresh={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Buscar categorías"), {target: {value: "Com"}});
    fireEvent.click(screen.getByRole("button", {name: "Ordenar"}));
    fireEvent.click(screen.getByRole("button", {name: "Bajar Comida"}));
    await screen.findByText("Orden de categorías guardado.");
    expect(document.querySelectorAll(".catalog-row")[0]).toHaveTextContent("Comedor");
    expect(apiMock.categoryOrder).toHaveBeenCalledWith([{id: 4, parent_id: null}, {id: 8, parent_id: null}, {id: 2, parent_id: null}]);
  });

  it("handles drag-and-drop and touch reordering, cross-level drop guards, pending locks, rollback, and refresh errors", async () => {
    const onRefresh = vi.fn(async () => undefined);
    apiMock.categoryOrder.mockResolvedValue({ok: true});
    render(<AdvancedCatalog categories={[category, secondCategory]} onRefresh={onRefresh} />);
    let rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    await waitFor(() => expect(apiMock.categoryOrder).toHaveBeenCalledWith([{id: 4, parent_id: null}, {id: 2, parent_id: null}]));
    const tree = screen.getByRole("region", {name: "Árbol de categorías"});
    expect(document.querySelectorAll(".catalog-row")[0]).toHaveTextContent("Hogar");
    await waitFor(() => expect(within(tree).getByRole("status")).toHaveTextContent("Orden de categorías guardado."));
    expect(screen.getAllByRole("status")).toHaveLength(1);

    resetCatalogScenario();
    let finishOrder!: (value: {ok: true}) => void;
    apiMock.categoryOrder.mockImplementationOnce(() => new Promise((resolve) => {finishOrder = resolve;}));
    render(<AdvancedCatalog categories={[category, secondCategory]} onRefresh={vi.fn(async () => undefined)} />);
    rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    expect(screen.getByRole("status")).toHaveTextContent("Guardando nuevo orden");
    const categoryRow = document.querySelector('.catalog-row[data-category-id="2"]') as HTMLElement;
    const menuTrigger = within(categoryRow).getByRole("button", {name: "Acciones de Comida"});
    fireEvent.click(menuTrigger);
    const moveUp = screen.getByRole("button", {name: "Subir posición"});
    const moveDown = screen.getByRole("button", {name: "Bajar posición"});
    expect(moveUp).toBeDisabled();
    expect(moveDown).toBeDisabled();
    menuTrigger.focus();
    fireEvent.click(moveUp);
    expect(menuTrigger).toHaveFocus();
    fireEvent.dragStart(rows[0]);
    fireEvent.drop(rows[1]);
    expect(apiMock.categoryOrder).toHaveBeenCalledOnce();
    finishOrder({ok: true});
    const lockTree = screen.getByRole("region", {name: "Árbol de categorías"});
    await waitFor(() => expect(within(lockTree).getByRole("status")).toHaveTextContent("Orden de categorías guardado."));
    expect(document.querySelectorAll(".catalog-row")[0]).toHaveTextContent("Hogar");
    apiMock.categoryOrder.mockRejectedValueOnce(new Error("Orden rechazado."));
    rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    await waitFor(() => expect(within(lockTree).getByRole("alert")).toHaveTextContent("No se pudo guardar el orden. Se restauró la posición anterior."));
    rows = document.querySelectorAll(".catalog-row");
    expect(apiMock.categoryOrder).toHaveBeenLastCalledWith([{id: 2, parent_id: null}, {id: 4, parent_id: null}]);
    expect(rows[0]).toHaveTextContent("Hogar");
    expect(rows[1]).toHaveTextContent("Comida");
    expect(screen.queryByRole("status")).toBeNull();

    resetCatalogScenario();
    const errRefresh = vi.fn().mockRejectedValueOnce(new Error("Recarga agotada."));
    apiMock.categoryOrder.mockResolvedValueOnce({ok: true});
    render(<AdvancedCatalog categories={[category, secondCategory]} onRefresh={errRefresh} />);
    rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    const errTree = screen.getByRole("region", {name: "Árbol de categorías"});
    await waitFor(() => expect(within(errTree).getByRole("alert")).toHaveTextContent("El orden se guardó, pero no se pudo actualizar la lista."));
    expect(apiMock.categoryOrder).toHaveBeenCalledOnce();
    expect(errRefresh).toHaveBeenCalledOnce();
    expect(document.querySelectorAll(".catalog-row")[0]).toHaveTextContent("Hogar");
    expect(document.querySelectorAll(".catalog-row")[1]).toHaveTextContent("Comida");
    apiMock.categoryOrder.mockRejectedValueOnce(new Error("Orden rechazado."));
    rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    await waitFor(() => expect(within(errTree).getByRole("alert")).toHaveTextContent("Se restauró la posición anterior."));
    expect(apiMock.categoryOrder).toHaveBeenCalledTimes(2);
    expect(apiMock.categoryOrder).toHaveBeenLastCalledWith([{id: 2, parent_id: null}, {id: 4, parent_id: null}]);
    expect(document.querySelectorAll(".catalog-row")[0]).toHaveTextContent("Hogar");
    expect(errRefresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status")).toBeNull();

    resetCatalogScenario();
    const child = {...secondCategory, parent_id: category.id, sort_order: 1};
    render(<AdvancedCatalog categories={[category, child]} onRefresh={vi.fn(async () => undefined)} />);
    rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[0]);
    await act(async () => { fireEvent.drop(rows[1]); });
    expect(apiMock.categoryOrder).not.toHaveBeenCalled();
    expect(within(screen.getByRole("region", {name: "Árbol de categorías"})).getByRole("alert")).toHaveTextContent("Solo puedes cambiar el orden dentro del mismo nivel.");
    expect(screen.queryByRole("status")).toBeNull();

    resetCatalogScenario();
    const onCreateCategory = vi.fn();
    apiMock.categoryOrder.mockResolvedValue({ok: true});
    render(
      <AdvancedCatalog
        categories={[category, secondCategory]}
        onRefresh={vi.fn(async () => undefined)}
        onCreateCategory={onCreateCategory}
      />,
    );
    fireEvent.click(screen.getByRole("button", {name: "Añadir subcategoría en Comida"}));
    expect(onCreateCategory).toHaveBeenCalledWith(category.id);
    const reorderToggle = screen.getByRole("button", {name: "Ordenar"});
    expect(reorderToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(reorderToggle);
    expect(screen.getByRole("button", {name: "Listo"})).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", {name: "Subir Comida"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "Subir Hogar"}));
    await waitFor(() => expect(apiMock.categoryOrder).toHaveBeenCalledWith([{id: 4, parent_id: null}, {id: 2, parent_id: null}]));
    expect(document.querySelectorAll(".catalog-row")[0]).toHaveTextContent("Hogar");
  });

  it("uses the refreshed parent after moving a category and cancels an escaped drag", async () => {
    apiMock.categoryOrder.mockResolvedValue({ok: true});
    const props = {onRefresh: vi.fn(async () => undefined)};
    const view = render(<AdvancedCatalog {...props} categories={[category, secondCategory]} />);
    const rows = document.querySelectorAll(".catalog-row");
    fireEvent.dragStart(rows[1]);
    fireEvent.keyDown(window, {key: "Escape"});
    fireEvent.drop(rows[0]);
    expect(apiMock.categoryOrder).not.toHaveBeenCalled();
    expect(screen.getByText("Reordenación cancelada.")).toHaveRole("status");
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    await screen.findByText("Orden de categorías guardado.");
    view.rerender(<AdvancedCatalog {...props} categories={[category, {...secondCategory, parent_id: category.id}]} />);
    expect(screen.getByText("Hogar").closest(".catalog-row")).toHaveStyle({"--catalog-depth": "1"});
    const group = screen.getByText("Comida").closest(".catalog-group");
    expect(group).toBeInTheDocument();
    expect(screen.getByText("Hogar").closest(".catalog-group")).toBe(group);
  });

  it("can request another deactivation preview immediately after Escape without reviving the first", async () => {
    let finish!: (value: {impact: {transactions: number}}) => void;
    apiMock.previewDeactivateCategory.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn()} />);
    const trigger = screen.getByRole("button", {name: "Acciones de Comida"});
    const request = () => {
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("button", {name: /Desactivar|Calculando impacto/}));
    };
    request();
    fireEvent.keyDown(screen.getByRole("button", {name: "Calculando impacto"}), {key: "Escape"});
    request();
    expect(apiMock.previewDeactivateCategory).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByText(/4 movimientos · 1 presupuesto/)).toBeVisible());
    await act(async () => finish({impact: {transactions: 77}}));
    expect(screen.queryByText(/77 movimientos/)).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("moves focus to the next inactive row after reactivation and respects subsequent user focus", async () => {
    let categories = [{...category, active: false}, {...secondCategory, active: false}];
    let finish!: (payload: {category: Category}) => void;
    apiMock.updateCategory.mockImplementation(() => new Promise((resolve) => {finish = resolve;}));
    let view!: ReturnType<typeof render>;
    const onRefresh = async (updated?: Category) => {
      if (!updated) throw new Error("Missing reactivation");
      categories = categories.map((item) => item.id === updated.id ? updated : item);
      view.rerender(<AdvancedCatalog categories={categories} onRefresh={onRefresh} />);
    };
    view = render(<AdvancedCatalog categories={categories} onRefresh={onRefresh} />);
    selectCategoryFilter("Inactivas");
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Comida"}));
    fireEvent.click(screen.getByRole("button", {name: "Reactivar"}));
    await act(async () => finish({category}));
    const other = screen.getByRole("button", {name: "Acciones de Hogar"});
    await waitFor(() => expect(other).toHaveFocus());
    fireEvent.click(other);
    fireEvent.click(screen.getByRole("button", {name: "Reactivar"}));
    const search = screen.getByLabelText("Buscar categorías");
    search.focus();
    await act(async () => finish({category: secondCategory}));
    expect(search).toHaveFocus();
  });

  it("summarizes maintenance checks, guards double clicks, and localizes maintenance errors", async () => {
    apiMock.categoryDuplicates.mockResolvedValueOnce({groups: []});
    apiMock.categoryUnused.mockResolvedValueOnce({categories: [secondCategory]});
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn(async () => undefined)} />);
    const maintenance = document.querySelector(".catalog-maintenance") as HTMLElement;
    fireEvent.click(screen.getByRole("button", {name: "Detectar duplicados"}));
    await waitFor(() => expect(within(maintenance).getByRole("status")).toHaveTextContent("0 posibles grupos duplicados detectados."));
    fireEvent.click(screen.getByRole("button", {name: "Revisar sin uso"}));
    await waitFor(() => expect(within(maintenance).getByRole("status")).toHaveTextContent("1 categoría sin uso."));
    apiMock.categoryDuplicates.mockRejectedValueOnce(new Error("Mantenimiento sin conexión."));
    fireEvent.click(screen.getByRole("button", {name: "Detectar duplicados"}));
    await waitFor(() => expect(within(maintenance).getByRole("alert")).toHaveTextContent("No se pudieron detectar duplicados."));
    expect(apiMock.categoryDuplicates).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).toBeNull();

    resetCatalogScenario();
    let finishDuplicates!: (value: {groups: unknown[]}) => void;
    apiMock.categoryDuplicates.mockImplementationOnce(() => new Promise((resolve) => {finishDuplicates = resolve;}));
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn(async () => undefined)} />);
    const lockMaintenance = document.querySelector(".catalog-maintenance") as HTMLElement;
    const duplicates = screen.getByRole("button", {name: "Detectar duplicados"});
    const unused = screen.getByRole("button", {name: "Revisar sin uso"});
    duplicates.focus();
    fireEvent.click(duplicates);
    expectPendingButton(duplicates);
    expect(unused).toHaveAttribute("aria-disabled", "true");
    expect(unused).not.toBeDisabled();
    fireEvent.click(duplicates);
    fireEvent.click(unused);
    expect(apiMock.categoryDuplicates).toHaveBeenCalledOnce();
    expect(apiMock.categoryUnused).not.toHaveBeenCalled();
    finishDuplicates({groups: [[category, {...category, id: 8}]]});
    await waitFor(() => expect(within(lockMaintenance).getByRole("status")).toHaveTextContent("1 posible grupo duplicado detectado."));
    expect(duplicates).toHaveFocus();
    apiMock.categoryUnused.mockRejectedValueOnce(new Error("Sin conexión."));
    unused.focus();
    fireEvent.click(unused);
    await waitFor(() => expect(within(lockMaintenance).getByRole("alert")).toHaveTextContent("No se pudieron revisar las categorías sin uso."));
    expect(unused).toHaveFocus();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("cancels stale category deactivation previews on blur, escape and row changes", async () => {
    let finishPreview!: (value: {ok: true; impact: Record<string, unknown>}) => void;
    apiMock.previewDeactivateCategory.mockImplementationOnce(() => new Promise((resolve) => {finishPreview = resolve;}));
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn(async () => undefined)} />);
    const categoryRow = document.querySelector(".catalog-row") as HTMLElement;
    const menuTrigger = within(categoryRow).getByRole("button", {name: "Acciones de Comida"});
    fireEvent.click(menuTrigger);
    const deactivate = within(categoryRow).getByRole("button", {name: "Desactivar"});
    deactivate.focus();
    fireEvent.click(deactivate);
    const previewButton = screen.getByRole("button", {name: "Calculando impacto"});
    expectPendingButton(previewButton);
    fireEvent.click(previewButton);
    expect(apiMock.previewDeactivateCategory).toHaveBeenCalledOnce();
    finishPreview({ok: true, impact: {transactions: 0, budgets: 0, rules: 0, imports: 0}});
    expect(await screen.findByText("0 movimientos · 0 presupuestos · 0 reglas · 0 importaciones")).toBeInTheDocument();
    expect(menuTrigger).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(apiMock.deactivateCategory).not.toHaveBeenCalled();
    apiMock.previewDeactivateCategory.mockRejectedValueOnce(new Error("Preview no disponible."));
    fireEvent.click(menuTrigger);
    const retry = within(categoryRow).getByRole("button", {name: "Desactivar"});
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(within(categoryRow).getByRole("alert")).toHaveTextContent("No se pudo calcular el impacto de la desactivación."));
    expect(screen.queryByText("¿Desactivar «Comida»?")).not.toBeInTheDocument();
    expect(menuTrigger).toHaveFocus();
    expect(screen.queryByRole("status")).toBeNull();

    resetCatalogScenario();
    apiMock.previewDeactivateCategory.mockImplementationOnce(() => new Promise((resolve) => {finishPreview = resolve;}));
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn(async () => undefined)} />);
    const escRow = document.querySelector(".catalog-row") as HTMLElement;
    const escTrigger = within(escRow).getByRole("button", {name: "Acciones de Comida"});
    fireEvent.click(escTrigger);
    const escDeactivate = within(escRow).getByRole("button", {name: "Desactivar"});
    escDeactivate.focus();
    fireEvent.click(escDeactivate);
    expect(screen.getByRole("button", {name: "Calculando impacto"})).toHaveFocus();
    fireEvent.keyDown(escDeactivate, {key: "Escape"});
    expect(escTrigger).toHaveFocus();
    finishPreview({ok: true, impact: {transactions: 3, budgets: 0, rules: 0, imports: 0}});
    await waitFor(() => expect(screen.queryByRole("button", {name: "Calculando impacto"})).not.toBeInTheDocument());
    expect(screen.queryByText("¿Desactivar «Comida»?")).not.toBeInTheDocument();
    expect(escTrigger).toHaveFocus();

    resetCatalogScenario();
    apiMock.previewDeactivateCategory.mockImplementationOnce(() => new Promise((resolve) => {finishPreview = resolve;}));
    render(<AdvancedCatalog categories={[category, secondCategory]} onRefresh={vi.fn(async () => undefined)} />);
    const [firstRow, secondRow] = Array.from(document.querySelectorAll(".catalog-row")) as HTMLElement[];
    fireEvent.click(within(firstRow).getByRole("button", {name: "Acciones de Comida"}));
    const firstDeactivate = within(firstRow).getByRole("button", {name: "Desactivar"});
    firstDeactivate.focus();
    fireEvent.click(firstDeactivate);
    const secondTrigger = within(secondRow).getByRole("button", {name: "Acciones de Hogar"});
    secondTrigger.focus();
    fireEvent.click(secondTrigger);
    expect(within(secondRow).getByRole("button", {name: "Acciones de Hogar"})).toHaveFocus();
    finishPreview({ok: true, impact: {transactions: 3, budgets: 0, rules: 0, imports: 0}});
    await waitFor(() => expect(within(firstRow).queryByRole("button", {name: "Calculando impacto"})).not.toBeInTheDocument());
    expect(screen.queryByText("¿Desactivar «Comida»?")).not.toBeInTheDocument();
    expect(secondTrigger).toHaveFocus();

    resetCatalogScenario();
    apiMock.previewDeactivateCategory.mockImplementationOnce(() => new Promise((resolve) => {finishPreview = resolve;}));
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn(async () => undefined)} />);
    const blurRow = document.querySelector(".catalog-row") as HTMLElement;
    fireEvent.click(within(blurRow).getByRole("button", {name: "Acciones de Comida"}));
    const blurDeactivate = within(blurRow).getByRole("button", {name: "Desactivar"});
    blurDeactivate.focus();
    fireEvent.click(blurDeactivate);
    const favoriteButton = within(blurRow).getByRole("button", {name: "Marcar Comida como favorita"});
    favoriteButton.focus();
    finishPreview({ok: true, impact: {transactions: 3, budgets: 0, rules: 0, imports: 0}});
    await waitFor(() => expect(within(blurRow).queryByRole("button", {name: "Calculando impacto"})).not.toBeInTheDocument());
    expect(screen.queryByText("¿Desactivar «Comida»?")).not.toBeInTheDocument();
    expect(favoriteButton).toHaveFocus();
  });

  it("locks category deactivation during confirmation and allows a retry", async () => {
    let finishDeactivation!: (value: {ok: true; category: Category}) => void;
    apiMock.deactivateCategory.mockImplementationOnce(() => new Promise((resolve) => {finishDeactivation = resolve;}));
    render(<AdvancedCatalog categories={[category]} onRefresh={vi.fn(async () => undefined)} />);
    const lockRow = document.querySelector(".catalog-row") as HTMLElement;
    const lockTrigger = within(lockRow).getByRole("button", {name: "Acciones de Comida"});
    fireEvent.click(lockTrigger);
    const lockDeactivate = within(lockRow).getByRole("button", {name: "Desactivar"});
    lockDeactivate.focus();
    fireEvent.click(lockDeactivate);
    const confirmButton = await screen.findByRole("button", {name: "Confirmar desactivación"});
    confirmButton.focus();
    fireEvent.click(confirmButton);
    const confirm = screen.getByRole("button", {name: "Desactivando…"});
    expectPendingButton(confirm);
    fireEvent.click(confirm);
    const cancel = screen.getByRole("button", {name: "Cancelar"});
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).not.toBeDisabled();
    fireEvent.click(cancel);
    expect(screen.getByText("¿Desactivar «Comida»?")).toBeInTheDocument();
    expect(apiMock.deactivateCategory).toHaveBeenCalledOnce();
    finishDeactivation({ok: true, category: {...category, active: false}});
    const tree = screen.getByRole("region", {name: "Árbol de categorías"});
    await waitFor(() => expect(within(tree).getByRole("status")).toHaveTextContent("Categoría desactivada; el histórico se conserva."));
    await waitFor(() => expect(tree).toHaveFocus());
    apiMock.deactivateCategory.mockRejectedValueOnce(new Error("No se pudo guardar."));
    fireEvent.click(lockTrigger);
    const retryDeactivate = within(lockRow).getByRole("button", {name: "Desactivar"});
    retryDeactivate.focus();
    fireEvent.click(retryDeactivate);
    const retryConfirm = await screen.findByRole("button", {name: "Confirmar desactivación"});
    retryConfirm.focus();
    fireEvent.click(retryConfirm);
    await waitFor(() => expect(within(screen.getByText("¿Desactivar «Comida»?").closest(".inline-confirm") as HTMLElement).getByRole("alert")).toHaveTextContent("No se pudo desactivar la categoría. La confirmación sigue disponible."));
    expect(retryConfirm).toHaveFocus();
    fireEvent.click(retryConfirm);
    await waitFor(() => expect(apiMock.deactivateCategory).toHaveBeenCalledTimes(3));
    expect(apiMock.deactivateCategory).toHaveBeenLastCalledWith(category.id);
    expect(await within(tree).findByRole("status")).toHaveTextContent("Categoría desactivada; el histórico se conserva.");
    expect(retryConfirm).not.toBeInTheDocument();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("restores focus to the category tree after a failed refresh", async () => {
    const refErrOnRefresh = vi.fn().mockRejectedValue(new Error("Bootstrap sin conexión."));
    render(<AdvancedCatalog categories={[category]} onRefresh={refErrOnRefresh} />);
    const refErrRow = document.querySelector(".catalog-row") as HTMLElement;
    fireEvent.click(within(refErrRow).getByRole("button", {name: "Acciones de Comida"}));
    const refErrDeactivate = within(refErrRow).getByRole("button", {name: "Desactivar"});
    refErrDeactivate.focus();
    fireEvent.click(refErrDeactivate);
    const confirm = await screen.findByRole("button", {name: "Confirmar desactivación"});
    fireEvent.click(confirm);
    const refErrTree = screen.getByRole("region", {name: "Árbol de categorías"});
    await waitFor(() => expect(within(refErrTree).getByRole("alert")).toHaveTextContent("La categoría se desactivó, pero no se pudo actualizar la lista."));
    await waitFor(() => expect(refErrTree).toHaveFocus());
    expect(apiMock.deactivateCategory).toHaveBeenCalledOnce();
    expect(confirm).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("CategoryEditor", () => {
  beforeEach(() => resetBaseMocks());

  function CategoryForm(props: Parameters<typeof useCategoryEditor>[0]) {
    const editor = useCategoryEditor(props);
    return <>
      <button onClick={() => editor.edit()}>Nueva categoría</button>
      <button onClick={() => editor.edit(undefined, props.categories[0].id)}>Subcategoría</button>
      <button onClick={() => editor.edit(undefined, null)}>Sin padre</button>
      {props.categories.map((item) => <button key={item.id} onClick={() => editor.edit(item)}>{item.name}</button>)}
      <CategoryEditor {...editor} />
    </>;
  }

  const renderCategoryForm = (load = vi.fn(async () => undefined), setStatus = vi.fn()) => {
    render(<CategoryForm categories={[category, secondCategory]} load={load} setStatus={setStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    return {load, setStatus};
  };

  it("inherits the income parent's type and color and clears an explicit parent", () => {
    const income: Category = {...category, kind: "income"};
    render(<CategoryForm categories={[income, secondCategory]} load={vi.fn()} setStatus={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", {name: "Subcategoría"}));
    expect(screen.getByLabelText("Categoría principal")).toHaveValue(String(income.id));
    expect(screen.getByLabelText("Tipo")).toHaveValue(income.kind);
    expect(screen.getByLabelText("Color")).toHaveValue(income.color);
    fireEvent.click(screen.getByRole("button", {name: "Sin padre"}));
    expect(screen.getByLabelText("Categoría principal")).toHaveValue("");
  });

  it("requires a category name and guards against duplicate saves", async () => {
    let completeCreate!: () => void;
    apiMock.createCategory.mockImplementation(() => new Promise((resolve) => {
      completeCreate = () => resolve({ok: true, category: {...category, name: "Hogar", display_name: "Hogar"}});
    }));
    const {load, setStatus} = renderCategoryForm();
    const name = await screen.findByLabelText("Nombre");
    const save = screen.getByRole("button", {name: "Guardar categoría"});
    expect(name).toBeRequired();
    expect(save).toBeDisabled();
    fireEvent.change(name, {target: {value: "Hogar"}});
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.createCategory).toHaveBeenCalledOnce());
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toBeEnabled();
    expect(save).toHaveTextContent("Guardando categoría");
    fireEvent.click(save);
    expect(apiMock.createCategory).toHaveBeenCalledOnce();
    completeCreate();
    await waitFor(() => expect(setStatus).toHaveBeenCalledWith("Categoría creada."));
    expect(load).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue("");
  });

  it("isolates new and edited drafts when switching categories", () => {
    renderCategoryForm();
    const draftName = screen.getByLabelText("Nombre");
    fireEvent.change(draftName, {target: {value: "Borrador nuevo"}});
    fireEvent.click(screen.getByRole("button", {name: "Comida"}));
    expect(draftName).toHaveValue("Comida");
    fireEvent.change(draftName, {target: {value: "Comida editada"}});
    fireEvent.click(screen.getByRole("button", {name: "Hogar"}));
    expect(draftName).toHaveValue("Hogar");
    fireEvent.click(screen.getByRole("button", {name: "Comida"}));
    expect(draftName).toHaveValue("Comida editada");
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    expect(draftName).toHaveValue("Borrador nuevo");
    expect(apiMock.createCategory).not.toHaveBeenCalled();
    expect(apiMock.updateCategory).not.toHaveBeenCalled();
  });

  it("keeps the catalog activation state when a draft is saved after a refresh", async () => {
    const props = {load: vi.fn(async () => undefined), setStatus: vi.fn()};
    const {rerender} = render(<CategoryForm {...props} categories={[category]} />);
    fireEvent.click(screen.getByRole("button", {name: "Comida"}));
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Comida editada"}});
    const inactive = {...category, active: false};
    rerender(<CategoryForm {...props} categories={[inactive]} />);
    apiMock.updateCategory.mockResolvedValue({ok: true, category: inactive});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(props.load).toHaveBeenCalledOnce());
    expect(apiMock.updateCategory).toHaveBeenCalledWith(category.id, expect.objectContaining({name: "Comida editada", active: false}));
  });

  it("keeps the current editor while a category save is pending", async () => {
    let completePending!: () => void;
    const pendingSetStatus = vi.fn();
    const pendingLoad = vi.fn(async () => undefined);
    apiMock.createCategory.mockImplementationOnce(() => new Promise((resolve) => {
      completePending = () => resolve({ok: true, category: {...category, id: 8, name: "Nueva", display_name: "Nueva"}});
    }));
    renderCategoryForm(pendingLoad, pendingSetStatus);
    const pendingName = await screen.findByLabelText("Nombre");
    fireEvent.change(pendingName, {target: {value: "Nueva"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.createCategory).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", {name: "Comida"}));
    expect(pendingName).toBeDisabled();
    expect(pendingName).toHaveValue("Nueva");
    expect(pendingSetStatus).toHaveBeenCalledWith("Espera a que termine el guardado de la categoría antes de cambiar de editor.");
    expect(apiMock.updateCategory).not.toHaveBeenCalled();
    completePending();
    await waitFor(() => expect(pendingSetStatus).toHaveBeenCalledWith("Categoría creada."));
  });

  it("handles creation errors, refresh failure separation, and editing existing categories preserving untouched fields", async () => {
    apiMock.createCategory.mockRejectedValueOnce(new Error("Ya existe una categoría con ese nombre."));
    renderCategoryForm();
    const name = await screen.findByLabelText("Nombre");
    fireEvent.change(name, {target: {value: "Comida"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Ya existe una categoría con ese nombre.");
    expect(name).toHaveValue("Comida");
    expect(screen.getByRole("button", {name: "Guardar categoría"})).toBeEnabled();

    resetBaseMocks();
    const load = vi.fn().mockRejectedValue(new Error("Ajustes no refrescados."));
    const setStatus = vi.fn();
    apiMock.createCategory.mockResolvedValue({ok: true, category: {...category, name: "Hogar", display_name: "Hogar"}});
    renderCategoryForm(load, setStatus);
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Hogar"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("La categoría se creó, pero no se pudo actualizar la lista.");
    expect(setStatus).toHaveBeenCalledWith("Categoría creada.");
    expect(apiMock.createCategory).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue("");
    expect(screen.getByRole("button", {name: "Guardar categoría"})).toBeDisabled();

    resetBaseMocks();
    const editLoad = vi.fn(async () => undefined);
    const editSetStatus = vi.fn();
    apiMock.updateCategory.mockResolvedValue({ok: true, category: {...category, name: "Alimentación", display_name: "Alimentación"}});
    render(<CategoryForm categories={[category]} load={editLoad} setStatus={editSetStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Comida"}));
    expect(await screen.findByRole("heading", {name: "Editar categoría"})).toBeInTheDocument();
    expect(await screen.findByLabelText("Nombre")).toHaveValue("Comida");
    expect(screen.getByLabelText("Tipo")).toHaveValue("expense");
    expect(screen.getByLabelText("Categoría principal")).toHaveValue("");
    expect(screen.getByLabelText("Color")).toHaveValue("#ff9500");
    fireEvent.change(screen.getByLabelText("Nombre"), {target: {value: "Alimentación"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.updateCategory).toHaveBeenCalledWith(2, expect.objectContaining({
      name: "Alimentación",
      kind: "expense",
      parent: "",
      color: "#ff9500",
      icon: "",
      active: true,
      exclude_from_analytics: false,
    })));
    expect(editSetStatus).toHaveBeenCalledWith("Categoría actualizada.");
    expect(editLoad).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue("");
  });
});

describe("AutomationsView", () => {
  it("offers a localized retry when a rule response is missing", async () => {
    resetAutomationsScenario();
    apiMock.categoryRules.mockResolvedValueOnce(null);
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudieron cargar las automatizaciones.");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByText("Supermercado → Comida")).toBeVisible();
  });

  beforeEach(() => resetAutomationsScenario());

  it("renders rules and conflicts without removed Ollama/LLM controls and supports retry", async () => {
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByRole("heading", {name: "Reglas"})).toBeInTheDocument();
    expect(screen.queryByLabelText("IA para sugerencias")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Autoaplicar sugerencias de IA")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Umbral de confianza")).not.toBeInTheDocument();
    expect(apiMock.automation).not.toHaveBeenCalled();
    expect(screen.getByText("Supermercado ↔ Mercado")).toBeInTheDocument();
    expect(await screen.findByText("Supermercado → Comida")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Probar"})).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Nueva categoría"})).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Nueva regla"})).toBeInTheDocument();
    expect(screen.queryByRole("heading", {name: "Automatizaciones"})).not.toBeInTheDocument();

    resetAutomationsScenario();
    apiMock.categoryRules.mockRejectedValueOnce(new Error("Reglas fuera de línea"));
    apiMock.categoryRuleConflicts.mockResolvedValue({conflicts: []});
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByText("Reglas fuera de línea")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByText("Supermercado → Comida")).toBeInTheDocument();
    expect(screen.queryByRole("heading", {name: "Conflictos a revisar"})).not.toBeInTheDocument();
  });

  it("does not reopen a successful rule deletion if the follow-up read fails", async () => {
    apiMock.deleteCategoryRule.mockResolvedValueOnce({ok: true});
    apiMock.categoryRules.mockResolvedValueOnce({rules: [rule]}).mockRejectedValueOnce(new Error("Sin respuesta"));
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=rules" />);
    fireEvent.click(await screen.findByRole("button", {name: "Eliminar"}));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", {name: "Eliminar regla"}));
    expect(await screen.findByText("La regla se eliminó, pero no se pudo actualizar la lista.")).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(apiMock.deleteCategoryRule).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", {name: "Eliminar"})).not.toBeInTheDocument();
    expect(screen.queryByText("Supermercado ↔ Mercado")).not.toBeInTheDocument();
  });

  it("handles rule deep-links, draft preservation, pending save/retry, and rule create/edit persistence", async () => {
    resetAutomationsScenario("/?tab=automations&focus=new-rule");
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    const description = await screen.findByLabelText("Texto a reconocer");
    expect(description).toHaveFocus();
    expect(screen.getByLabelText("Coincidencia")).toBeVisible();
    expect(screen.getByLabelText("Aplicar en")).toHaveDisplayValue("Todas las cuentas");
    expect(screen.getByLabelText("Importe mínimo")).toBeInTheDocument();
    expect(screen.getByLabelText("Importe máximo")).toBeInTheDocument();

    resetAutomationsScenario("/?tab=automations&focus=rules");
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByRole("region", {name: "Reglas"})).toHaveFocus();
    const ruleLabel = await screen.findByText("Supermercado → Comida");
    expect(ruleLabel.closest(".list-card")).toHaveTextContent("Todas las cuentas");

    resetAutomationsScenario("/?tab=automations&rule=3");
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    const editDescription = await screen.findByLabelText("Texto a reconocer");
    expect(editDescription).toHaveValue("Supermercado");
    expect(editDescription).toHaveFocus();
    expect(screen.getByLabelText("Coincidencia")).toBeVisible();

    resetAutomationsScenario("/?tab=settings&settings_section=classification&rule=3");
    const otherRule = {...rule, id: 5, description: "Mercado", category: secondCategory};
    apiMock.categoryRules.mockResolvedValue({rules: [rule, otherRule]});
    const {rerender} = render(<AutomationsView categories={[category, secondCategory]} accounts={[account]} routeKey={window.location.href} />);
    const renderAtRoute = (routeKey: string) => rerender(<AutomationsView categories={[category, secondCategory]} accounts={[account]} routeKey={routeKey} />);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Borrador de Supermercado"}});
    window.history.replaceState({}, "", "/?tab=settings&settings_section=classification&rule=5");
    renderAtRoute(window.location.href);
    await waitFor(() => expect(screen.getByLabelText("Texto a reconocer")).toHaveValue("Mercado"));
    window.history.replaceState({}, "", "/?tab=settings&settings_section=classification&rule=999");
    renderAtRoute(window.location.href);
    expect(await screen.findByText("Regla no disponible")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("Texto a reconocer")).toBeNull());
    expect(apiMock.updateCategoryRule).not.toHaveBeenCalled();
    window.history.replaceState({}, "", "/?tab=settings&settings_section=classification&rule=3");
    renderAtRoute(window.location.href);
    await waitFor(() => expect(screen.getByLabelText("Texto a reconocer")).toHaveValue("Borrador de Supermercado"));

    resetAutomationsScenario("/?tab=automations&focus=new-rule");
    let rejectCreate!: (reason: Error) => void;
    const pendingCreatedRule = {...rule, description: "Regla en espera"};
    apiMock.createCategoryRule.mockImplementationOnce(() => new Promise((_, reject) => {rejectCreate = reject;})).mockResolvedValueOnce({ok: true, rule: pendingCreatedRule});
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    const pendingDesc = await screen.findByLabelText("Texto a reconocer");
    fireEvent.change(pendingDesc, {target: {value: pendingCreatedRule.description}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: String(category.id)}});
    const save = screen.getByRole("button", {name: "Guardar regla"});
    const form = pendingDesc.closest("form")!;
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.createCategoryRule).toHaveBeenCalledOnce());
    expect(form).toHaveAttribute("aria-busy", "true");
    expectPendingButton(save);
    expect(pendingDesc).toBeDisabled();
    fireEvent.click(save);
    expect(apiMock.createCategoryRule).toHaveBeenCalledOnce();
    rejectCreate(new Error("No se pudo crear la regla."));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo guardar la regla. Puedes volver a intentarlo.");
    expect(pendingDesc).toHaveValue("Regla en espera");
    expect(save).toHaveFocus();
    fireEvent.click(save);
    expect(await screen.findByRole("status")).toHaveTextContent("Regla de categoría creada.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", {name: "Nueva regla"})).toHaveFocus();

    resetAutomationsScenario("/?tab=automations&focus=new-rule");
    const createdRule = {...rule, description: "Compra local", match_mode: "starts_with" as const, account, amount_min: 12.34, amount_max: 45.67, active: false};
    apiMock.categoryRules.mockResolvedValueOnce({rules: []}).mockResolvedValue({rules: [createdRule]});
    apiMock.createCategoryRule.mockResolvedValue({ok: true, rule: createdRule});
    apiMock.updateCategoryRule.mockResolvedValue({ok: true, rule: {...createdRule, amount_max: 50}});
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Compra local"}});
    expect(screen.getByLabelText("Coincidencia")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Coincidencia"), {target: {value: "starts_with"}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: "2"}});
    fireEvent.change(screen.getByLabelText("Aplicar en"), {target: {value: "1"}});
    fireEvent.change(screen.getByLabelText("Importe mínimo"), {target: {value: "12.34"}});
    fireEvent.change(screen.getByLabelText("Importe máximo"), {target: {value: "45.67"}});
    fireEvent.click(screen.getByLabelText("Regla activa"));
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    await waitFor(() => expect(apiMock.createCategoryRule).toHaveBeenCalledWith(expect.objectContaining({
      description: "Compra local",
      kind: "expense",
      category: "2",
      match_mode: "starts_with",
      account: "1",
      amount_min: "12.34",
      amount_max: "45.67",
      active: false,
    })));
    const ruleRow = await screen.findByText("Compra local → Comida");
    expect(ruleRow.closest(".list-card")).toHaveTextContent("Cuenta diaria");
    expect(ruleRow.closest(".list-card")).not.toHaveTextContent("Todas las cuentas");
    fireEvent.click(within(ruleRow.closest(".list-card")!).getByRole("button", {name: "Editar"}));
    expect(screen.getByLabelText("Aplicar en")).toHaveDisplayValue("Cuenta diaria");
    fireEvent.change(screen.getByLabelText("Importe máximo"), {target: {value: "50"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    await waitFor(() => expect(apiMock.updateCategoryRule).toHaveBeenCalledWith(3, expect.objectContaining({
      account: "1",
      amount_min: "12.34",
      amount_max: "50",
      active: false,
    })));
  });

  it.each([false, true])("shows the inactive rule account and requires an explicit replacement (listed: %s)", async (listed) => {
    const inactive = {...account, active: false};
    const active = {...account, id: 8, name: "Otra cuenta"};
    apiMock.categoryRules.mockResolvedValueOnce({rules: [{...rule, account: inactive}]});
    apiMock.updateCategoryRule.mockResolvedValueOnce({rule});
    render(<AutomationsView categories={[category]} accounts={listed ? [inactive, active] : [active]}
      routeKey="http://localhost/?rule=3" />);
    const field = await screen.findByLabelText("Aplicar en");
    expect(field).toHaveDisplayValue("Inactiva · Cuenta diaria");
    expect(field).toHaveAccessibleDescription(/Elige otra o selecciona «Todas las cuentas»/);
    expect(within(field).getByRole("option", {name: active.name})).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Texto a reconocer"), {target: {value: "Texto nuevo"}});
    expect(screen.getByRole("button", {name: "Guardar regla"})).toBeDisabled();
    fireEvent.submit(field.closest("form")!);
    expect(apiMock.updateCategoryRule).not.toHaveBeenCalled();
    fireEvent.change(field, {target: {value: ""}});
    expect(field).toHaveDisplayValue("Todas las cuentas");
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    await waitFor(() => expect(apiMock.updateCategoryRule).toHaveBeenCalledWith(rule.id,
      expect.objectContaining({description: "Texto nuevo", account: ""})));
    expect(apiMock.updateCategoryRule).toHaveBeenCalledOnce();
  });

  it("keeps the confirmed edit after a failed reload without reopening the closed preview", async () => {
    apiMock.categoryRules.mockResolvedValueOnce({rules: [rule]}).mockRejectedValueOnce(new Error("Sin respuesta"));
    apiMock.previewCategoryRule.mockResolvedValueOnce({result: {transactions: 1, bank_rows: 0, csv_rows: 0, changes: 1, total: 1, examples: []}});
    apiMock.updateCategoryRule.mockResolvedValueOnce({rule: {...rule, description: "Mercado nuevo"}});
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=rules" />);
    fireEvent.click(await screen.findByRole("button", {name: "Probar"}));
    expect(await screen.findByRole("button", {name: "Aplicar cambios"})).toBeEnabled();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar vista previa"}));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    fireEvent.change(screen.getByLabelText("Texto a reconocer"), {target: {value: "Mercado nuevo"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    expect(await screen.findByText("La regla se guardó, pero no se pudo actualizar la lista.")).toBeVisible();
    expect(screen.getByText(/Mercado nuevo →/)).toBeVisible();
    expect(screen.getByRole("button", {name: "Editar"})).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("button", {name: "Aplicar cambios"})).not.toBeInTheDocument());
    expect(apiMock.updateCategoryRule).toHaveBeenCalledOnce();
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
    expect(apiMock.categoryRuleApplications).toHaveBeenCalledOnce();
  });

  it("keeps the editor selected by navigation while a different rule finishes saving", async () => {
    resetAutomationsScenario("/?tab=automations&rule=3");
    const other = {...rule, id: 5, description: "Mercado"};
    apiMock.categoryRules.mockResolvedValue({rules: [rule, other]});
    let finish!: (value: {ok: true; rule: typeof rule}) => void;
    apiMock.updateCategoryRule.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const at = (id: number) => <AutomationsView categories={[category]} accounts={[account]} routeKey={"http://localhost/?tab=automations&rule=" + id} />;
    const panel = render(at(3));
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Tienda"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    expect(apiMock.updateCategoryRule).toHaveBeenCalledOnce();
    panel.rerender(at(5));
    await waitFor(() => expect(screen.getByLabelText("Texto a reconocer")).toHaveValue("Mercado"));
    await act(async () => finish({ok: true, rule: {...rule, description: "Tienda"}}));
    expect(screen.getByLabelText("Texto a reconocer")).toHaveValue("Mercado");
  });

  it.each([false, true])("settles a save after remount without deleting a newer draft (%s)", async (editAgain) => {
    let finish!: (value: {rule: CategoryRule}) => void;
    apiMock.createCategoryRule.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const page = <AutomationsView categories={[category]} routeKey="http://localhost/?focus=new-rule" />;
    const first = render(page);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Tienda"}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: String(category.id)}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    first.unmount();

    const next = render(page);
    const field = await screen.findByDisplayValue("Tienda");
    if (editAgain) fireEvent.change(field, {target: {value: "Tienda de barrio"}});
    await act(async () => finish({rule}));
    if (editAgain) {
      expect(screen.getByLabelText("Texto a reconocer")).toHaveValue("Tienda de barrio");
      expect(await screen.findByText(/se conservó el borrador más reciente/)).toBeVisible();
    } else {
      expect(await screen.findByText("Regla guardada y lista actualizada.")).toBeVisible();
    }
    next.unmount();
    render(page);
    expect(await screen.findByLabelText("Texto a reconocer")).toHaveValue(editAgain ? "Tienda de barrio" : "");
    expect(apiMock.createCategoryRule).toHaveBeenCalledOnce();
  });

  it("ignores a previous session's pending save when the next session edits the same rule", async () => {
    let finish!: (value: {rule: CategoryRule}) => void;
    apiMock.updateCategoryRule.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const page = <AutomationsView categories={[category]} routeKey={"http://localhost/?tab=automations&rule=" + rule.id} />;
    const first = render(page);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Tienda"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    await clearSession();
    first.unmount();
    render(page);
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Tienda"}});
    await act(async () => finish({rule}));
    expect(screen.getByLabelText("Texto a reconocer")).toHaveValue("Tienda");
  });

  it("does not submit unexpected fields restored from session storage", async () => {
    const draft = {description: "Tienda", kind: "expense", category: "2", account: "", priority: "1",
      match_mode: "exact", amount_min: "", amount_max: "", active: true, id: 887, is_admin: true};
    sessionStorage.setItem("mis-cuentas:settings:category-rule-drafts", JSON.stringify({savedAt: Date.now(), drafts: [["new", draft]]}));
    apiMock.createCategoryRule.mockResolvedValueOnce({rule});
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=new-rule" />);
    const field = await screen.findByLabelText("Texto a reconocer");
    fireEvent.change(field, {target: {value: "Compras"}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: "2"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    await waitFor(() => expect(apiMock.createCategoryRule).toHaveBeenCalledOnce());
    expect(apiMock.createCategoryRule.mock.calls[0][0]).not.toHaveProperty("id");
    expect(apiMock.createCategoryRule.mock.calls[0][0]).not.toHaveProperty("is_admin");
  });

  it("retains a completed history undo after remount", async () => {
    let historyItem: CategoryRuleApplication = {
      id: 17,
      rule_id: 3,
      rule_description: "Regla Mercado demo",
      applied_at: "2026-10-23T12:00:00Z",
      status: "completed",
      reversible: true,
      target_category_id: category.id,
      transactions: 2,
      bank_rows: 1,
      csv_rows: 0,
      total: 3,
    };
    apiMock.categoryRuleApplications.mockImplementation(async () => ({applications: [historyItem], next_offset: null}));
    apiMock.undoCategoryRule.mockImplementation(async () => {
      historyItem = {...historyItem, status: "undone", reversible: false};
      return {ok: true, partial: false};
    });
    const refresh = vi.fn(async () => undefined);
    const first = render(<AutomationsView categories={[category]} accounts={[account]} onCategoriesChanged={refresh} />);
    expect(await screen.findByRole("heading", {name: "Historial de aplicaciones"})).toBeInTheDocument();
    expect(await screen.findByText("Regla Mercado demo")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Deshacer aplicación"}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Deshecha"})).toBeInTheDocument());
    expect(apiMock.undoCategoryRule).toHaveBeenCalledWith(3, 17);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    first.unmount();
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByText("Regla Mercado demo")).toBeInTheDocument();
    expect(await screen.findByRole("button", {name: "Deshecha"})).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Deshacer aplicación"})).not.toBeInTheDocument();
  });

  it("ignores a preview that arrives after the rule changed", async () => {
    let finish!: (value: unknown) => void;
    apiMock.previewCategoryRule.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    apiMock.categoryRules.mockResolvedValueOnce({rules: [rule]}).mockResolvedValueOnce({rules: [{...rule, description: "Mercado nuevo"}]});
    apiMock.updateCategoryRule.mockResolvedValueOnce({ok: true, rule: {...rule, description: "Mercado nuevo"}});
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=rules" />);
    fireEvent.click(await screen.findByRole("button", {name: "Probar"}));
    const ruleRow = within(document.querySelector<HTMLElement>(".rule-catalog")!);
    fireEvent.click(ruleRow.getByRole("button", {name: "Editar"}));
    fireEvent.change(await screen.findByLabelText("Texto a reconocer"), {target: {value: "Mercado nuevo"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar regla"}));
    expect(await screen.findByText(/Mercado nuevo →/)).toBeVisible();
    await act(async () => finish({result: {transactions: 1, bank_rows: 0, csv_rows: 0, changes: 1, total: 1, examples: []}}));
    expect(screen.queryByRole("dialog", {name: /Vista previa/})).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Aplicar cambios"})).not.toBeInTheDocument();
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
  });

  it("retires a stale historical preview, protects limits in private mode and requires a fresh test", async () => {
    const changed = "Las coincidencias han cambiado. Vuelve a probar la regla.";
    const version = "8".repeat(64);
    apiMock.categoryRules.mockResolvedValue({rules: [{...rule, amount_min: 31.52, amount_max: 52.15}]});
    apiMock.previewCategoryRule.mockResolvedValueOnce({result: {
      transactions: 1, bank_rows: 0, csv_rows: 0, changes: 1, total: 1, examples: [], impact_version: version,
    }});
    apiMock.applyCategoryRule.mockRejectedValueOnce(new ApiError(changed, 409));
    render(<AutomationsView categories={[category]} privateAmounts routeKey="http://localhost/?focus=rules" />);
    const trial = await screen.findByRole("button", {name: "Probar"});
    expect(screen.queryByText(/31[,.]52|52[,.]15/)).toBeNull();
    fireEvent.click(trial);
    expect(apiMock.previewCategoryRule).toHaveBeenCalledWith(rule.id, rule.category.id);
    fireEvent.click(await screen.findByRole("button", {name: "Aplicar cambios"}));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Aplicar cambios"}));
    expect(await screen.findByText(changed)).toBeVisible();
    expect(apiMock.applyCategoryRule).toHaveBeenCalledWith(rule.id, version);
    expect(screen.queryByRole("button", {name: "Aplicar cambios"})).toBeNull();
    expect(screen.queryByRole("button", {name: "Deshacer aplicación"})).toBeNull();
    expect(screen.getByRole("button", {name: "Probar"})).toBeEnabled();
  });

  it("closes the first preview and disables apply for a second result with no changes", async () => {
    let finish!: (value: unknown) => void;
    const result = {transactions: 1, bank_rows: 0, csv_rows: 0, changes: 1, total: 1, examples: []};
    apiMock.previewCategoryRule.mockResolvedValueOnce({result})
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=rules" />);
    const test = await screen.findByRole("button", {name: "Probar"});
    fireEvent.click(test);
    expect(await screen.findByRole("button", {name: "Aplicar cambios"})).toBeEnabled();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar vista previa"}));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(test).toHaveFocus();
    fireEvent.click(test);
    expect(screen.queryByRole("button", {name: "Aplicar cambios"})).not.toBeInTheDocument();
    await act(async () => finish({result: {...result, changes: 0}}));
    expect(await screen.findByRole("button", {name: "Aplicar cambios"})).toBeDisabled();
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
  });

  it("groups repeated example names without touching the totals and closes the preview before opening the queue", async () => {
    const onReviewRule = vi.fn();
    const examples = ["Café", "Café", "Café Sur"].map((description) => ({description, amount: "12.45"}));
    apiMock.previewCategoryRule.mockResolvedValueOnce({result: {transactions: 1, bank_rows: 1, csv_rows: 1, total: 3, changes: 3, examples}});
    render(<AutomationsView categories={[category]} privateAmounts onReviewRule={onReviewRule} />);
    fireEvent.click(await screen.findByRole("button", {name: "Probar"}));
    const sheet = await screen.findByRole("dialog", {name: /Vista previa/});
    expect(sheet).toHaveTextContent("3 cambios de 3 coincidencias");
    const rows = within(sheet).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("×2");
    expect(sheet).not.toHaveTextContent(/12[,.]45/);
    fireEvent.click(within(sheet).getByRole("button", {name: "Ver solo los pendientes en Revisión"}));
    expect(onReviewRule).toHaveBeenCalledWith(rule.id);
    expect(sheet).not.toBeInTheDocument();
    expect(apiMock.applyCategoryRule).not.toHaveBeenCalled();
  });

  it("locks pending previews, shows two changes and handles a failed second preview", async () => {
    let finishPreview!: (value: {ok: true; result: {transactions: number; bank_rows: number; csv_rows: number; total: number; changes: number; already_categorized: number; examples: Array<{description: string; amount: string}>}}) => void;
    apiMock.previewCategoryRule.mockImplementationOnce(() => new Promise((resolve) => {finishPreview = resolve;}));
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    await screen.findByRole("heading", {name: "Reglas"});
    const previewButton = await screen.findByRole("button", {name: "Probar"});
    previewButton.focus();
    fireEvent.click(previewButton);
    expectPendingButton(previewButton);
    fireEvent.click(previewButton);
    expect(apiMock.previewCategoryRule).toHaveBeenCalledOnce();
    finishPreview({ok: true, result: {transactions: 1, bank_rows: 1, csv_rows: 1, total: 3, changes: 2, already_categorized: 1, examples: [{description: "Supermercado", amount: ""}]}});
    expect(await screen.findByRole("dialog", {name: "Vista previa de «Supermercado»"})).toBeVisible();
    expect(screen.getByText("2 cambios de 3 coincidencias")).toBeInTheDocument();
    expect(screen.getByText("1 movimiento · 1 operación bancaria · 1 fila CSV")).toBeInTheDocument();
    expect(screen.getByText("1 ya tenía esa categoría.")).toBeInTheDocument();
    const examples = screen.getByRole("list", {name: "Ejemplos"});
    await waitFor(() => expect(examples).toBeVisible());
    await waitFor(() => expect(within(examples).getByText("Supermercado")).toBeVisible());
    expect(screen.getByText("2 cambios de 3 coincidencias").parentElement).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar vista previa"}));
    expect(previewButton).toHaveFocus();
    apiMock.previewCategoryRule.mockRejectedValueOnce(new Error("Preview fuera de línea."));
    fireEvent.click(previewButton);
    expect(await screen.findByRole("status")).toHaveTextContent("No se pudo probar la regla. Puedes volver a intentarlo.");
    expect(previewButton).toHaveFocus();
  });

  it("shares the undo lock between the current result and its history row", async () => {
    const applied = {application_id: 17, transactions: 1, bank_rows: 0, csv_rows: 0, total: 1};
    apiMock.previewCategoryRule.mockResolvedValueOnce({result: {...applied, impact_version: "c".repeat(64), changes: 1, already_categorized: 0, examples: []}});
    apiMock.applyCategoryRule.mockResolvedValueOnce({result: applied});
    apiMock.categoryRuleApplications.mockResolvedValueOnce({applications: [], next_offset: null}).mockResolvedValue({
      applications: [{...applied, id: 17, rule_id: rule.id, rule_description: "Compra del mes",
        applied_at: "2026-10-23T12:00:00Z", status: "completed", reversible: true}],
      next_offset: null,
    });
    let finish!: (response: {partial: boolean}) => void;
    apiMock.undoCategoryRule.mockImplementation(() => new Promise((resolve) => {finish = resolve;}));
    render(<AutomationsView categories={[category]} routeKey="http://localhost/?focus=rules" />);
    fireEvent.click(await screen.findByRole("button", {name: "Probar"}));
    fireEvent.click(await screen.findByRole("button", {name: "Aplicar cambios"}));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", {name: "Aplicar cambios"}));
    const history = (await screen.findByText("Compra del mes")).closest<HTMLElement>(".list-card")!;
    const result = (await screen.findByRole("heading", {name: "Regla aplicada"})).closest<HTMLElement>(".panel")!;
    expect(apiMock.applyCategoryRule).toHaveBeenCalledWith(rule.id, "c".repeat(64));
    const undoHere = within(result).getByRole("button", {name: "Deshacer aplicación"});
    const undoInHistory = within(history).getByRole("button", {name: "Deshacer aplicación"});
    fireEvent.click(undoInHistory);
    fireEvent.click(undoHere);
    expect(apiMock.undoCategoryRule).toHaveBeenCalledOnce();
    expect(apiMock.undoCategoryRule).toHaveBeenCalledWith(3, 17);
    await act(async () => finish({partial: true}));
    expect(undoInHistory).toHaveAccessibleName("Deshecha parcialmente");
    await waitFor(() => expect(undoHere).not.toBeInTheDocument());
    expect(screen.getByRole("status")).toHaveTextContent("Deshecha parcialmente");
  });

  it("locks pending undo and allows retry after failure", async () => {
    let rejectUndo!: (reason: Error) => void;
    apiMock.previewCategoryRule.mockResolvedValueOnce({ok: true, result: {impact_version: "d".repeat(64), transactions: 1, bank_rows: 1, csv_rows: 1, total: 3, changes: 2, already_categorized: 1, examples: [{description: "Supermercado", amount: ""}]}});
    apiMock.applyCategoryRule.mockResolvedValueOnce({ok: true, result: {application_id: 7, transactions: 1, bank_rows: 1, csv_rows: 1, total: 3}});
    apiMock.undoCategoryRule.mockImplementationOnce(() => new Promise((_, reject) => {rejectUndo = reject;})).mockResolvedValueOnce({ok: true, partial: false});
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    await screen.findByRole("heading", {name: "Reglas"});
    const undoPreviewBtn = await screen.findByRole("button", {name: "Probar"});
    fireEvent.click(undoPreviewBtn);
    fireEvent.click(await screen.findByRole("button", {name: "Aplicar cambios"}));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", {name: "Aplicar cambios"}));
    const undoButton = await screen.findByRole("button", {name: "Deshacer aplicación"});
    expect(apiMock.applyCategoryRule).toHaveBeenCalledWith(rule.id, "d".repeat(64));
    undoButton.focus();
    fireEvent.click(undoButton);
    expectPendingButton(undoButton);
    fireEvent.click(undoButton);
    expect(apiMock.undoCategoryRule).toHaveBeenCalledOnce();
    rejectUndo(new Error("Undo fuera de línea."));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("No se pudo deshacer la aplicación. Puedes volver a intentarlo."));
    expect(screen.getByRole("heading", {name: "Regla aplicada"})).toBeInTheDocument();
    expect(undoButton).toHaveFocus();
    fireEvent.click(undoButton);
    await waitFor(() => expect(apiMock.undoCategoryRule).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Aplicación deshecha."));
    expect(apiMock.undoCategoryRule).toHaveBeenCalledTimes(2);
    expect(undoPreviewBtn).toHaveFocus();
  });

  it("blocks zero changes, applies a new preview, partially undoes it and deletes the rule", async () => {
    apiMock.previewCategoryRule.mockResolvedValueOnce({ok: true, result: {transactions: 1, bank_rows: 0, csv_rows: 0, total: 1, changes: 0, already_categorized: 1, examples: [{description: "Ya clasificado", amount: ""}]}});
    apiMock.applyCategoryRule.mockResolvedValueOnce({ok: true, result: {application_id: 7, transactions: 1, bank_rows: 1, csv_rows: 1, total: 3}});
    apiMock.undoCategoryRule.mockResolvedValueOnce({ok: true, partial: true});
    render(<AutomationsView categories={[category]} accounts={[account]} />);
    expect(await screen.findByRole("heading", {name: "Reglas"})).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", {name: "Probar"}));
    const previewApply = await screen.findByRole("button", {name: "Aplicar cambios"});
    expect(previewApply).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar vista previa"}));
    fireEvent.click(screen.getByRole("button", {name: "Eliminar"}));
    expect(await screen.findByRole("dialog")).toBeVisible();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Cancelar"}));
    expect(apiMock.deleteCategoryRule).not.toHaveBeenCalled();
    apiMock.previewCategoryRule.mockResolvedValueOnce({ok: true, result: {impact_version: "e".repeat(64), transactions: 1, bank_rows: 1, csv_rows: 1, total: 3, changes: 2, already_categorized: 1, examples: [{description: "Supermercado", amount: ""}]}});
    fireEvent.click(await screen.findByRole("button", {name: "Probar"}));
    fireEvent.click(await screen.findByRole("button", {name: "Aplicar cambios"}));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", {name: "Aplicar cambios"}));
    fireEvent.click(await screen.findByRole("button", {name: "Deshacer aplicación"}));
    expect(apiMock.applyCategoryRule).toHaveBeenCalledWith(rule.id, "e".repeat(64));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Deshecha parcialmente"));
    fireEvent.click(screen.getByRole("button", {name: "Eliminar"}));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", {name: "Eliminar regla"}));
    await waitFor(() => expect(apiMock.deleteCategoryRule).toHaveBeenCalledWith(3));
    expect(await screen.findByRole("status")).toHaveTextContent("Regla eliminada.");
  });
});
