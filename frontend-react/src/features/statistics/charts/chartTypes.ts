import type {StatisticsActivityStatus, StatisticsCategoryShare} from "../types";

export interface ChartFormat {
  amount: (value: number) => string;
  tick: (value: number) => string;
}

export interface FinanceChartPoint {
  date: string;
  income: number | null;
  netExpense: number | null;
  netResult?: number | null;
  activityStatus?: StatisticsActivityStatus;
  isPartial?: boolean;
}

export interface FinanceChartProps {
  points: FinanceChartPoint[];
  title: string;
  height?: number;
  granularity?: "month" | "day";
  selectedDate?: string;
  onSelectPoint?: (date: string) => void;
}

export interface FinanceDatum extends FinanceChartPoint {
  displayLabel: string;
  netResult: number | null;
}

export interface FinancePlotProps {
  points: FinanceDatum[];
  datesOnly?: boolean;
  titleId: string;
  height: number;
  captionId: string;
  selectedIndex: number;
  onSelectPoint?: (date: string) => void;
  onHover: (index: number | null) => void;
  format: ChartFormat;
}

export interface CategorySegment extends StatisticsCategoryShare {
  amount: number;
  color: string;
}

export function categorySegmentKey(segment: Pick<CategorySegment, "family_id">): string {
  return segment.family_id === null ? "uncategorized" : String(segment.family_id);
}

export interface CategoryChartProps {
  segments: CategorySegment[];
  total: number;
  label: string;
}

export interface CategoryPlotProps extends CategoryChartProps {
  title: string;
  format: ChartFormat;
  selectedKey: string | null;
  onSelectSegment: (key: string | null) => void;
  focusedKey?: string | null;
  onFocusSegment?: (key: string | null) => void;
}
