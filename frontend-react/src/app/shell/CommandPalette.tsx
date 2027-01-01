import {useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {CornerDownLeft, Search} from "lucide-react";
import {commandSearchApi} from "../commandSearchApi";
import {commandShortcut} from "./commandShortcut";
import {useDebouncedValue} from "../../shared/hooks/useDebouncedValue";
import {wrapTabFocus} from "../../ui/controls/wrapTabFocus";
import {isComposing} from "../../ui/foundations/isComposing";
import {hasOpenDialog} from "../../shared/lib/dialogFocus";
import {ensureCurrentHistoryEntryId, historyEntryId, historyParentEntryId, subscribeRoute} from "../../shared/lib/navigation";
import type {SectionActionRuntime, SectionDefinition} from "../contracts";
import type {CommandSearchGroup} from "../../shared/model/search";
import {t, useI18n} from "../../shared/i18n/catalog";

const recentCommandsKey = "app.command-palette.recent";
const sectionTitle = "app-section-title";
const focusableSelector = "button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex='-1'])";
const childAfterAncestor = (parentByEntry: Map<string, string>, ancestorId: string, descendantId: string): string | null => {
  let childId = descendantId;
  const visited = new Set<string>();
  while (!visited.has(childId)) {
    visited.add(childId);
    const parentId = parentByEntry.get(childId);
    if (!parentId) return null;
    if (parentId === ancestorId) return childId;
    childId = parentId;
  }
  return null;
};

const searchKey = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\breglas\b/g, "regla");

type PaletteItem = {
  id: string;
  title: string;
  detail: string;
  run: () => void;
  recent: boolean;
};

const readRecentCommandIds = () => {
  try {
    const stored = JSON.parse(window.localStorage.getItem(recentCommandsKey) || "[]");
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string").slice(0, 5) : [];
  } catch {
    return [];
  }
};

