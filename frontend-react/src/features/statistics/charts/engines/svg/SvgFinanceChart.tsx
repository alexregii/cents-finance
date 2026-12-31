import {useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent} from "react";
import type {FinanceDatum, FinancePlotProps} from "../../chartTypes";

function niceCeiling(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 100;
  const exp = Math.pow(10, Math.floor(Math.log10(value)));
  const norm = value / exp;
  const step = norm <= 1 ? 1 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 3 ? 3 : norm <= 4 ? 4 : norm <= 5 ? 5 : norm <= 6 ? 6 : norm <= 8 ? 8 : 10;
  return step * exp;
}

interface NetPoint {
  index: number;
  x: number;
  y: number;
  partial: boolean;
}

interface PlacedLabel {
  x: number;
  anchor: "start" | "middle" | "end";
  left: number;
  right: number;
}

const LABEL_GAP = 14;

function labelWidth(text: string, active: boolean): number {
  return text.length * 7.4 + (active ? 6 : 2);
}

function measureLabel(cx: number, text: string, active: boolean, minX: number, maxX: number): PlacedLabel {
  const w = labelWidth(text, active);
  const half = w / 2;
  if (cx - half < minX) return {x: minX, anchor: "start", left: minX, right: minX + w};
  if (cx + half > maxX) return {x: maxX, anchor: "end", left: maxX - w, right: maxX};
  return {x: cx, anchor: "middle", left: cx - half, right: cx + half};
}

function placeAxisLabels(
  points: FinanceDatum[],
  activeIndex: number,
  padL: number,
  width: number,
  padR: number,
  colW: number,
): Map<number, PlacedLabel> {
  const placed = new Map<number, PlacedLabel>();
  if (!points.length) return placed;
  const minX = padL;
  const maxX = width - padR;
  const spans: Array<[number, number]> = [];
  const collides = (candidate: PlacedLabel) =>
    spans.some(([l, r]) => candidate.left < r + LABEL_GAP && candidate.right + LABEL_GAP > l);

  const tryPlace = (index: number, active: boolean) => {
    const cx = padL + colW * (index + 0.5);
    const candidate = measureLabel(cx, points[index].displayLabel, active, minX, maxX);
    if (!active && collides(candidate)) return;
    placed.set(index, candidate);
    spans.push([candidate.left, candidate.right]);
  };

  if (activeIndex >= 0 && activeIndex < points.length) tryPlace(activeIndex, true);
  const maxW = points.reduce((acc, p) => Math.max(acc, labelWidth(p.displayLabel, false)), 28);
  const step = Math.max(1, Math.ceil((maxW + LABEL_GAP) / Math.max(colW, 1)));
  for (let i = 0; i < points.length; i += step) {
    if (i !== activeIndex) tryPlace(i, false);
  }
  return placed;
}

