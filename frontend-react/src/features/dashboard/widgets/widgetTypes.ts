import type {ReactNode} from "react";
import type {BootstrapPayload} from "../../../shared/model/bootstrap";
import type {DashboardData} from "../../../shared/model/dashboard";

export interface DashboardWidgetProps {
  data: BootstrapPayload;
  bootstrap: DashboardData;
  compact: boolean;
  desktop: boolean;
  privateAmounts: boolean;
  onAddTransaction: () => void;
  onOpenAccounts: () => void;
  onCreateObjective: () => void;
  onHideActivation: () => void;
  onOpenTransactions: () => void;
  onReview: () => void;
  onStats: () => void;
}

export interface DashboardWidgetDefinition {
  id: string;
  title: string;
  region: "hero" | "decision" | "activity" | "more";
  /**
   * Controls only this widget's representation in the customizable layout.
   * It must never be used to suppress an operational decision or its action.
   */
  hideable: boolean;
  reorderable: boolean;
  available: (props: Pick<DashboardWidgetProps, "data" | "bootstrap">) => boolean;
}

export interface DashboardPanelDefinition extends DashboardWidgetDefinition {
  render: (props: DashboardWidgetProps) => ReactNode;
}
