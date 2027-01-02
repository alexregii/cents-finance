import {useDesktop} from "../../../shared/hooks/useDesktop";
import {useLayoutEffect, useRef} from "react";
import {motion, useReducedMotion} from "motion/react";
import {createPortal} from "react-dom";
import {ArrowDown, ArrowUp, Eye, EyeOff, X} from "lucide-react";
import type {DashboardDensity} from "../../../shared/model/dashboard";
import {ErrorBanner} from "../../../shared/components/ui";
import {dashboardWidgetDefinition} from "../widgets/dashboardWidgetRegistry";
import {Button, IconButton} from "../../../ui/controls/Button";
import {SegmentedControl, SegmentedItem} from "../../../ui/controls/SegmentedControl";
import {wrapTabFocus} from "../../../ui/controls/wrapTabFocus";
import {motionEase} from "../../../shared/lib/motion";
import {useI18n} from "../../../shared/i18n/catalog";

export function DashboardCustomizer({
  order,
  hidden,
  error,
  onClose,
  onMove,
  canMove,
  onToggle,
  onReset,
  density,
  onDensity,
}: {
  order: string[];
  hidden: string[];
  error?: string;
  onClose: () => void;
  onMove: (id: string, direction: -1 | 1) => void;
  canMove: (id: string, direction: -1 | 1) => boolean;
  onToggle: (id: string) => void;
  onReset: () => void;
  density: DashboardDensity;
  onDensity: (density: DashboardDensity) => void;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const reduceMotion = useReducedMotion();
  const layoutTransition = reduceMotion ? {duration: 0} : {layout: {duration: 0.18, ease: motionEase}};
  const moveWidget = (id: string, direction: -1 | 1, button: HTMLButtonElement) => {
    const row = button.closest(".editor-row");
    onMove(id, direction);
    window.requestAnimationFrame(() => {
      const target = button.disabled
        ? Array.from(row?.querySelectorAll<HTMLButtonElement>("button") || []).find((candidate) => candidate !== button && candidate.getAttribute("aria-label")?.includes(dashboardWidgetDefinition(id)?.title || "") && !candidate.disabled)
        : button;
      target?.focus({preventScroll: true});
    });
  };

  useLayoutEffect(() => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const closeButton = dialog?.querySelector<HTMLButtonElement>("[data-dashboard-close]");
    closeButton?.focus({preventScroll: true});
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      wrapTabFocus(event, Array.from(dialog.querySelectorAll<HTMLElement>("button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")), true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      returnFocusRef.current?.focus({preventScroll: true});
    };
  }, [onClose]);

  return createPortal(
    <div className="dashboard-editor-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div ref={dialogRef} className="dashboard-editor" role="dialog" aria-modal="true" aria-labelledby="dashboard-editor-title">
        <div className="dashboard-editor-head">
          <h2 id="dashboard-editor-title">{t("dashboard.customizerTitle")}</h2>
          <IconButton
            data-dashboard-close
            onClick={onClose}
            aria-label={t("dashboard.customizerClose")}
            title={t("dashboard.customizerClose")}
          >
            <X aria-hidden="true" />
          </IconButton>
        </div>
        {desktop && <p className="dashboard-customizer-hint">{t("dashboard.customizerEffect")}</p>}
        <div className="dashboard-view-controls">
          <SegmentedControl aria-label={t("dashboard.densityLabel")}>
            <SegmentedItem selected={density === "normal"} onClick={() => onDensity("normal")}>{t("dashboard.densityNormal")}</SegmentedItem>
            <SegmentedItem selected={density === "compact"} onClick={() => onDensity("compact")}>{t("dashboard.densityCompact")}</SegmentedItem>
          </SegmentedControl>
        </div>
        {error && <ErrorBanner message={error} />}
        <div className="editor-list">
          {order.map((id) => {
            const definition = dashboardWidgetDefinition(id);
            if (!definition) return null;
            const {title} = definition;
            const up = canMove(id, -1);
            const down = canMove(id, 1);
            return (
              <motion.div className="editor-row" key={id} layout="position" transition={layoutTransition}>
                <strong>{title}{definition.hideable && hidden.includes(id) && <small>{t("dashboard.hidden")}</small>}</strong>
                <div className="editor-row-actions">
                  {(up || down) && <>
                    <IconButton
                      onClick={(event) => moveWidget(id, -1, event.currentTarget)}
                      disabled={!up}
                      aria-label={t("dashboard.moveUp", {title})}
                      title={t("dashboard.moveUp", {title})}
                    >
                      <ArrowUp aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      onClick={(event) => moveWidget(id, 1, event.currentTarget)}
                      disabled={!down}
                      aria-label={t("dashboard.moveDown", {title})}
                      title={t("dashboard.moveDown", {title})}
                    >
                      <ArrowDown aria-hidden="true" />
                    </IconButton>
                  </>}
                  {definition.hideable ? (
                    <IconButton
                      onClick={() => onToggle(id)}
                      aria-label={t(hidden.includes(id) ? "dashboard.showWidget" : "dashboard.hideWidget", {title})}
                      title={t(hidden.includes(id) ? "dashboard.showWidget" : "dashboard.hideWidget", {title})}
                    >
                      {hidden.includes(id) ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                    </IconButton>
                  ) : <span className="critical-label">{t("dashboard.fixed")}</span>}
                </div>
              </motion.div>
            );
          })}
        </div>
        <div className="editor-footer">
          <Button variant="secondary" onClick={onReset} aria-label={t("dashboard.resetDefaults")}>{t("dashboard.reset")}</Button>
          <Button variant="primary" onClick={onClose}>{t("dashboard.done")}</Button>
        </div>
      </div>
    </div>
    , document.body,
  );
}
