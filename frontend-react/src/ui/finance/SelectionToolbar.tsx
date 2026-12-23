import {useId, useLayoutEffect, useState, type ReactNode, type RefObject} from "react";
import {joinClasses} from "../controls/joinClasses";
import {useInputModality} from "../foundations/useInputModality";
import {uiText, useUiLocale} from "../foundations/locale";
import {AnimatedNumber} from "./AnimatedNumber";

export type SelectionToolbarAction = Readonly<{
  id: string;
  label: string;
  available: boolean;
  reason?: string;
  onAction: () => void;
}>;

type SelectionToolbarProps = {
  selectionMode: boolean;
  selectionAvailable?: boolean;
  onToggleSelection: () => void;
  selectedCount: number;
  actions: readonly SelectionToolbarAction[];
  feedback?: {kind: "status" | "error"; message: string} | null;
  selectionToggleRef?: RefObject<HTMLButtonElement | null>;
  idleAction?: ReactNode;
  children?: ReactNode;
};

export function SelectionToolbar(props: SelectionToolbarProps) {
  const locale = useUiLocale();
  const {selectionMode, selectionAvailable = true, onToggleSelection, selectionToggleRef} = props;
  const {selectedCount, actions, feedback, idleAction, children} = props;
  const modalityRef = useInputModality();
  const [revealedReasonId, setRevealedReasonId] = useState<string | null>(null);
  const contextualReasonId = useId();
  const toggleDisabled = !selectionMode && !selectionAvailable;
  const summaryHidden = !selectionMode && !feedback;
  const hasError = feedback?.kind === "error";
  const noActionsAvailable = selectedCount > 0 && actions.every((action) => !action.available);
  const showActions = selectionMode && selectedCount > 0 && !noActionsAvailable;
  const explanation = showActions && actions.find(
    (action) => action.id === revealedReasonId && !action.available && action.reason,
  );

  useLayoutEffect(() => {
    if (!selectionMode && feedback) selectionToggleRef?.current?.focus({preventScroll: true});
  }, [feedback, selectionMode, selectionToggleRef]);

  function activate(action: SelectionToolbarAction) {
    // Unavailable actions stay focusable so users can ask why.
    setRevealedReasonId(!action.available && action.reason ? action.id : null);
    if (action.available) action.onAction();
  }

  return <section
    ref={modalityRef}
    className="ui-selection-toolbar"
    aria-label={selectionMode ? uiText("Acciones de selección", "Selection actions", locale) : uiText("Selección de movimientos", "Transaction selection", locale)}
  >
    <div className="ui-selection-toolbar__primary-row">
      <p
        className={joinClasses("ui-selection-toolbar__summary", summaryHidden && "is-hidden")}
        role={hasError ? "alert" : feedback?.kind}
        aria-live={hasError ? "assertive" : "polite"}
        aria-atomic="true"
        aria-hidden={summaryHidden || undefined}
        title={feedback?.message}
      >
        {feedback?.message || <>
          <AnimatedNumber value={selectedCount} /> {locale === "en" ? "selected" : (selectedCount === 1 ? "seleccionado" : "seleccionados")}
          {noActionsAvailable && uiText(" · No hay acciones disponibles.", " · No actions available.", locale)}
        </>}
      </p>
      <div className="ui-selection-toolbar__toggle-row">
        {idleAction && <div hidden={selectionMode}>{idleAction}</div>}
        <button
          ref={selectionToggleRef}
          className="ui-selection-toolbar__toggle"
          type="button"
          aria-label={selectionMode ? uiText("Cancelar selección", "Cancel selection", locale) : uiText("Seleccionar", "Select", locale)}
          disabled={toggleDisabled}
          aria-disabled={toggleDisabled || undefined}
          onClick={(event) => {
            event.currentTarget.focus({preventScroll: true});
            setRevealedReasonId(null);
            onToggleSelection();
          }}
        >
          {selectionMode ? uiText("Cancelar", "Cancel", locale) : uiText("Seleccionar", "Select", locale)}
        </button>
      </div>
    </div>
    {showActions && <div className="ui-selection-toolbar__actions">
      {actions.map((action) => (
        <span className="ui-selection-toolbar__action" key={action.id}>
          <button
            type="button"
            aria-disabled={!action.available || undefined}
            aria-describedby={explanation === action ? contextualReasonId : undefined}
            onClick={() => activate(action)}
          >
            {action.label}
          </button>
        </span>
      ))}
    </div>}
    {selectionMode && children}
    {explanation && <p className="ui-selection-toolbar__reason" id={contextualReasonId} role="status">
      {explanation.reason}
    </p>}
  </section>;
}
