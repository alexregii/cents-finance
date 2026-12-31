import type {ComponentType, ReactNode} from "react";
import type {LucideIcon} from "lucide-react";
import type {BootstrapPayload, OptionsPayload} from "../shared/model/bootstrap";
import type {AppNavigation, Tab} from "../shared/lib/navigation";
import type {AppPreferences, AppPreferencesWriteResult} from "../shared/lib/appPreferences";

export interface SectionActionRuntime extends AppNavigation {
  reload: () => Promise<void>;
}

export interface AppNavigationState extends AppNavigation {
  preload: (tab: Tab) => Promise<void>;
  cachedTabs: readonly Tab[];
  cachedRoutes: Readonly<Partial<Record<Tab, string>>>;
  routeKey: string;
  newMovementToken: number;
  newMovementDate?: string;
  openMovementOn?: (date: string) => void;
  planningComposerToken: number;
}

export interface SectionRuntime extends SectionActionRuntime, AppNavigationState {
  bootstrap: BootstrapPayload;
  options: OptionsPayload | null;
  privacyMode: boolean;
  demoMode?: boolean;
  appPreferences: AppPreferences;
  savedPreferences: AppPreferences;
  updateAppPreferences: (preferences: AppPreferences) => AppPreferencesWriteResult;
}

export interface SectionAction {
  label: string;
  Icon: LucideIcon;
  onClick: (runtime: SectionActionRuntime) => void | Promise<void>;
}

/** Screens only receive their own location and activation state. */
export type SectionContent = Omit<SectionRuntime, "preload" | "activeTab" | "cachedTabs" | "cachedRoutes"> & {
  isActive: boolean;
  validatingCache?: boolean;
};

export interface SectionDefinition {
  id: Tab;
  label: string;
  Icon: ComponentType;
  navigationGroup: "primary" | "secondary";
  action: SectionAction;
  render: (runtime: SectionContent) => ReactNode;
  preload?: () => Promise<unknown>;
}
