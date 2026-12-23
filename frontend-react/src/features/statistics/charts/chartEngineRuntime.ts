import {lazy} from "react";
import {statisticsChartEngine} from "./chartEngineSelection";

export const CategoryChartEngine = statisticsChartEngine === "ag-charts"
  ? lazy(() => import("./engines/ag/AgCategoryDonut"))
  : lazy(() => import("./engines/svg/SvgCategoryDonut"));
