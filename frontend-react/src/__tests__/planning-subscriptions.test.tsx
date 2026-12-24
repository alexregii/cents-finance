import {act, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {expect, it, vi} from "vitest";
import {PlanningAutomationPanel} from "../features/planning/PlanningForecastPanels";
import {ApiError} from "../shared/api/client";
import type {PlanningPayload, SubscriptionCandidate} from "../shared/model/planning";

const api = vi.hoisted(() => ({reviewSubscription: vi.fn(), createRecurringRule: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: api}));

const candidate = (key: string) => ({
  key, description: key, normalized_description: key, evidence_signature: "snapshot", review_revision: 3,
  account: {id: 4, name: "Banco"}, category: {display_name: "Ocio"}, review_status: "pending",
  median_amount: 10, annual_cost: 120, latest_amount: 10, previous_median: 10, months_seen: 3,
  monthly_periodicity_confirmed: false, confirmed_annual_cost: null, movements_url: "/?tab=transactions",
}) as SubscriptionCandidate;

const base = candidate("4:cine");
const extra = candidate("4:cine:extra");
const plan = (items: SubscriptionCandidate[]) => ({subscription_candidates: items, period: {as_of: "2026-07-16"}}) as PlanningPayload;
const openReview = (name: string) => {
  const button = screen.getByRole("button", {name: "Revisar " + name});
  fireEvent.click(button);
  return within(screen.getByRole("dialog", {name}));
};
const closeReview = () => fireEvent.click(screen.getByRole("button", {name: "Cerrar revisión de suscripción"}));

it("protects a hidden subscription draft and unblocks after restoring the initial values", () => {
  const {container} = render(<PlanningAutomationPanel planning={plan([base])} load={vi.fn()} setError={vi.fn()} setStatus={vi.fn()} navigateToSettings={vi.fn()} />);
  const sheet = openReview(base.key);
  fireEvent.click(sheet.getByLabelText("Confirmo periodicidad mensual"));
  closeReview();
  expect(container.querySelector('[data-unsaved-draft="planning"]')).not.toBeNull();
  fireEvent.click(openReview(base.key).getByRole("button", {name: "Restablecer"}));
  expect(container.querySelector("[data-unsaved-draft]")).toBeNull();
  expect(api.reviewSubscription).not.toHaveBeenCalled();
});

it("keeps overlapping suggestion keys independent and retains drafts across a failed review", async () => {
  let reject!: (reason: Error) => void;
  api.reviewSubscription.mockReturnValueOnce(new Promise((_, fail) => {reject = fail;}));
  const props = {load: vi.fn().mockResolvedValue(undefined), setError: vi.fn(), setStatus: vi.fn(), navigateToSettings: vi.fn()};
  const view = render(<PlanningAutomationPanel {...props} planning={plan([base, extra])} />);
  expect(screen.queryByLabelText("Coste anual confirmado (opcional)")).toBeNull();
  const first = openReview(base.key);
  expect(first.getByLabelText("Coste anual confirmado (opcional)")).toBeVisible();
  expect(first.getByLabelText("Confirmo periodicidad mensual")).toBeVisible();
  expect(first.getByRole("button", {name: "Crear regla en Clasificación"})).toBeVisible();
  expect(first.getByRole("button", {name: "Automatizar como recurrente"})).toBeVisible();
  fireEvent.change(first.getByLabelText("Coste anual confirmado (opcional)"), {target: {value: "76.50"}});
  closeReview();
  const second = openReview(extra.key);
  fireEvent.change(second.getByLabelText("Próxima revisión"), {target: {value: "2027-01-19"}});
  fireEvent.click(second.getByRole("button", {name: "Aceptar y revisar después"}));
  expect(second.getByLabelText("Próxima revisión")).toBeDisabled();
  closeReview();
  const editing = openReview(base.key);
  expect(editing.getByLabelText("Próxima revisión")).toBeEnabled();
  expect(editing.getByRole("button", {name: "Aceptar y revisar después"})).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(editing.getByRole("button", {name: "Descartar sugerencia"}));
  expect(api.reviewSubscription).toHaveBeenCalledOnce();
  expect(api.reviewSubscription).toHaveBeenCalledWith(expect.objectContaining({
    normalized_description: extra.key, expected_revision: 3, next_review_date: "2027-01-19", confirmed_annual_cost: null,
  }));
  await act(async () => reject(new ApiError("Revisión caducada", 409)));
  await waitFor(() => expect(props.setError).toHaveBeenCalledWith("Revisión caducada"));
  expect(props.load).toHaveBeenCalledOnce();
  view.rerender(<PlanningAutomationPanel {...props} planning={plan([extra, base])} />);
  expect(editing.getByLabelText("Coste anual confirmado (opcional)")).toHaveValue("76.50");
  expect(editing.queryByRole("alert")).toBeNull();
  closeReview();
  expect(openReview(extra.key).getByLabelText("Próxima revisión")).toHaveValue("2027-01-19");
  expect(api.createRecurringRule).not.toHaveBeenCalled();
});

it("validates the 1825-day review window and optional annual cost without blocking dismissal", async () => {
  api.reviewSubscription.mockClear().mockResolvedValueOnce({ok: true});
  render(<PlanningAutomationPanel planning={plan([base])} load={vi.fn()} setError={vi.fn()} setStatus={vi.fn()} navigateToSettings={vi.fn()} />);
  const sheet = openReview(base.key);
  const date = sheet.getByLabelText("Próxima revisión");
  expect(date).toHaveValue("2026-10-14");
  expect(date).toHaveAttribute("min", "2026-07-16");
  expect(date).toHaveAttribute("max", "2031-07-15");
  for (const value of ["2026-07-16", "2031-07-15"]) {
    fireEvent.change(date, {target: {value}});
    expect(date).toBeValid();
  }
  for (const value of ["2026-07-15", "2031-07-16", ""]) {
    fireEvent.change(date, {target: {value}});
    fireEvent.click(sheet.getByRole("button", {name: "Aceptar y revisar después"}));
    expect(api.reviewSubscription).not.toHaveBeenCalled();
    expect(date).toBeInvalid();
  }
  fireEvent.change(date, {target: {value: "2026-07-16"}});
  const cost = sheet.getByLabelText("Coste anual confirmado (opcional)");
  for (const value of ["0", "125.555"]) {
    fireEvent.change(cost, {target: {value}});
    fireEvent.click(sheet.getByRole("button", {name: "Aceptar y revisar después"}));
    expect(api.reviewSubscription).not.toHaveBeenCalled();
    expect(cost).toBeInvalid();
  }
  fireEvent.change(date, {target: {value: ""}});
  fireEvent.click(sheet.getByRole("button", {name: "Descartar sugerencia"}));
  await waitFor(() => expect(api.reviewSubscription).toHaveBeenCalledWith(
    expect.objectContaining({action: "dismiss", next_review_date: null, confirmed_annual_cost: null})));
});

it.each(["125.25", null])("sends %s when renewing a due review, clearing the cost only on request", async (expected) => {
  api.reviewSubscription.mockClear().mockResolvedValueOnce({ok: true});
  const due = {...base, reviewed_status: "accepted" as const, review_reason: "review_due" as const,
    confirmed_annual_cost: 125.25, next_review_date: "2026-07-14"};
  render(<PlanningAutomationPanel planning={plan([due])} load={vi.fn()} setError={vi.fn()} setStatus={vi.fn()} navigateToSettings={vi.fn()} />);
  const sheet = openReview(base.key);
  fireEvent.change(sheet.getByLabelText("Próxima revisión"), {target: {value: "2027-01-03"}});
  const cost = sheet.getByLabelText("Coste anual confirmado (opcional)");
  expect(cost).toHaveValue("125.25");
  if (expected === null) fireEvent.change(cost, {target: {value: ""}});
  await act(async () => {fireEvent.click(sheet.getByRole("button", {name: "Aceptar y revisar después"}));});
  expect(api.reviewSubscription).toHaveBeenCalledWith(
    expect.objectContaining({action: "accept", next_review_date: "2027-01-03", confirmed_annual_cost: expected}));
});

it("does not restore a discarded cost when a changed subscription returns for review", async () => {
  api.reviewSubscription.mockClear().mockResolvedValueOnce({ok: true});
  const props = {load: vi.fn(), setError: vi.fn(), setStatus: vi.fn(), navigateToSettings: vi.fn()};
  const view = render(<PlanningAutomationPanel planning={plan([base])} {...props} />);
  const sheet = openReview(base.key);
  fireEvent.change(sheet.getByLabelText("Coste anual confirmado (opcional)"), {target: {value: "93.75"}});
  await act(async () => {fireEvent.click(sheet.getByRole("button", {name: "Descartar sugerencia"}));});
  expect(props.load).toHaveBeenCalledOnce();
  view.rerender(<PlanningAutomationPanel planning={plan([{...base, review_status: "dismissed", review_revision: 4}])} {...props} />);
  view.rerender(<PlanningAutomationPanel planning={plan([{...base, review_revision: 4, reviewed_status: "dismissed",
    review_reason: "material_change", evidence_signature: "changed", median_amount: 15}])} {...props} />);
  expect(openReview(base.key).getByLabelText("Coste anual confirmado (opcional)")).toHaveValue("");
});

it("keeps a failed change visible and editable inside its sheet", async () => {
  api.reviewSubscription.mockRejectedValueOnce(new ApiError("El coste anual no es válido.", 400));
  render(<PlanningAutomationPanel planning={plan([base])} load={vi.fn()} setError={vi.fn()} setStatus={vi.fn()} navigateToSettings={vi.fn()} />);
  const sheet = openReview(base.key);
  const cost = sheet.getByLabelText("Coste anual confirmado (opcional)");
  // The field accepts whole euros, but this exceeds the server's monetary limit.
  fireEvent.change(cost, {target: {value: "1000000000000"}});
  expect(cost).toBeValid();
  fireEvent.click(sheet.getByRole("button", {name: "Aceptar y revisar después"}));
  expect(await sheet.findByRole("alert")).toHaveTextContent("El coste anual no es válido.");
  expect(cost).toBeEnabled();
  expect(cost).toHaveValue("1000000000000");
});

it("adds pending reviews in batches and restores focus after reading saved decisions", () => {
  const pending = Array.from({length: 7}, (_, index) => candidate(`Gasto ${index}`));
  const reviewed: SubscriptionCandidate = {...base, review_status: "accepted"};
  const props = {load: vi.fn(), setError: vi.fn(), setStatus: vi.fn(), navigateToSettings: vi.fn()};
  render(<PlanningAutomationPanel {...props} planning={plan([...pending, reviewed])} />);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", {name: "Ver 3 más"}));
  expect(screen.getAllByRole("article")).toHaveLength(6);
  expect(screen.getByRole("article", {name: "Gasto 3"})).toHaveFocus();
  fireEvent.click(screen.getByRole("button", {name: "Ver 1 más"}));
  expect(screen.getAllByRole("article")).toHaveLength(7);
  expect(screen.getByRole("article", {name: "Gasto 6"})).toHaveFocus();
  expect(screen.queryByRole("button", {name: /Ver .* más/})).toBeNull();
  const show = screen.getByRole("button", {name: /Decisiones guardadas/});
  expect(screen.queryByText("Aceptada")).toBeNull();
  fireEvent.click(show);
  const saved = screen.getByRole("dialog", {name: "Decisiones guardadas"});
  expect(within(saved).getByText("Aceptada")).toBeVisible();
  expect(within(saved).getByRole("link", {name: "Movimientos"})).toHaveFocus();
  fireEvent.click(within(saved).getByRole("button", {name: "Cerrar decisiones guardadas"}));
  expect(show).toHaveFocus();
  expect(saved).not.toBeInTheDocument();
});