export function CommandPalette({
  open,
  onOpen,
  onClose,
  sections,
  runtime,
  onOpenHref,
  demoMode = false,
  privacyMode = false,
  togglePrivacyMode,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  sections: readonly SectionDefinition[];
  runtime: SectionActionRuntime;
  onOpenHref: (href: string) => void;
  demoMode?: boolean;
  privacyMode?: boolean;
  togglePrivacyMode?: () => void;
}) {
  const {t: tr} = useI18n();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{query: string; groups: CommandSearchGroup[]; error?: string} | null>(null);
  const [recentIds, setRecentIds] = useState(readRecentCommandIds);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const term = query.trim();
  const debounced = useDebouncedValue(open ? term : "", 200);
  const remoteQuery = open && debounced === term && term.length >= 2 ? term : "";
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const skipFocusReturnRef = useRef(false);
  const categoryQueriesByEntryRef = useRef(new Map<string, string>());
  const sectionOrigins = useRef(new Map<string, string>());
  const openerId = useRef("");
  const pendingFocus = useRef<string | null>(null);
  const listboxId = useId();
  const showSearch = useEffectEvent((text?: string) => {
    if (text !== undefined) setQuery(text);
    setActiveKey(null);
    onOpen();
  });
  const closeSearch = useEffectEvent((navigating = false) => {
    if (!open) return;
    skipFocusReturnRef.current = navigating;
    onClose();
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposing(event)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (hasOpenDialog()) return;
        showSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const parents = new Map<string, string>();
    const searches = categoryQueriesByEntryRef.current;
    let active = ensureCurrentHistoryEntryId();
    return subscribeRoute((event) => {
      const previous = active;
      active = ensureCurrentHistoryEntryId();
      const parent = historyParentEntryId();
      if (parent) parents.set(active, parent);
      if (!event || previous === active) return;
      const child = childAfterAncestor(parents, active, previous);
      const query = child && searches.get(child);
      if (query != null) showSearch(query);
      else if (searches.has(active) && childAfterAncestor(parents, previous, active)) closeSearch(true);
      else if (parents.get(previous) === active && sectionOrigins.current.has(previous)) {
        pendingFocus.current = sectionOrigins.current.get(previous)!;
      } else if (parents.get(active) === previous && sectionOrigins.current.has(active)) {
        pendingFocus.current = sectionTitle;
      }
    });
  }, []);

  // Section tools are remounted in the header when returning to a cached screen.
  // Resolve the original control only after the new section is in the DOM.
  useLayoutEffect(() => {
    if (open || !pendingFocus.current) return;
    const target = document.getElementById(pendingFocus.current);
    pendingFocus.current = null;
    const heading = document.getElementById(sectionTitle);
    const tools = document.querySelector(".app-section-tools");
    const visible = [target, heading, tools?.querySelector<HTMLInputElement>('input[type="search"]'),
      tools?.querySelector<HTMLButtonElement>("button:enabled")].find(element => {
      if (!element || element.closest("[inert]") || element.matches(":disabled")) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1 && rect.top >= 0 && rect.bottom <= window.innerHeight
        && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    });
    (visible ?? document.getElementById("main-content"))?.focus({preventScroll: true});
  }, [open, runtime.activeTab]);

  useEffect(() => {
    if (!open) {
      setActiveKey(null);
      return;
    }
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openerId.current = returnFocus?.id || sectionTitle;
    inputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeSearch();
        return;
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      wrapTabFocus(event, Array.from(dialogRef.current.querySelectorAll<HTMLElement>(focusableSelector)));
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (skipFocusReturnRef.current) {
        skipFocusReturnRef.current = false;
        return;
      }
      returnFocus?.focus({preventScroll: true});
    };
  }, [open]);

  useEffect(() => {
    setResult(null);
    if (!remoteQuery) return;
    const controller = new AbortController();
    const {signal} = controller;
    commandSearchApi.search(remoteQuery, signal).then((payload) => {
      if (signal.aborted) return;
      setResult({query: remoteQuery, groups: payload.groups});
    }).catch(() => {
      if (!signal.aborted) setResult({query: remoteQuery, groups: [], error: t("common.searchError")});
    });
    return () => controller.abort();
  }, [remoteQuery]);

  if (!open) return null;
  const commands: PaletteItem[] = sections.map(({id, label}) => ({
    id: `section:${id}`, title: label, detail: tr("palette.openSection"), recent: true,
    run: () => runtime.navigate(id),
  }));
  const actions = new Set<string>();
  for (const {id, label, action} of sections) {
    if (actions.has(action.label)) continue;
    actions.add(action.label);
    commands.push({
      id: `action:${id}`, title: action.label, detail: tr("palette.actionOf", {label}), recent: true,
      run: () => { void action.onClick(runtime); },
    });
  }

  const shortcuts = [
    ["apply", tr("palette.shortcutApply"), "review", "focus=review-rules"],
    ["rules", tr("palette.shortcutRules"), "settings", "focus=rules"],
    ["new-rule", tr("settings.rules.titleNew"), "settings", "focus=new-rule"],
    ["csv", tr("nav.importCsv"), "review", "focus=csv-import"],
    ["profiles", tr("settings.csv.title"), "settings", "settings_section=imports"],
    ["categories", tr("settings.categories"), "settings", "settings_section=classification"],
    ["data", tr("settings.section.data.description"), "settings", "settings_section=data"],
    ["security", tr("settings.section.security.title"), "settings", "settings_section=security"],
    ["mcp", tr("settings.section.mcp.title"), "settings", "settings_section=mcp"],
  ] as const;
  const frequent = commands.slice();
  for (const [id, title, tab, query] of shortcuts) {
    if (demoMode && (id === "security" || id === "mcp")) continue;
    commands.push({
      id: `shortcut:${id}`, title, detail: tr(tab === "review" ? "nav.review" : "nav.settings"), recent: true,
      run: () => runtime.navigate(tab, {search: new URLSearchParams(query)}),
    });
  }
  if (togglePrivacyMode) {
    commands.push({
      id: "action:privacy",
      title: tr(privacyMode ? "common.showAmounts" : "common.hideAmounts"),
      detail: tr("palette.privacy"),
      recent: true,
      run: togglePrivacyMode,
    });
  }

  const visible = remoteQuery === result?.query ? result : null;
  const groups: {label: string; items: PaletteItem[]}[] = [];
  if (term) {
    const search = searchKey(term);
    const matches = commands.filter((item) => searchKey(`${item.title} ${item.detail}`).includes(search));
    if (matches.length) groups.push({label: tr("palette.actionsAndSections"), items: matches});
    const labels = {accounts: tr("nav.accounts"), categories: tr("settings.categories"), transactions: tr("nav.transactions"), rules: tr("settings.rules")};
    for (const {id, label, items} of visible?.groups ?? []) {
      groups.push({label: labels[id] ?? label, items: items.map((item) => {
        let detail = item.detail;
        if (id === "accounts" && detail === "Cuenta corriente") detail = tr("accounts.checking");
        if (id === "accounts" && detail === "Cuenta de ahorro") detail = tr("accounts.savings");
        if (id === "categories" && detail === "Gasto") detail = tr("review.expense");
        if (id === "categories" && detail === "Ingreso") detail = tr("review.income");
        return {...item, detail, recent: false, run: () => onOpenHref(item.href)};
      })});
    }
  } else {
    const recent = recentIds.flatMap((id) => commands.filter((item) => item.id === id));
    if (recent.length) groups.push({label: tr("palette.recent"), items: recent});
    groups.push({label: tr("palette.frequent"), items: frequent});
  }
  // Remote results arrive after local commands. Keep the chosen command,
  // including which copy was chosen when it is also in Recent.
  const items = groups.flatMap(group => group.items.map(item => ({...item, key: group.label + ":" + item.id})));
  const activeIndex = Math.max(0, items.findIndex(item => item.key === activeKey));
  const optionId = (index: number) => `${listboxId}-${index}`;
  const select = (index: number, reveal = false) => {
    if (!items[index]) return;
    setActiveKey(items[index].key);
    if (reveal) document.getElementById(optionId(index))?.scrollIntoView?.({block: "nearest", behavior: "instant"});
  };
  let optionIndex = 0;

  const run = (item: PaletteItem) => {
    if (item.recent) {
      const next = [item.id, ...recentIds.filter((id) => id !== item.id)].slice(0, 5);
      setRecentIds(next);
      try {
        window.localStorage.setItem(recentCommandsKey, JSON.stringify(next));
      } catch {
        // Storage can be disabled or full; the selected action must still run.
      }
    }
    const changesSection = item.id.startsWith("section:") && item.id !== `section:${runtime.activeTab}`;
    if (changesSection) {
      skipFocusReturnRef.current = true;
      pendingFocus.current = sectionTitle;
    } else if (item.id === "shortcut:profiles" && runtime.activeTab !== "settings") {
      // The profiles view resolves the destination after its initial read.
      skipFocusReturnRef.current = true;
    }
    onClose();
    item.run();
    const destination = historyEntryId();
    if (destination && changesSection) sectionOrigins.current.set(destination, openerId.current);
    if (destination && item.id.startsWith("category:") && new URL(window.location.href).searchParams.has("category")) {
      categoryQueriesByEntryRef.current.set(destination, query);
    }
  };

  return createPortal(
    <div className="command-palette-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target !== event.currentTarget) return;
      // Don't let the pointer blur the opener after the dialog restores focus.
      event.preventDefault();
      onClose();
    }}>
      <div ref={dialogRef} className="command-palette" role="dialog" aria-modal="true" aria-label={tr("nav.searchAndRun")}>
        <label className="command-palette-search">
          <Search aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            aria-label={tr("nav.searchAllApp")}
            aria-autocomplete="list"
            value={query}
            placeholder={tr("palette.placeholder")}
            aria-controls={listboxId}
            aria-activedescendant={items[activeIndex] ? optionId(activeIndex) : undefined}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveKey(null);
              if (listRef.current) listRef.current.scrollTop = 0;
            }}
            onKeyDown={(event) => {
              if (isComposing(event.nativeEvent)) return;
              if (event.key === "ArrowDown") { event.preventDefault(); select(Math.min(activeIndex + 1, items.length - 1), true); }
              if (event.key === "ArrowUp") { event.preventDefault(); select(Math.max(activeIndex - 1, 0), true); }
              if (event.key === "Enter" && items[activeIndex]) { event.preventDefault(); run(items[activeIndex]); }
            }}
          />
          <kbd aria-hidden="true">{commandShortcut()}</kbd>
        </label>
        <div id={listboxId} ref={listRef} className="command-palette-results" role="listbox" tabIndex={-1}
          aria-label={tr("palette.resultsLabel")}>
          {groups.map((group) => <section key={group.label} className="command-palette-group"><h2>{group.label}</h2>{group.items.map((item) => {
            const index = optionIndex++;
            return <button id={optionId(index)} key={item.id} className={index === activeIndex ? "active" : ""}
              role="option" aria-selected={index === activeIndex} type="button"
              onFocus={event => select(index, event.currentTarget.matches(":focus-visible"))}
              onMouseMove={event => {
                if (document.activeElement === inputRef.current && (event.movementX || event.movementY)) select(index);
              }}
              onClick={() => run(item)}>
              <span><strong>{item.title}</strong><small>{item.detail}</small></span><CornerDownLeft aria-hidden="true" />
            </button>;
          })}</section>)}
          {!items.length && !visible?.error ? <p className="command-palette-empty">{tr("common.noResults")}</p> : null}
          {visible?.error ? <p className="command-palette-empty" role="alert">{visible?.error}</p> : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