export default function SvgFinanceChart({
  points,
  datesOnly = false,
  titleId,
  height: plotHeight,
  captionId,
  selectedIndex: activeIndex,
  onSelectPoint,
  onHover,
  format,
}: FinancePlotProps) {
  const height = datesOnly ? 52 : plotHeight;
  const hostRef = useRef<HTMLDivElement>(null);
  const hatchId = useId().replace(/:/g, "");
  const [width, setWidth] = useState(640);
  const interactive = Boolean(onSelectPoint);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => {
      const next = Math.floor(host.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(host);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const layout = useMemo(() => {
    const maxAbs = points.reduce((acc, point) => {
      if (point.activityStatus === "unknown") return acc;
      return Math.max(
        acc,
        Math.abs(point.income ?? 0),
        Math.abs(point.netExpense ?? 0),
        Math.abs(point.netResult ?? 0),
      );
    }, 0);
    const maxV = niceCeiling(maxAbs);
    const topLabel = format.tick(maxV);
    const bottomLabel = format.tick(-maxV);
    const tickChars = Math.max(topLabel.length, bottomLabel.length, 3);
    const padL = datesOnly ? 8 : Math.min(82, Math.max(44, tickChars * 7.4 + 14));
    const padR = datesOnly ? 8 : 12;
    const padT = 12;
    const padB = 26;
    const plotW = Math.max(width - padL - padR, 1);
    const plotH = Math.max(height - padT - padB, 1);
    const midY = padT + plotH / 2;
    const halfH = plotH / 2;
    const colW = plotW / Math.max(points.length, 1);
    const barW = Math.min(22, colW * 0.56);
    const barRx = barW >= 6 ? 3 : barW >= 3 ? 1.5 : 0.5;
    const yOf = (value: number) => midY - (value / maxV) * halfH;

    const netPoints: (NetPoint | null)[] = points.map((point, index) => {
      if (point.activityStatus === "unknown" || point.netResult == null) return null;
      return {
        index,
        x: padL + colW * (index + 0.5),
        y: yOf(point.netResult),
        partial: Boolean(point.isPartial),
      };
    });

    const segments: {d: string; dashed: boolean}[] = [];
    for (let i = 0; i < netPoints.length - 1; i++) {
      const a = netPoints[i];
      const b = netPoints[i + 1];
      if (!a || !b) continue;
      segments.push({
        d: `M${a.x.toFixed(1)},${a.y.toFixed(1)} L${b.x.toFixed(1)},${b.y.toFixed(1)}`,
        dashed: a.partial || b.partial,
      });
    }

    return {maxV, padL, padR, padT, padB, plotH, midY, halfH, colW, barW, barRx, yOf, netPoints, segments};
  }, [points, width, height, format, datesOnly]);

  const placedLabels = useMemo(
    () => placeAxisLabels(points, activeIndex, layout.padL, width, layout.padR, layout.colW),
    [points, activeIndex, layout.padL, width, layout.padR, layout.colW],
  );

  const moveKeyboard = (step: number) => {
    if (!points.length) return;
    const current = activeIndex >= 0 ? activeIndex : step > 0 ? -1 : points.length;
    const next = (current + step + points.length) % points.length;
    onHover(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveKeyboard(1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveKeyboard(-1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const targetIndex = activeIndex >= 0 ? activeIndex : points.length - 1;
      const point = points[targetIndex];
      if (point) onSelectPoint?.(point.date);
    }
  };

  const showAllDots = points.length <= 14;
  const gridLevels = datesOnly ? [] : [layout.maxV, layout.maxV / 2, 0, -layout.maxV / 2, -layout.maxV];

  return (
    <div
      ref={hostRef}
      className="svg-flow-shell"
      role={interactive ? "img" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-labelledby={interactive ? titleId : undefined}
      aria-describedby={interactive ? captionId : undefined}
      aria-keyshortcuts={interactive ? "ArrowLeft ArrowRight Enter Space" : undefined}
      onKeyDown={handleKeyDown}
      onBlur={() => onHover(null)}
      onMouseLeave={() => onHover(null)}
    >
      <svg
        className="svg-flow-chart"
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        aria-hidden="true"
      >
        <defs>
          <pattern
            id={hatchId}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="5" className="svg-flow-hatch-line" />
          </pattern>
        </defs>

        {gridLevels.map((level) => {
          const y = layout.yOf(level);
          const isZero = level === 0;
          const showTick = isZero || Math.abs(level) === layout.maxV;
          return (
            <g key={level}>
              <line
                x1={layout.padL}
                y1={y}
                x2={width - layout.padR}
                y2={y}
                className={isZero ? "svg-flow-zero" : "svg-flow-grid"}
              />
              {showTick ? (
                <text x={layout.padL - 8} y={y + 3.5} textAnchor="end" className="svg-flow-tick">
                  {format.tick(level)}
                </text>
              ) : null}
            </g>
          );
        })}

        {points.map((point: FinanceDatum, index: number) => {
          const cx = layout.padL + layout.colW * (index + 0.5);
          const isActive = index === activeIndex;
          const isUnknown = point.activityStatus === "unknown";
          const isPartial = Boolean(point.isPartial);
          const incomeH = !isUnknown && point.income ? Math.max(2, (Math.abs(point.income) / layout.maxV) * layout.halfH) : 0;
          const expenseH = !isUnknown && point.netExpense ? Math.max(2, (Math.abs(point.netExpense) / layout.maxV) * layout.halfH) : 0;
          const stateClass = isActive ? "is-active" : isPartial ? "is-partial" : "";
          const label = placedLabels.get(index);
          const highlightW = Math.min(56, layout.colW * 0.84);
          const highlightX = Math.max(layout.padL, Math.min(width - layout.padR - highlightW, cx - highlightW / 2));

          return (
            <g key={point.date} className={`svg-flow-col ${stateClass}`}>
              {isActive ? (
                <rect
                  x={highlightX}
                  y={layout.padT - 2}
                  width={highlightW}
                  height={layout.plotH + 4}
                  rx="8"
                  className="svg-flow-highlight"
                />
              ) : null}

              {incomeH > 0 ? (
                <>
                  <rect
                    x={cx - layout.barW / 2}
                    y={layout.midY - incomeH}
                    width={layout.barW}
                    height={incomeH}
                    rx={layout.barRx}
                    className="svg-flow-bar-income"
                  />
                  {isPartial ? (
                    <rect
                      x={cx - layout.barW / 2}
                      y={layout.midY - incomeH}
                      width={layout.barW}
                      height={incomeH}
                      rx={layout.barRx}
                      fill={`url(#${hatchId})`}
                    />
                  ) : null}
                </>
              ) : null}

              {expenseH > 0 ? (
                <>
                  <rect
                    x={cx - layout.barW / 2}
                    y={layout.midY}
                    width={layout.barW}
                    height={expenseH}
                    rx={layout.barRx}
                    className="svg-flow-bar-expense"
                  />
                  {isPartial ? (
                    <rect
                      x={cx - layout.barW / 2}
                      y={layout.midY}
                      width={layout.barW}
                      height={expenseH}
                      rx={layout.barRx}
                      fill={`url(#${hatchId})`}
                    />
                  ) : null}
                </>
              ) : null}

              {datesOnly && !isUnknown ? (
                <line className="svg-flow-date-mark" x1={cx} x2={cx} y1={layout.padT} y2={layout.padT + layout.plotH}
                  strokeDasharray={isPartial ? "3 2" : undefined} />
              ) : null}

              {isUnknown ? (
                <line
                  x1={cx - layout.barW * 0.4}
                  y1={layout.midY}
                  x2={cx + layout.barW * 0.4}
                  y2={layout.midY}
                  className="svg-flow-unknown"
                />
              ) : null}

              {label ? (
                <text
                  x={label.x}
                  y={height - 6}
                  textAnchor={label.anchor}
                  className={isActive ? "svg-flow-xlabel is-active" : "svg-flow-xlabel"}
                >
                  {point.displayLabel}
                </text>
              ) : null}
            </g>
          );
        })}

        {layout.segments.map((segment, index) => (
          <path
            key={index}
            d={segment.d}
            className={segment.dashed ? "svg-flow-net-line is-partial" : "svg-flow-net-line"}
          />
        ))}

        {layout.netPoints.map((node) => {
          if (!node) return null;
          const isActive = node.index === activeIndex;
          if (!showAllDots && !isActive && !node.partial) return null;
          return (
            <circle
              key={node.index}
              cx={node.x}
              cy={node.y}
              r={isActive ? 4.4 : 2.8}
              className={`svg-flow-net-dot ${node.partial ? "is-partial" : ""} ${isActive ? "is-active" : ""}`}
            />
          );
        })}

        {points.map((point, index) => (
          <rect
            key={`hit-${point.date}`}
            data-chart-point={point.date}
            x={layout.padL + layout.colW * index}
            y={0}
            width={layout.colW}
            height={height}
            fill="transparent"
            className={interactive ? "svg-flow-hit is-interactive" : "svg-flow-hit"}
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch") onHover(index);
            }}
            onClick={() => onSelectPoint?.(point.date)}
          />
        ))}
      </svg>
    </div>
  );
}
