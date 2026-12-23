import type {ComponentType} from "react";
import type {StatisticsViewProps} from "./StatisticsView";

export type StatisticsViewModule = {StatisticsView: ComponentType<StatisticsViewProps>};

type StatisticsViewImporter = () => Promise<StatisticsViewModule>;

export function createStatisticsViewLoader(importer: StatisticsViewImporter) {
  let pending: Promise<StatisticsViewModule> | null = null;

  return () => {
    if (!pending) {
      pending = importer().catch((error: unknown) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
}

export const loadStatisticsView = createStatisticsViewLoader(() => import("./StatisticsView"));
