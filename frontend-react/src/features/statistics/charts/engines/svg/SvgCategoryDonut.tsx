import {formatPercent} from "../../../statisticsFormatting";
import {categorySegmentKey, type CategoryPlotProps} from "../../chartTypes";

const CX = 110;
const CY = 110;
const R = 90;

function polar(angleDeg: number, radius: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return `${CX + radius * Math.cos(rad)} ${CY + radius * Math.sin(rad)}`;
}

function arcPath(startDeg: number, endDeg: number, radius = R): string {
  const sweep = endDeg - startDeg;
  const start = polar(startDeg, radius);
  const arc = `A ${radius} ${radius} 0`;
  if (sweep >= 359.9) {
    const mid = polar(startDeg + 180, radius);
    return `M ${start} ${arc} 1 1 ${mid} ${arc} 1 1 ${start}`;
  }
  const large = sweep > 180 ? 1 : 0;
  return `M ${start} ${arc} ${large} 1 ${polar(endDeg, radius)}`;
}

export default function SvgCategoryDonut({
  segments, total, title, format, selectedKey, onSelectSegment, focusedKey, onFocusSegment,
}: CategoryPlotProps) {
  let cursorDeg = 0;
  let focusPath: string | undefined;
  const hasSelection = selectedKey !== null;
  return (
    <svg
      className="donut-svg"
      viewBox="0 0 220 220"
      fill="none"
      aria-label={title}
      onClick={() => {
        if (hasSelection) onSelectSegment(null);
      }}
    >
      <circle className="donut-track" cx={CX} cy={CY} r={R} strokeWidth="20" />
      {segments.map((segment) => {
        const key = categorySegmentKey(segment);
        const spanDeg = (segment.amount / total) * 360;
        const gapDeg = segments.length === 1 ? 0 : Math.min(2.4, spanDeg * 0.22);
        const startDeg = cursorDeg + gapDeg / 2;
        const endDeg = cursorDeg + spanDeg - gapDeg / 2;
        cursorDeg += spanDeg;
        if (key === focusedKey) focusPath = arcPath(startDeg, endDeg, 106);
        const selected = selectedKey === key;
        const dimmed = hasSelection && !selected;
        const amount = format.amount(segment.amount);
        const percent = formatPercent(segment.percentage);
        const toggle = () => onSelectSegment(selected ? null : key);
        return (
          <path
            key={key}
            className="donut-segment"
            data-segment-key={key}
            data-selected={selected || undefined}
            data-dimmed={dimmed || undefined}
            d={arcPath(startDeg, endDeg)}
            stroke={segment.color}
            strokeWidth={selected ? 24 : 20}
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            aria-label={`${segment.family_name}: ${amount}, ${percent}`}
            onFocus={() => onFocusSegment?.(key)}
            onBlur={() => onFocusSegment?.(null)}
            onClick={(event) => {
              event.stopPropagation();
              toggle();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                toggle();
              } else if (event.key === "Escape" && selected) {
                event.preventDefault();
                onSelectSegment(null);
              }
            }}
          >
            <title>{segment.family_name}: {amount} · {percent}</title>
          </path>
        );
      })}
      {focusPath && <g className="donut-focus" aria-hidden="true" pointerEvents="none" strokeLinecap="round">
        <path d={focusPath} strokeWidth="8" />
        <path d={focusPath} strokeWidth="4" />
      </g>}
    </svg>
  );
}
