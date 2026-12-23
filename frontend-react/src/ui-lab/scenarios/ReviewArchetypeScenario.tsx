import {useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from "react";
import {formatDate, parseMoneyInput} from "../../format";
import {Button} from "../../ui/controls/Button";
import {ReviewTransactionCard} from "../../ui/finance/ReviewTransactionCard";
import {ReviewInlineChoice} from "../../ui/finance/ReviewInlineChoice";
import {ReviewTransactionEditor} from "../../ui/finance/ReviewTransactionEditor";
import {TransactionCategoryEditor} from "../../ui/finance/TransactionCategoryEditor";
import {reviewInlineDisplayValue as inlineDisplayValue, reviewInlineValueWithChange as inlineValueWithChange} from "../../ui/finance/reviewInlineFormatting";
import type {TransactionEditorInput} from "../../ui/finance/TransactionEditor";
import type {ReviewChange, ReviewField, ReviewIssue} from "../../ui/finance/ReviewItem";
import {LabSection} from "../components/LabSection";
import {isReviewReady, reviewCategoriesByKind, reviewAccounts, reviewCategories, reviewItemToEditorInput, toReviewItem, updateReviewEditorField, type ReviewFixture, type TransactionDraft} from "../fixtures/review";
import {reviewC3Fixtures} from "../fixtures/review-c3-correctives";

type ReviewFilter = "all" | "attention" | "prepared";
type ReviewPageState = "loading" | "error" | "empty" | "content" | "many";
type ReviewDependency = Readonly<{dependsOnMovementId: string; dependencyType: "refund"; dependencyStatus: "pending" | "available"}>;
type ReviewCategoryMemory = Partial<Record<Exclude<TransactionDraft["kind"], "transfer">, NonNullable<TransactionDraft["category"]> | null>>;
type ReviewScenarioFixture = ReviewFixture & {dependency?: ReviewDependency};
type ReviewQueueItem = Readonly<{item: ReviewScenarioFixture; viewId: string}>;

const historyLabels: Record<ReviewFixture["history"], string> = {new: "Nuevo", changed: "Modificado", unchanged: "", reopened: "Reabierto"};
const pageStateLabels: Record<ReviewPageState, string> = {loading: "Cargando", error: "Error", empty: "Vacío", content: "Contenido normal", many: "Muchos elementos"};
const syncStateLabels: Record<"syncing" | "error" | "synced", string> = {syncing: "Sincronizando…", error: "No disponible", synced: "Sincronizado"};
const localIssueCodes = new Set(["account-missing", "category-missing", "date-missing", "amount-invalid", "description-missing", "transfer-source-missing", "transfer-target-missing"]);
const refundParentId = "review-prepared-pending";
const refundParent = reviewC3Fixtures.find((item) => item.id === refundParentId)!;

const reviewScenarioFixtures: ReviewScenarioFixture[] = [
  ...reviewC3Fixtures.filter((item) => item.decision === "pending"),
  {
    id: "review-refund-dependent", source: "bank",
    transaction: {description: "Reembolso de compra", amount: 80, date: "2026-09-09", kind: "income", account: refundParent.transaction.account, category: refundParent.transaction.category, isRefund: true, notes: "", tags: []},
    changes: [], history: "new", preparation: "prepared", decision: "pending", attentionIssues: [], blockingIssues: [],
    dependency: {dependsOnMovementId: refundParentId, dependencyType: "refund", dependencyStatus: "pending"}, lastSyncedAt: refundParent.lastSyncedAt,
  } satisfies ReviewScenarioFixture,
];

function sourceItemId(id: string) {
  const separator = id.indexOf("--");
  return separator === -1 ? id : id.slice(separator + 2);
}

function queueItemsForPage(items: readonly ReviewScenarioFixture[], pageState: ReviewPageState): readonly ReviewQueueItem[] {
  if (pageState === "loading" || pageState === "error" || pageState === "empty") return [];
  const baseItems = items.map((item) => ({item, viewId: item.id}));
  if (pageState === "content") return baseItems;
  return items.flatMap((item, index) => [{item, viewId: item.id}, {item: {...item, id: `many-${index}--${item.id}`}, viewId: `many-${index}--${item.id}`}]);
}

function fieldValue(transaction: TransactionDraft, field: ReviewField) {
  if (field === "transfer_source_account") return transaction.transfer?.sourceAccount;
  if (field === "transfer_target_account") return transaction.transfer?.targetAccount;
  return transaction[field as keyof Pick<TransactionDraft, "amount" | "description" | "date" | "account" | "category" | "kind">];
}

function comparable(value: unknown) {
  if (value && typeof value === "object" && "id" in value) return `id:${String(value.id)}`;
  return String(value ?? "");
}

function normalizeTagNames(value: string) {
  // El Lab trata las etiquetas como lista ordenada: normaliza espacios y vacíos, pero conserva orden y repetidos.
  return value.split(",").map((tag) => tag.trim()).filter(Boolean).join(",");
}

function changesAfterEdit(item: ReviewScenarioFixture, transaction: TransactionDraft): ReviewChange[] {
  const fields: ReviewField[] = ["amount", "description", "date", "account", "category", "kind", "transfer_source_account", "transfer_target_account"];
  return fields.flatMap((field) => {
    const original = item.changes.find((change) => change.field === field);
    const previous = original ? original.previous : fieldValue(item.transaction, field);
    const current = fieldValue(transaction, field);
    return comparable(previous) === comparable(current) ? [] : [{field, previous, current}];
  });
}

function reviewItemWithTransaction(item: ReviewScenarioFixture, transaction: TransactionDraft, resolvedAttentionCodes: readonly string[] = []): ReviewScenarioFixture {
  const blockingIssues: ReviewIssue[] = transaction.kind === "transfer"
    ? [
      !transaction.transfer?.sourceAccount ? {code: "transfer-source-missing", message: "Falta la cuenta de origen."} : null,
      !transaction.transfer?.targetAccount ? {code: "transfer-target-missing", message: "Falta la cuenta de destino."} : null,
      transaction.transfer?.sourceAccount && transaction.transfer.targetAccount && transaction.transfer.sourceAccount.id === transaction.transfer.targetAccount.id ? {code: "transfer-same-account", message: "El origen y el destino deben ser distintos."} : null,
    ].filter((issue): issue is ReviewIssue => Boolean(issue))
    : [!transaction.account ? {code: "account-missing", message: "Falta la cuenta."} : null].filter((issue): issue is ReviewIssue => Boolean(issue));
  if (!Number.isFinite(transaction.amount) || Math.abs(transaction.amount) <= 0) blockingIssues.push({code: "amount-invalid", message: "El importe debe ser mayor que 0."});
  if (!transaction.date) blockingIssues.push({code: "date-missing", message: "Falta la fecha."});
  if (!transaction.description.trim()) blockingIssues.push({code: "description-missing", message: "Falta el concepto."});
  const automaticAttention = !transaction.category && transaction.kind !== "transfer" ? [{code: "category-missing", message: "Falta categoría."}] : [];
  const preservedAttention = item.attentionIssues.filter((issue) => {
    if (resolvedAttentionCodes.includes(issue.code)) return false;
    if (transaction.kind === "transfer") return !["account-missing", "category-missing"].includes(issue.code);
    return !["transfer-source-missing", "transfer-target-missing", "transfer-same-account"].includes(issue.code);
  });
  const nextAttentionIssues = [...preservedAttention, ...automaticAttention].filter((issue, index, issues) => issues.findIndex((candidate) => candidate.code === issue.code) === index);
  const changes = changesAfterEdit(item, transaction);
  return {...item, transaction, changes, history: item.history === "new" ? "new" : item.reopened || item.history === "reopened" ? "reopened" : changes.length ? "changed" : "unchanged", preparation: blockingIssues.length ? "blocked" : nextAttentionIssues.length ? "needs_attention" : "prepared", attentionIssues: nextAttentionIssues, blockingIssues, decision: item.decision === "incorporated" ? "pending" : item.decision};
}

function updateReviewItem(item: ReviewScenarioFixture, input: TransactionEditorInput): ReviewScenarioFixture {
  const accountOption = reviewAccounts.find((account) => String(account.id) === input.account);
  const sourceOption = reviewAccounts.find((account) => String(account.id) === input.source_account);
  const targetOption = reviewAccounts.find((account) => String(account.id) === input.target_account);
  const categoryOption = reviewCategories.find((category) => String(category.id) === input.category);
  const parsedAmount = parseMoneyInput(input.amount);
  const signed = (parsedAmount || 0) * (input.kind === "expense" ? -1 : 1);
  const transaction: TransactionDraft = {
    ...item.transaction, description: input.description, amount: signed, date: input.date, kind: input.kind,
    account: input.kind === "transfer" ? null : accountOption ? {id: accountOption.id, name: accountOption.name, color: accountOption.color} : null,
    transfer: input.kind === "transfer" ? {sourceAccount: sourceOption ? {id: sourceOption.id, name: sourceOption.name, color: sourceOption.color} : null, targetAccount: targetOption ? {id: targetOption.id, name: targetOption.name, color: targetOption.color} : null} : undefined,
    category: input.kind === "transfer" ? null : categoryOption ? {id: categoryOption.id, name: categoryOption.display_name, color: categoryOption.color} : null, notes: input.notes, tags: input.tag_names.split(",").map((tag) => tag.trim()).filter(Boolean),
  };
  return reviewItemWithTransaction(item, transaction);
}

function accountEntity(accountId: string) {
  const accountOption = reviewAccounts.find((account) => String(account.id) === accountId);
  return accountOption ? {id: accountOption.id, name: accountOption.name, color: accountOption.color} : null;
}

function categoryEntity(categoryId: string) {
  const categoryOption = reviewCategories.find((category) => String(category.id) === categoryId);
  return categoryOption ? {id: categoryOption.id, name: categoryOption.display_name, color: categoryOption.color} : null;
}

function updateInlineField(item: ReviewScenarioFixture, field: ReviewField, value: string, categoryMemory: ReviewCategoryMemory = {}): ReviewScenarioFixture {
  if (field === "kind") {
    const nextKind = value as TransactionDraft["kind"];
    const rememberedCategories = {...categoryMemory};
    if (item.transaction.kind !== "transfer") rememberedCategories[item.transaction.kind] = item.transaction.category;
    const input = updateReviewEditorField(reviewItemToEditorInput(item), "kind", value);
    input.category = nextKind === "transfer" ? "" : rememberedCategories[nextKind]?.id ? String(rememberedCategories[nextKind]?.id) : "";
    return updateReviewItem(item, input);
  }
  if (field === "amount") {
    const amount = parseMoneyInput(value) || 0;
    return reviewItemWithTransaction(item, {...item.transaction, amount: item.transaction.kind === "expense" ? -Math.abs(amount) : Math.abs(amount)});
  }
  if (field === "description") return reviewItemWithTransaction(item, {...item.transaction, description: value}, ["description-review", "description-missing"]);
  if (field === "date") return reviewItemWithTransaction(item, {...item.transaction, date: value});
  if (field === "account") return reviewItemWithTransaction(item, {...item.transaction, account: accountEntity(value)}, ["account-missing"]);
  if (field === "category") {
    return reviewItemWithTransaction(item, {...item.transaction, category: categoryEntity(value)}, ["category-missing"]);
  }
  const transfer = item.transaction.transfer || {sourceAccount: null, targetAccount: null};
  return reviewItemWithTransaction(item, {...item.transaction, account: null, transfer: field === "transfer_source_account" ? {...transfer, sourceAccount: accountEntity(value)} : {...transfer, targetAccount: accountEntity(value)}}, [field === "transfer_source_account" ? "transfer-source-missing" : "transfer-target-missing"]);
}

function categoryMemoryAfterEdit(item: ReviewScenarioFixture, field: ReviewField, value: string, memory: ReviewCategoryMemory): ReviewCategoryMemory {
  const next = {...memory};
  if (item.transaction.kind !== "transfer") next[item.transaction.kind] = field === "category" ? categoryEntity(value) : item.transaction.category;
  return next;
}

function compactBlockingIssue(issue: ReviewIssue) {
  if (issue.code === "transfer-same-account") return "Origen y destino distintos";
  if (issue.code === "description-review") return "Confirma el concepto importado";
  return issue.message.replace(/\.$/, "");
}

function reviewOrder(a: ReviewScenarioFixture, b: ReviewScenarioFixture) {
  // Explicit policy: undated movements first, then dated movements oldest-first.
  if (!a.transaction.date && b.transaction.date) return -1;
  if (a.transaction.date && !b.transaction.date) return 1;
  return a.transaction.date.localeCompare(b.transaction.date) || (a.lastSyncedAt || "").localeCompare(b.lastSyncedAt || "") || a.id.localeCompare(b.id);
}

function optionValue(item: ReviewScenarioFixture, field: ReviewField, value: string) {
  if (field === "amount") {
    const amount = parseMoneyInput(value);
    return amount === null ? null : item.transaction.kind === "expense" ? -Math.abs(amount) : Math.abs(amount);
  }
  if (field === "account") return accountEntity(value);
  if (field === "category") return categoryEntity(value);
  if (field === "transfer_source_account" || field === "transfer_target_account") return accountEntity(value);
  return value;
}

function inlineValueMatches(item: ReviewScenarioFixture, field: ReviewField, value: string, privateAmounts: boolean) {
  if (field === "amount" && privateAmounts && !value.trim()) return true;
  if (field === "amount" && parseMoneyInput(value) === null) return false;
  const parsed = optionValue(item, field, value);
  return comparable(fieldValue(item.transaction, field)) === comparable(parsed);
}

type InlineEditState = {viewId: string; field: ReviewField; draft: string; dirty: boolean; error?: string};

export function ReviewArchetypeScenario() {
  const [privateAmounts, setPrivateAmounts] = useState(false); const [pageState, setPageState] = useState<ReviewPageState>("content"); const [filter, setFilter] = useState<ReviewFilter>("all"); const [items, setItems] = useState<ReviewScenarioFixture[]>(reviewScenarioFixtures); const [exitingIds, setExitingIds] = useState<Set<string>>(new Set()); const [savingIds, setSavingIds] = useState<Set<string>>(new Set()); const [incorporatedIds, setIncorporatedIds] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [inlineEditing, setInlineEditing] = useState<InlineEditState | null>(null);
  const inlineEditingKeyRef = useRef<string | null>(null);
  const [inlineFocusTarget, setInlineFocusTarget] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState<TransactionEditorInput>(() => reviewItemToEditorInput(reviewScenarioFixtures[0]));
  const [selectionMode, setSelectionMode] = useState(false);
  const selectionTriggerRef = useRef<HTMLButtonElement>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [incorporatedItems, setIncorporatedItems] = useState<Record<string, ReviewScenarioFixture>>({});
  const [categoryMemoryByItemId, setCategoryMemoryByItemId] = useState<Record<string, ReviewCategoryMemory>>({});
  const [status, setStatus] = useState("");
  const [simulateFailure, setSimulateFailure] = useState(false);
  const queueItems = useMemo(() => queueItemsForPage(items, pageState).slice().sort((a, b) => reviewOrder(a.item, b.item) || a.viewId.localeCompare(b.viewId)), [items, pageState]);
  const dependencyResolved = (item: ReviewScenarioFixture) => !item.dependency || item.dependency.dependencyStatus === "available" || incorporatedIds.has(item.dependency.dependsOnMovementId);
  const filterMatches = (item: ReviewScenarioFixture) => filter === "all" || (filter === "attention" ? item.preparation === "needs_attention" || item.preparation === "blocked" : item.preparation === "prepared");
  const visibleQueueItems = useMemo(() => queueItems.filter(({item, viewId}) => exitingIds.has(sourceItemId(viewId)) || filterMatches(item)), [exitingIds, filter, queueItems]);
  const counts = useMemo(() => ({detected: queueItems.length, prepared: queueItems.filter(({item}) => item.preparation === "prepared").length, attention: queueItems.filter(({item}) => item.preparation === "needs_attention").length, blocked: queueItems.filter(({item}) => item.preparation === "blocked").length}), [queueItems]);
  const changedCount = reviewScenarioFixtures.filter((item) => item.history === "changed" || item.history === "reopened").length; const reopenedCount = reviewScenarioFixtures.filter((item) => item.history === "reopened").length; const syncState = pageState === "loading" ? "syncing" : pageState === "error" ? "error" : "synced"; const canInteractWithQueue = pageState === "content"; const showInlineContent = pageState === "content" || pageState === "many"; const showPrivacyAction = visibleQueueItems.length > 0;

  useEffect(() => {if (!inlineEditing) return; const editor = document.getElementById(`review-inline-editor-${inlineEditing.viewId}-${inlineEditing.field}`); editor?.querySelector<HTMLElement>("input, select")?.focus();}, [inlineEditing]);
  useLayoutEffect(() => {if (!inlineFocusTarget) return; if (inlineFocusTarget === "__page-empty__") document.getElementById("review-empty-state")?.focus(); else if (inlineFocusTarget === "__filter-empty__") document.getElementById("review-filter-empty")?.focus(); else {const directTarget = document.getElementById(inlineFocusTarget); if (directTarget) directTarget.focus(); else {const card = [...document.querySelectorAll<HTMLElement>("[data-review-item]")].find((candidate) => candidate.dataset.reviewItem === inlineFocusTarget); card?.querySelector<HTMLElement>("[data-review-decision-action], input, button")?.focus();}} setInlineFocusTarget(null);}, [inlineFocusTarget, visibleQueueItems.length]);
  const focusAfterRemoval = (targetViewIds: ReadonlySet<string>) => {const targetIndices = visibleQueueItems.map(({viewId}, index) => targetViewIds.has(viewId) ? index : -1).filter((index) => index >= 0); if (!targetIndices.length) return "__filter-empty__"; if (queueItems.length > 0 && queueItems.every(({viewId}) => targetViewIds.has(viewId))) return "__page-empty__"; const first = targetIndices[0]; const last = targetIndices[targetIndices.length - 1]; const next = visibleQueueItems.slice(last + 1).find(({viewId}) => !targetViewIds.has(viewId)); if (next) return next.viewId; const previous = visibleQueueItems.slice(0, first).reverse().find(({viewId}) => !targetViewIds.has(viewId)); return previous?.viewId || "__filter-empty__";};
  const prefersReducedMotion = () => typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const exitDelay = () => prefersReducedMotion() ? 0 : 240;
  const animateFilterExit = (targetIds: ReadonlySet<string>, focusTarget: string) => {setExitingIds((current) => new Set([...current, ...targetIds])); window.setTimeout(() => {setExitingIds((current) => new Set([...current].filter((id) => !targetIds.has(id)))); setInlineFocusTarget(focusTarget);}, exitDelay());};
  const removeFromQueue = (targetIds: ReadonlySet<string>, focusTarget: string) => {setExitingIds((current) => new Set([...current, ...targetIds])); window.setTimeout(() => {setItems((current) => current.filter((item) => !targetIds.has(item.id))); setExitingIds((current) => new Set([...current].filter((id) => !targetIds.has(id)))); setInlineFocusTarget(focusTarget);}, exitDelay());};
  const selectedPrepared = visibleQueueItems.filter(({item, viewId}) => selectedIds.includes(viewId) && isReviewReady(item) && dependencyResolved(item)).map(({viewId}) => viewId); const cancelSelection = (restoreFocus = false) => {setSelectionMode(false); setSelectedIds([]); if (restoreFocus) window.requestAnimationFrame(() => selectionTriggerRef.current?.focus());};
  const incorporateItems = (ids: readonly string[]) => {const targetIds = new Set(ids.map(sourceItemId)); const allowed = items.filter((item) => targetIds.has(item.id) && item.decision === "pending" && isReviewReady(item) && dependencyResolved(item)); if (!allowed.length) return; const allowedIds = new Set(allowed.map((item) => item.id)); const focusTarget = focusAfterRemoval(new Set(ids)); setSavingIds((current) => new Set([...current, ...allowedIds])); setStatus(`${allowed.length} ${allowed.length === 1 ? "movimiento listo para incorporar" : "movimientos listos para incorporar"}.`); cancelSelection(); window.setTimeout(() => {setSavingIds((current) => new Set([...current].filter((id) => !allowedIds.has(id)))); if (simulateFailure) {setStatus(`No se pudo incorporar ${allowed.length === 1 ? "el movimiento" : "los movimientos"}. Sigue pendiente de revisión.`); return;} setIncorporatedIds((current) => new Set([...current, ...allowedIds])); setIncorporatedItems((current) => ({...current, ...Object.fromEntries(allowed.map((item) => [item.id, item]))})); setItems((current) => current.map((item) => item.dependency && allowedIds.has(item.dependency.dependsOnMovementId) ? {...item, dependency: {...item.dependency, dependencyStatus: "available"}} : item)); setStatus(`${allowed.length} ${allowed.length === 1 ? "movimiento incorporado" : "movimientos incorporados"}.`); removeFromQueue(allowedIds, focusTarget);}, prefersReducedMotion() ? 0 : 120);};
  const changePageState = (nextState: ReviewPageState) => {setPageState(nextState); setEditingId(null); inlineEditingKeyRef.current = null; setInlineEditing(null); cancelSelection(); setStatus("");};
  const beginInlineEdit = (viewId: string, field: ReviewField, value: unknown) => {setEditingId(null); inlineEditingKeyRef.current = `${viewId}:${field}`; const draft = field === "amount" ? String(Math.abs(Number(value))) : String(value ?? ""); const item = items.find((candidate) => candidate.id === sourceItemId(viewId)); setInlineEditing({viewId, field, draft, dirty: item ? !inlineValueMatches(item, field, draft, privateAmounts) : false});};
  const setInlineDraft = (viewId: string, field: ReviewField, draft: string) => {const item = items.find((candidate) => candidate.id === sourceItemId(viewId)); setInlineEditing((current) => current?.viewId === viewId && current.field === field ? {...current, draft, dirty: item ? !inlineValueMatches(item, field, draft, privateAmounts) : true, error: undefined} : current);};
  const commitInlineEdit = (viewId: string, field: ReviewField, value: string, restoreFocus: boolean) => {if (inlineEditingKeyRef.current !== `${viewId}:${field}`) return; const item = items.find((candidate) => candidate.id === sourceItemId(viewId)); if (!item) return; if (field === "amount" && privateAmounts && !value.trim()) {inlineEditingKeyRef.current = null; setInlineEditing(null); if (restoreFocus) setInlineFocusTarget(`review-inline-value-${viewId}-${field}`); return;} const invalid = field === "amount" ? (() => {const parsed = parseMoneyInput(value); return parsed === null || parsed <= 0;})() : (field === "description" || field === "date") && !value.trim(); if (invalid) {const message = field === "amount" ? "El importe debe ser mayor que 0." : field === "date" ? "Falta la fecha." : "Falta el concepto."; setInlineEditing((current) => current?.viewId === viewId && current.field === field ? {...current, draft: value, dirty: true, error: message} : current); return;} if (inlineValueMatches(item, field, value, privateAmounts)) {inlineEditingKeyRef.current = null; setInlineEditing(null); if (restoreFocus) setInlineFocusTarget(`review-inline-value-${viewId}-${field}`); return;} const categoryMemory = categoryMemoryByItemId[item.id] || {}; const next = updateInlineField(item, field, value, categoryMemory); if (field === "kind" || field === "category") setCategoryMemoryByItemId((current) => ({...current, [item.id]: categoryMemoryAfterEdit(item, field, value, categoryMemory)})); const leavesAttention = filter === "attention" && !filterMatches(next); const focusTarget = leavesAttention ? focusAfterRemoval(new Set([viewId])) : ""; setItems((current) => current.map((candidate) => candidate.id === item.id ? next : candidate)); inlineEditingKeyRef.current = null; setInlineEditing(null); if (leavesAttention) animateFilterExit(new Set([item.id]), focusTarget); else if (restoreFocus) setInlineFocusTarget(`review-inline-value-${viewId}-${field}`); setStatus("Dato corregido. El movimiento sigue pendiente de incorporación.");};
  const cancelInlineEdit = (viewId: string, field: ReviewField, restoreFocus = true) => {if (inlineEditingKeyRef.current !== `${viewId}:${field}`) return; inlineEditingKeyRef.current = null; setInlineEditing(null); if (restoreFocus) setInlineFocusTarget(`review-inline-value-${viewId}-${field}`);};

  return <LabSection title="Review Decision Queue" detail="Una cola vertical para entender cambios, corregir excepciones y decidir qué cruza la frontera hacia Movimientos."><section className="ui-review-archetype" data-review-archetype data-review-dataset="r0+c3-corrective" data-review-page-state={pageState} data-review-selection-mode={selectionMode || undefined} aria-busy={pageState === "loading"} aria-label="Escenario de Revisión">
    <header className="ui-review-archetype__header"><div className="ui-review-archetype__heading"><h3>Revisión</h3></div><div className="ui-review-archetype__sync" data-review-sync-state={syncState} aria-live="polite"><div className="ui-review-archetype__sync-status"><div className="ui-review-archetype__sync-main"><span className="ui-review-archetype__sync-dot" aria-hidden="true" /><strong>{syncStateLabels[syncState]}</strong><span>· 8 sep, 17:32</span></div>{syncState === "synced" ? <div className="ui-review-archetype__sync-meta"><span>{changedCount} cambios desde sincronización</span>{reopenedCount ? <span>{reopenedCount} reabierto{reopenedCount === 1 ? "" : "s"}</span> : null}</div> : null}</div></div><p className="ui-review-archetype__summary" data-review-summary>{pageState === "loading" ? "Preparando la cola…" : pageState === "error" ? "Reintenta para continuar." : `${counts.prepared} preparados · ${counts.attention} por revisar · ${counts.blocked} bloqueados`}</p><div className="ui-review-archetype__toolbar">{canInteractWithQueue ? <div className="ui-review-archetype__filters" role="group" aria-label="Filtrar revisión">{([["all", "Todos"], ["attention", "Necesitan atención"], ["prepared", "Preparados"]] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => {setFilter(value); setEditingId(null); inlineEditingKeyRef.current = null; setInlineEditing(null); cancelSelection();}}>{label}</button>)}</div> : pageState === "many" ? <span className="ui-review-archetype__toolbar-note">Muchos elementos es un estado de estrés visual; las decisiones están desactivadas.</span> : null}<div className="ui-review-archetype__toolbar-normal-actions">{showPrivacyAction ? <button className="ui-review-archetype__privacy" type="button" aria-pressed={privateAmounts} onClick={() => setPrivateAmounts((current) => !current)}>{privateAmounts ? "Mostrar importes" : "Ocultar importes"}</button> : null}{canInteractWithQueue && !selectionMode ? <button ref={selectionTriggerRef} className="button secondary" type="button" onClick={() => setSelectionMode(true)}>Seleccionar</button> : null}</div></div>{canInteractWithQueue && selectionMode ? <div className="ui-review-archetype__selection-bar" data-review-selection-bar aria-label="Acciones de selección"><span className="ui-review-archetype__selection-count" data-review-selection-count aria-live="polite">{selectedPrepared.length} seleccionados</span><div className="ui-review-archetype__selection-actions"><button className="ui-review-archetype__selection-cancel" type="button" onClick={() => cancelSelection(true)}>Cancelar</button><button className="button primary" data-review-bulk-action type="button" disabled={!selectedPrepared.length} onClick={() => incorporateItems(selectedPrepared)}>Incorporar {selectedPrepared.length}</button></div></div> : null}<div className="ui-review-archetype__status" data-review-status role="status" aria-live="polite" aria-atomic="true">{status}</div></header>
    <details className="ui-review-archetype__lab-controls"><summary>Probar estados del arquetipo</summary><div className="ui-review-archetype__lab-controls-body"><label>Estado de página<select value={pageState} onChange={(event) => changePageState(event.target.value as ReviewPageState)}>{(Object.keys(pageStateLabels) as ReviewPageState[]).map((value) => <option key={value} value={value}>{pageStateLabels[value]}</option>)}</select></label><label className="ui-review-archetype__simulate-failure"><input type="checkbox" checked={simulateFailure} onChange={(event) => setSimulateFailure(event.target.checked)} /> <span>Simular fallo de incorporación</span></label><p>Los datos proceden de fixtures sintéticos preparados para el laboratorio; los estados de página sólo cambian la composición del ejemplo.</p></div></details>
    {pageState === "loading" ? <div className="ui-review-page-state ui-review-page-state--loading" data-review-state-panel="loading" role="status"><span className="ui-review-page-state__skeleton ui-review-page-state__skeleton--wide" aria-hidden="true" /><span className="ui-review-page-state__skeleton" aria-hidden="true" /><p>Preparando movimientos para revisar…</p></div> : pageState === "error" ? <div className="ui-review-page-state ui-review-page-state--error" data-review-state-panel="error" role="alert"><strong>No se pudo cargar la cola de Revisión.</strong><p>Los movimientos siguen sin decidirse. Reintenta para volver a revisar los datos preparados.</p><button className="button primary" type="button" onClick={() => {changePageState("content"); setStatus("La cola de Revisión está disponible de nuevo.");}}>Reintentar</button></div> : pageState === "empty" ? <div id="review-empty-state" className="ui-review-page-state ui-review-page-state--empty" data-review-state-panel="empty" role="status" tabIndex={-1}><strong>No hay movimientos pendientes de revisión.</strong><p>Cuando una sincronización detecte algo nuevo o modificado, aparecerá aquí. Movimientos sólo contiene lo que ya incorporaste.</p><button className="button secondary" type="button" onClick={() => {changePageState("content"); setStatus("Se muestran los datos de ejemplo de Revisión.");}}>Mostrar datos de ejemplo</button></div> : <>
      <div className="ui-review-archetype__queue" aria-label="Cola cronológica de movimientos detectados">{visibleQueueItems.map(({item, viewId}) => {
        const canSelect = selectionMode && item.decision === "pending" && isReviewReady(item) && dependencyResolved(item); const isSelected = selectedIds.includes(viewId); const isEditing = editingId === viewId; const isInlineEditing = (field: ReviewField) => inlineEditing?.viewId === viewId && inlineEditing.field === field; const currentDraft = (field: ReviewField) => isInlineEditing(field) ? inlineEditing?.draft || "" : "";
        const fieldIssue = (field: ReviewField) => {const codes: Partial<Record<ReviewField, readonly string[]>> = {account: ["account-missing"], category: ["category-missing"], date: ["date-missing"], amount: ["amount-invalid"], description: ["description-missing"], transfer_source_account: ["transfer-source-missing"], transfer_target_account: ["transfer-target-missing"]}; return [...item.blockingIssues, ...item.attentionIssues].find((issue) => (codes[field] || []).includes(issue.code));};
        const renderInlineField = (field: ReviewField, label: string, current: unknown, editor: ReactNode) => {const active = canInteractWithQueue && isInlineEditing(field); const issue = fieldIssue(field); const absent = ["description", "date", "account", "category", "transfer_source_account", "transfer_target_account"].includes(field) && (current === null || current === undefined || current === ""); const issueKind = issue ? item.blockingIssues.some((candidate) => candidate.code === issue.code) ? "blocking" : "attention" : absent ? "attention" : undefined; const needsAttention = Boolean(issueKind); const change = item.changes.find((candidate) => candidate.field === field); const valueId = `review-inline-value-${viewId}-${field}`; const issueId = `review-inline-field-error-${viewId}-${field}`; const valueLabel = `${label}: ${inlineDisplayValue(field, current, privateAmounts)}`; const valueNode = active ? editor : canInteractWithQueue ? <button id={valueId} className="ui-review-inline__value ui-review-inline__value--editable" type="button" aria-label={valueLabel} aria-invalid={needsAttention ? true : undefined} aria-describedby={issue ? issueId : undefined} onClick={() => beginInlineEdit(viewId, field, current)}>{inlineValueWithChange(field, current, change, privateAmounts)}</button> : <span className="ui-review-inline__value ui-review-inline__value--readonly" aria-label={valueLabel}>{inlineValueWithChange(field, current, change, privateAmounts)}</span>; return <div className={`ui-review-inline__field${issueKind ? ` ui-review-inline__field--${issueKind}` : ""}`} data-review-inline-field={field} data-review-issue-kind={issueKind} data-review-missing={absent || undefined}><span className="ui-review-inline__label">{label}</span>{valueNode}{issue ? <span id={issueId} className={`ui-review-inline__field-error${issueKind === "attention" ? " ui-review-inline__field-error--attention" : ""}`} role="alert">{issue.message}</span> : null}</div>;};
        const renderTextEditor = (field: "description" | "date", type: "text" | "date", placeholder?: string) => {const issue = fieldIssue(field); const error = inlineEditing?.viewId === viewId && inlineEditing.field === field ? inlineEditing.error : undefined; const issueId = `review-inline-field-error-${viewId}-${field}`; return <div id={`review-inline-editor-${viewId}-${field}`} className="ui-review-inline__editor-wrap"><input autoFocus className="ui-review-inline__input" data-review-inline-editor={field} aria-label={field === "description" ? "Concepto" : "Fecha"} aria-invalid={issue || error ? true : undefined} aria-describedby={error ? issueId : undefined} type={type} value={currentDraft(field)} placeholder={placeholder} onChange={(event) => setInlineDraft(viewId, field, event.target.value)} onKeyDown={(event) => {if (event.key === "Enter") {event.preventDefault(); commitInlineEdit(viewId, field, event.currentTarget.value, true);} if (event.key === "Escape") {event.preventDefault(); cancelInlineEdit(viewId, field);}}} onBlur={(event) => commitInlineEdit(viewId, field, event.currentTarget.value, false)} />{error ? <span id={issueId} className="ui-review-inline__field-error" role="alert">{error}</span> : null}</div>;};
        const accountOptions = [{id: "", label: "Sin cuenta"}, ...reviewAccounts.map((account) => ({id: String(account.id), label: account.name}))]; const renderChoiceEditor = (field: ReviewField, value: string, label: string, options: readonly {id: string; label: string}[], placeholder: string, emptyLabel?: string) => {const issue = fieldIssue(field); return <div id={`review-inline-editor-${viewId}-${field}`}><ReviewInlineChoice ariaLabel={label} value={value} options={options} placeholder={placeholder} emptyLabel={emptyLabel} ariaInvalid={Boolean(issue)} onChange={(next) => commitInlineEdit(viewId, field, next, true)} onCancel={(restoreFocus) => cancelInlineEdit(viewId, field, restoreFocus)} /></div>;};
        const amountIssue = fieldIssue("amount"); const amountError = inlineEditing?.viewId === viewId && inlineEditing.field === "amount" ? inlineEditing.error : undefined; const amountMessage = amountError || amountIssue?.message; const amountId = `review-inline-value-${viewId}-amount`; const amountLabel = `Importe: ${inlineDisplayValue("amount", item.transaction.amount, privateAmounts)}`; const amountValue = inlineValueWithChange("amount", item.transaction.amount, item.changes.find((candidate) => candidate.field === "amount"), privateAmounts); const amountControl = canInteractWithQueue && isInlineEditing("amount") ? <div id={`review-inline-editor-${viewId}-amount`} className="ui-review-inline__editor-wrap"><input autoFocus className="ui-review-inline__input ui-review-inline__amount-input" data-review-inline-editor="amount" aria-label="Importe" aria-invalid={amountMessage ? true : undefined} aria-describedby={amountMessage ? `review-inline-field-error-${viewId}-amount` : undefined} type="text" inputMode="decimal" value={privateAmounts && !inlineEditing?.dirty ? "" : currentDraft("amount")} placeholder={privateAmounts ? "••••••" : "0,00"} onChange={(event) => setInlineDraft(viewId, "amount", event.currentTarget.value)} onKeyDown={(event) => {if (event.key === "Enter") {event.preventDefault(); commitInlineEdit(viewId, "amount", event.currentTarget.value, true);} if (event.key === "Escape") {event.preventDefault(); cancelInlineEdit(viewId, "amount");}}} onBlur={(event) => commitInlineEdit(viewId, "amount", event.currentTarget.value, false)} />{amountMessage ? <span id={`review-inline-field-error-${viewId}-amount`} className="ui-review-inline__field-error" role="alert">{amountMessage}</span> : null}</div> : canInteractWithQueue ? <button id={amountId} className="ui-review-inline__value ui-review-inline__value--amount ui-review-inline__value--editable" type="button" aria-label={amountLabel} aria-invalid={amountIssue ? true : undefined} aria-describedby={amountIssue ? `review-inline-field-error-${viewId}-amount` : undefined} onClick={() => beginInlineEdit(viewId, "amount", item.transaction.amount)}>{amountValue}</button> : <span className="ui-review-inline__value ui-review-inline__value--amount ui-review-inline__value--readonly" aria-label={amountLabel}>{amountValue}</span>; const amountNode = <div className={`ui-review-inline__amount${amountMessage ? " ui-review-inline__amount--blocking" : ""}`} data-review-inline-field="amount" data-review-issue-kind={amountMessage ? "blocking" : undefined}><span className="sr-only">Importe</span>{amountControl}{!isInlineEditing("amount") && amountMessage ? <span id={`review-inline-field-error-${viewId}-amount`} className="ui-review-inline__field-error" role="alert">{amountMessage}</span> : null}</div>;
        const categoryIssue = fieldIssue("category"); const inlineContent = <div className={`ui-review-inline${canInteractWithQueue ? "" : " ui-review-inline--readonly"}`} data-review-inline-content><div className="ui-review-inline__concept">{renderInlineField("description", "Concepto", item.transaction.description, renderTextEditor("description", "text", "Añade un concepto"))}</div><div className="ui-review-inline__grid">{renderInlineField("date", "Fecha", item.transaction.date, renderTextEditor("date", "date"))}{renderInlineField("kind", "Tipo", item.transaction.kind, renderChoiceEditor("kind", item.transaction.kind, "Tipo", [{id: "expense", label: "Gasto"}, {id: "income", label: "Ingreso"}, {id: "transfer", label: "Traspaso"}], "Seleccionar tipo"))}{item.transaction.kind === "transfer" ? <>{renderInlineField("transfer_source_account", "Origen", item.transaction.transfer?.sourceAccount, renderChoiceEditor("transfer_source_account", item.transaction.transfer?.sourceAccount ? String(item.transaction.transfer.sourceAccount.id) : "", "Cuenta de origen", accountOptions, "Seleccionar cuenta de origen", "Sin cuenta"))}{renderInlineField("transfer_target_account", "Destino", item.transaction.transfer?.targetAccount, renderChoiceEditor("transfer_target_account", item.transaction.transfer?.targetAccount ? String(item.transaction.transfer.targetAccount.id) : "", "Cuenta de destino", accountOptions, "Seleccionar cuenta de destino", "Sin cuenta"))}</> : <>{renderInlineField("account", "Cuenta", item.transaction.account, renderChoiceEditor("account", item.transaction.account ? String(item.transaction.account.id) : "", "Cuenta", accountOptions, "Buscar cuenta…", "Sin cuenta"))}{renderInlineField("category", "Categoría", item.transaction.category, <div id={`review-inline-editor-${viewId}-category`}><TransactionCategoryEditor autoFocus ariaLabel="Categoría" placeholder="Buscar categoría…" ariaInvalid={categoryIssue ? true : undefined} categories={reviewCategories.filter((category) => category.kind === item.transaction.kind)} value={item.transaction.category ? String(item.transaction.category.id) : ""} onChange={(value) => commitInlineEdit(viewId, "category", value, true)} onCancel={(restoreFocus) => cancelInlineEdit(viewId, "category", restoreFocus)} /></div>)}</>}</div>{item.transaction.attachmentCount ? <p className="ui-review-inline__secondary">{`${item.transaction.attachmentCount} adjunto${item.transaction.attachmentCount > 1 ? "s" : ""}`}</p> : null}</div>;
        const residualIssues = [...item.attentionIssues, ...item.blockingIssues].filter((issue) => !localIssueCodes.has(issue.code)); const parent = item.dependency ? items.find((candidate) => candidate.id === item.dependency?.dependsOnMovementId) || incorporatedItems[item.dependency.dependsOnMovementId] || reviewScenarioFixtures.find((candidate) => candidate.id === item.dependency?.dependsOnMovementId) : undefined; const dependencyIsResolved = dependencyResolved(item); const inlineIssues = <>{residualIssues.length ? <div id={`review-inline-issue-${viewId}`} className="ui-review-inline__issues" role="alert"><strong>Revisión</strong><span>{residualIssues.map(compactBlockingIssue).join(" · ")}</span></div> : null}{item.dependency && parent ? <div className="ui-review-inline__dependency" data-review-dependency={item.dependency.dependencyType} data-review-dependency-status={dependencyIsResolved ? "available" : "pending"} role="status"><span>Reembolso de</span><strong>{parent.transaction.description} · {parent.transaction.date ? formatDate(parent.transaction.date) : "Sin fecha"}</strong><span>{dependencyIsResolved ? "Disponible" : "Pendiente de incorporar"}</span></div> : null}</>;
        const editor = isEditing ? (
          <ReviewTransactionEditor
            secondaryOnly
            input={editorDraft}
            accounts={reviewAccounts}
            categoriesByKind={reviewCategoriesByKind}
            onChange={(field, value) => setEditorDraft((current) => updateReviewEditorField(current, field, value))}
            onSubmit={() => {
              const original = reviewItemToEditorInput(item);
              const unchanged = editorDraft.notes === original.notes
                && normalizeTagNames(editorDraft.tag_names) === normalizeTagNames(original.tag_names);
              setEditingId(null);
              if (unchanged) return;
              const next = updateReviewItem(item, editorDraft);
              setItems((current) => current.map((candidate) => candidate.id === item.id ? next : candidate));
              setStatus(`${editorDraft.description} está preparado y sigue pendiente de incorporación.`);
            }}
          />
        ) : undefined;
        const dependencyBlocked = Boolean(item.dependency && !dependencyIsResolved); const isSaving = savingIds.has(sourceItemId(viewId)); const decisionActions = !selectionMode && item.decision === "pending" && isReviewReady(item) ? <Button variant="primary" data-review-decision-action disabled={dependencyBlocked || isSaving} onClick={() => incorporateItems([viewId])}>{isSaving ? "Guardando…" : "Incorporar"}</Button> : undefined;
         return <ReviewTransactionCard key={viewId} item={toReviewItem(item)} privateAmounts={privateAmounts} inlineAmount={showInlineContent ? amountNode : undefined} inlineContent={showInlineContent ? inlineContent : undefined} inlineIssues={showInlineContent ? inlineIssues : undefined} preparationKey={item.preparation} historyKey={item.history} historyLabel={historyLabels[item.history]} reopened={item.reopened} decisionKey={item.decision} blockingIssueCount={item.blockingIssues.length} attentionIssues={item.attentionIssues} exiting={exitingIds.has(sourceItemId(viewId))} editing={canInteractWithQueue && !selectionMode && isEditing} editLabel="Más detalles" editButtonTone="secondary" onEdit={canInteractWithQueue && !selectionMode ? () => {setEditingId(viewId); setEditorDraft(reviewItemToEditorInput(item));} : undefined} onCloseEdit={canInteractWithQueue && !selectionMode ? () => setEditingId(null) : undefined} selectionControl={canInteractWithQueue && canSelect ? <label className="ui-review-selection" data-review-selection-control><input type="checkbox" checked={isSelected} aria-label={`Seleccionar ${item.transaction.description}`} onChange={() => setSelectedIds((current) => isSelected ? current.filter((id) => id !== viewId) : [...current, viewId])} /><span className="sr-only">Seleccionar para incorporación</span></label> : undefined} selected={isSelected} selectionMode={canInteractWithQueue && canSelect} onSelect={canInteractWithQueue && canSelect ? () => setSelectedIds((current) => isSelected ? current.filter((id) => id !== viewId) : [...current, viewId]) : undefined} editor={canInteractWithQueue && !selectionMode ? editor : undefined} decisionActions={canInteractWithQueue && !selectionMode ? decisionActions : undefined} suppressActions={selectionMode} />;
      })}</div>{queueItems.length === 0 ? <div id="review-empty-state" className="ui-review-page-state ui-review-page-state--empty" data-review-state-panel="empty" role="status" tabIndex={-1}><strong>No hay movimientos pendientes de revisión.</strong><p>Cuando una sincronización detecte algo nuevo o modificado, aparecerá aquí. Movimientos sólo contiene lo que ya incorporaste.</p></div> : visibleQueueItems.length === 0 ? <div id="review-filter-empty" className="ui-review-archetype__empty" role="status" tabIndex={-1}><strong>No hay movimientos en esta segmentación.</strong><button className="button secondary" type="button" onClick={() => {setFilter("all"); cancelSelection();}}>Mostrar todos</button></div> : null}
    </>}</section></LabSection>;
}
