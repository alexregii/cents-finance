import {useDesktop} from "../../shared/hooks/useDesktop";
import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {Bookmark, BookmarkPlus, Settings2} from "lucide-react";
import {ledgerMonth} from "../../format";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import {Button, TextButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {buildTransactionParams, categoryFamilyTokens, type TransactionUrlFilters} from "./transactionModel";
import {useI18n} from "../../shared/i18n/catalog";
import {
  MAX_SAVED_TRANSACTION_VIEWS,
  SAVED_TRANSACTION_VIEWS_KEY,
  readSavedTransactionViews,
  resolveSavedTransactionView,
  savedTransactionViewFilters,
  writeSavedTransactionViews,
  type SavedTransactionView,
} from "./savedTransactionViews";

type Menu = "list" | "manage" | "save" | "rename";

function focusControl(element: HTMLElement | null) {
  element?.focus({preventScroll: true});
}

export function SavedTransactionViewsPanel({filters, bootstrap, onOpenView, isActive = true, open, onClose}: {
  filters: TransactionUrlFilters;
  bootstrap: BootstrapPayload;
  isActive?: boolean;
  onOpenView?: (search: URLSearchParams) => void;
  open: boolean;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const [views, setViews] = useState<SavedTransactionView[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [menu, setMenu] = useState<Menu>("list");
  const [feedback, setFeedback] = useState<{message: string; error?: boolean; openedId?: string}>();
  const panelRef = useRef<HTMLElement>(null);
  const focusRequested = useRef(false);
  const selectedView = views.find(({id}) => id === selectedId);
  const relativeMonth = filters.month === ledgerMonth() && !filters.dateFrom && !filters.dateTo;
  if (!open && menu !== "list") setMenu("list");

  if (menu === "rename" && !selectedView) setMenu("manage");
  useEffect(() => {
    if (!isActive) return;
    const refreshViews = (event?: StorageEvent) => {
      if (!event || event.key === SAVED_TRANSACTION_VIEWS_KEY || event.key === null) setViews(readSavedTransactionViews());
    };
    refreshViews();
    window.addEventListener("storage", refreshViews);
    return () => window.removeEventListener("storage", refreshViews);
  }, [isActive]);

  useEffect(() => {
    if (!feedback || feedback.error || feedback.openedId) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const closeEditor = () => {
    setFeedback((previous) => previous?.error ? undefined : previous);
    onClose();
  };

  const openEditor = (editor: Exclude<Menu, "list">) => {
    focusRequested.current = true;
    setMenu(editor);
  };
  const control = useRef<HTMLElement | null>(null);
  const focusEditor = (element: HTMLElement | null) => {control.current = element;};
  useLayoutEffect(() => {
    // The parent dialog reopens after its children's refs when leaving Manage.
    if (!focusRequested.current) return;
    focusRequested.current = false;
    focusControl(control.current);
  }, [menu]);

  const startSave = () => {
    if (views.length >= MAX_SAVED_TRANSACTION_VIEWS) {
      setFeedback({error: true, message: t("tx.maxViews", {max: MAX_SAVED_TRANSACTION_VIEWS})});
      return;
    }
    setFeedback(undefined);
    openEditor("save");
  };

  const persist = (next: SavedTransactionView[], message: string) => {
    if (!writeSavedTransactionViews(next)) {
      setFeedback({error: true, message: t("tx.viewsSaveError")});
      return false;
    }
    setViews(next);
    setFeedback({message});
    return true;
  };

  const saveEditor = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "").trim();
    if (!name) {
      setFeedback({error: true, message: t("tx.viewNameRequired")});
      focusControl(event.currentTarget.querySelector("input"));
      return;
    }
    if (menu === "rename") {
      if (!selectedView) return;
      const next = views.map((view) => view === selectedView ? {...view, name} : view);
      if (!persist(next, t("tx.viewNameUpdated"))) return;
    } else {
      const view: SavedTransactionView = {
        id: window.crypto?.randomUUID?.() || `saved-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name,
        filters: savedTransactionViewFilters(filters),
        dateMode: data.has("relative") ? "current-month" : "fixed",
      };
      if (!persist([view, ...views], t("tx.viewSaved"))) return;
      setSelectedId(view.id);
    }
    closeEditor();
  };

  const removeSelected = () => {
    if (!selectedView) return;
    const next = views.filter((view) => view !== selectedView);
    if (!persist(next, t("tx.viewDeleted"))) return;
    setSelectedId("");
    if (next.length) focusControl(panelRef.current?.querySelector("select") ?? null);
    else closeEditor();
  };

  const openView = (view: SavedTransactionView) => {
    if (!onOpenView) return;
    const nextFilters = resolveSavedTransactionView(view);
    const search = buildTransactionParams(nextFilters, {compact: true, forRoute: true});
    // An empty saved view explicitly resets the prior search in this history entry.
    onClose();
    onOpenView(search.size ? search : buildTransactionParams(nextFilters, {forRoute: true}));
    setSelectedId(view.id);
    setFeedback({openedId: view.id, message: t("tx.viewOpened", {name: view.name})});
  };

  const desktop = useDesktop();
  const unavailableFilters: string[] = [];
  const openedView = views.find(({id}) => id === feedback?.openedId);
  if (openedView) {
    const {account, category, categoryFamily} = filters;
    const hasCategory = (id: string) => bootstrap.categories.some((item) => String(item.id) === id && item.active && !item.merged_into);
    if (account && account === openedView.filters.account && !bootstrap.accounts.some((item) => String(item.id) === account && item.active)) {
      unavailableFilters.push(t("tx.inactiveFilterAccount", {id: account}));
    }
    if (category && category === openedView.filters.category && !hasCategory(category)) unavailableFilters.push(t("tx.inactiveFilterCategory", {id: category}));
    const savedFamilies = categoryFamilyTokens(openedView.filters.categoryFamily);
    for (const family of categoryFamilyTokens(categoryFamily)) {
      if (family !== "uncategorized" && savedFamilies.includes(family) && !hasCategory(family)) unavailableFilters.push(t("tx.inactiveFilterFamily", {id: family}));
    }
  }

  return <section ref={panelRef} className="transactions-saved-views" aria-label={t("tx.savedViews")}>
    {open && <ActionSheet inline={desktop && menu === "list"} title={{list: t("tx.savedViews"), manage: t("tx.manageViews"), save: t("tx.saveView"), rename: t("tx.renameView")}[menu]} onClose={closeEditor}>
      {feedback?.error && <p className="transactions-saved-views__feedback" role="alert">{feedback.message}</p>}
      {menu === "list" && <div className="ui-sheet__menu">
        {!views.length && <p className="transactions-saved-views__feedback">{t("tx.noSavedViews")}</p>}
        <Button ref={focusEditor} onClick={startSave}><BookmarkPlus aria-hidden="true" />{t("tx.saveCurrentFilters")}</Button>
        {views.length > 0 && <Button onClick={() => openEditor("manage")}><Settings2 aria-hidden="true" />{t("tx.manageViews")}</Button>}
        {views.map((view) => <Button key={view.id} disabled={!onOpenView} onClick={() => openView(view)}>
          <Bookmark aria-hidden="true" /><span>{view.name}</span>
        </Button>)}
      </div>}
      {menu === "manage" && <div className="transactions-saved-views__editor">
        <label>{t("tx.viewLabel")}
          <select ref={focusEditor} className="ui-select" value={selectedView?.id ?? ""} onChange={(event) => {setSelectedId(event.target.value); if (feedback?.error) setFeedback(undefined);}}>
            <option value="">{t("tx.chooseView")}</option>
            {views.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <div className="ui-sheet__actions">
          <Button variant="secondary" disabled={!selectedView} onClick={() => {setFeedback(undefined); openEditor("rename");}}>{t("tx.rename")}</Button>
          <TextButton className="transactions-saved-views__remove" disabled={!selectedView} onClick={removeSelected}>{t("tx.deleteView")}</TextButton>
        </div>
        {feedback && !feedback.error && !feedback.openedId && <p className="transactions-saved-views__feedback" role="status">{feedback.message}</p>}
        <TextButton onClick={() => {
          setMenu("list");
          if (feedback?.error) setFeedback(undefined);
          focusRequested.current = true;
        }}>{t("common.back")}</TextButton>
      </div>}
    {menu === "save" || menu === "rename" ? <form className="transactions-saved-views__editor" aria-label={t(menu === "save" ? "tx.saveView" : "tx.renameView")} onSubmit={saveEditor}>
      <label>{t("tx.viewNameLabel")}
        <input className="ui-input" ref={focusEditor} name="name" autoComplete="off" maxLength={60} required defaultValue={menu === "rename" ? selectedView?.name : ""} />
      </label>
      {menu === "save" && relativeMonth ? <label className="transactions-saved-views__relative">
        <input type="checkbox" name="relative" defaultChecked />
        {t("tx.useCurrentMonth")}
      </label> : null}
      <div className="ui-sheet__actions">
        <TextButton onClick={closeEditor}>{t("common.cancel")}</TextButton>
        <Button type="submit" variant="primary">{t(menu === "save" ? "tx.saveView" : "tx.saveName")}</Button>
      </div>
    </form> : null}
    </ActionSheet>}
    {!open && feedback && !feedback.error && <p className={feedback.openedId ? "sr-only" : "transaction-notice transactions-saved-views__notice"} role="status">{feedback.message}</p>}
    {unavailableFilters.length ? <p className="transactions-saved-views__feedback" role="alert">{t("tx.staleViewFilters", {items: unavailableFilters.join(" · ")})}</p> : null}
  </section>;
}
