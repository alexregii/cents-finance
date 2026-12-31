import {startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState} from "react";
import {navigateRoute, parseRoute, readInitialAction, resumeSearch, screenUrl, subscribeRoute, useRouteKey, type AppNavigation, type Tab} from "../../shared/lib/navigation";
import {transactionIntentHref} from "../../shared/lib/transactionIntent";
import {useTabPosition} from "./useTabPosition";
import {sectionById} from "../sections";
import type {AppNavigationState} from "../contracts";

const warmTabs: readonly Tab[] = ["transactions", "review", "statistics"];
const cacheableTabs: readonly Tab[] = [...warmTabs, "planning"];

function warmScreens(prepare: (tab: Tab) => Promise<void>) {
  let cancelled = false;
  let index = 0;
  let idle: number | undefined;
  const load = () => {
    if (!cancelled) void prepare(warmTabs[index++]).then(schedule);
  };
  function schedule() {
    if (cancelled || index >= warmTabs.length) return;
    if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(load, {timeout: 5_000});
    else timer = window.setTimeout(load, 200);
  }
  let timer = window.setTimeout(schedule, 2_500);
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback?.(idle);
  };
}

interface NavigationOptions {
  ready: boolean;
  onNavigate: () => void;
  onOpenNewMovement: () => void;
  onPreload?: (tab: Tab, search: URLSearchParams) => unknown;
}

export function useAppNavigation({ready, onNavigate, onOpenNewMovement, onPreload}: NavigationOptions): AppNavigationState {
  const routeKey = useRouteKey();
  const {tab: activeTab} = parseRoute(new URL(routeKey));
  const [cachedRoutes, setCachedRoutes] = useState<AppNavigationState["cachedRoutes"]>(() =>
    cacheableTabs.includes(activeTab) ? {[activeTab]: routeKey} : {});
  if (cacheableTabs.includes(activeTab) && cachedRoutes[activeTab] !== routeKey) {
    setCachedRoutes({...cachedRoutes, [activeTab]: routeKey});
  }
  const cachedTabs = useMemo(() => cacheableTabs.filter((tab) => cachedRoutes[tab]), [cachedRoutes]);
  // Navigation events read the last committed locations, including a filter
  // replaced while another tab was being prefetched.
  const locations = useRef(cachedRoutes);
  useLayoutEffect(() => {locations.current = cachedRoutes;}, [cachedRoutes]);
  const [newMovementDate, setNewMovementDate] = useState<string>();
  const [newMovementToken, setNewMovementToken] = useState(0);
  const [planningComposerToken, setPlanningComposerToken] = useState(0);

  const preload = useCallback(async (tab: Tab) => {
    if (locations.current[tab]) return;
    try {
      const search = resumeSearch(tab);
      const target = screenUrl(tab, search);
      await Promise.all([onPreload?.(tab, search), sectionById(tab).preload?.()]);
      if (warmTabs.includes(tab)) {
        startTransition(() => setCachedRoutes((routes) => routes[tab] ? routes : {...routes, [tab]: target}));
      }
    } catch {
      // A speculative load must never prevent navigation or a later retry.
    }
  }, [onPreload]);

  const prepareIdle = useEffectEvent((tab: Tab) => preload(tab));
  useEffect(() => {
    if (ready && activeTab === "dashboard") return warmScreens(prepareIdle);
  }, [activeTab, ready]);

  const preparePosition = useTabPosition(activeTab);
  const visit = useCallback<AppNavigation["navigate"]>((tab, options) => {
    const search = options?.search ?? resumeSearch(tab, locations.current[tab]);
    preparePosition(tab, !options?.search && !options?.hash);
    navigateRoute({tab, ...options, search});
  }, [preparePosition]);

  const navigate = useCallback<AppNavigation["navigate"]>((tab, transition) => {
    visit(tab, transition);
    void preload(tab);
    onNavigate();
  }, [visit, onNavigate, preload]);

  const openMovementOn = useCallback((date?: string) => {
    setNewMovementDate(date);
    setNewMovementToken((token) => token + 1);
    visit("transactions");
    onOpenNewMovement();
  }, [visit, onOpenNewMovement]);

  const openNewMovement = useCallback(() => openMovementOn(), [openMovementOn]);

  const openPlanningComposer = useCallback(() => {
    setPlanningComposerToken((token) => token + 1);
    visit("planning");
    onNavigate();
  }, [visit, onNavigate]);

  const openTransactionIntent = useCallback<AppNavigation["openTransactionIntent"]>((intent, options) => {
    const url = new URL(transactionIntentHref(intent), window.location.origin);
    navigate("transactions", {search: url.searchParams, hash: url.hash, ...options});
  }, [navigate]);

  const restore = useEffectEvent(() => {
    const {tab, search} = parseRoute();
    if (search.get("tab") === "automations") navigateRoute({tab: "settings", history: "replace"});
    void preload(tab);
    onNavigate();
  });
  useEffect(() => subscribeRoute((event) => { if (event) restore(); }), []);

  const openInitialAction = useEffectEvent(() => {
    const {action, focus} = readInitialAction();
    if (parseRoute().search.get("tab") === "automations") navigateRoute({tab: "settings", history: "replace"});
    if (action === "new-expense") openNewMovement();
    if (focus === "bank" && parseRoute().tab !== "review") navigateRoute({tab: "review", search: new URLSearchParams({focus}), history: "replace"});
  });
  useEffect(() => { if (ready) openInitialAction(); }, [ready]);

  return useMemo(() => ({
    activeTab, navigate, openNewMovement, openPlanningComposer, openTransactionIntent,
    newMovementDate, openMovementOn, newMovementToken, planningComposerToken, preload, cachedTabs, cachedRoutes, routeKey,
  }), [activeTab, navigate, openNewMovement, openPlanningComposer, openTransactionIntent,
    newMovementDate, openMovementOn, newMovementToken, planningComposerToken, preload, cachedTabs, cachedRoutes, routeKey]);
}
