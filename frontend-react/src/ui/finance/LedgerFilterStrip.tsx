import {useEffect, useId, useRef, useState} from "react";
import {CalendarDays, X} from "lucide-react";
import {ActionSheet} from "../layout/ActionSheet";
import {Button, TextButton} from "../controls/Button";
import {formatMonthTitle} from "../formatMonthTitle";
import {getUiIntlLocale, uiText, useUiLocale, type UiLocale} from "../foundations/locale";

export type LedgerFilterKey = "query" | "month" | "dateFrom" | "dateTo" | "kind" | "account" | "category" | "source" | "analytics";
export type LedgerFilterValues = Readonly<Record<LedgerFilterKey, string>>;
export type LedgerFilterOption = Readonly<{value: string; label: string}>;
export type LedgerActiveFilter<Key extends string = LedgerFilterKey> = Readonly<{key: Key; label: string; value: string}>;
export type LedgerFilterField<Key extends string> = LedgerActiveFilter<Key> & Readonly<{
  options?: readonly (LedgerFilterOption & {disabled?: boolean})[];
}>;

function formatDate(value: string, locale: UiLocale, includeYear = true) {
  const date = new Date(`${value}T12:00:00`);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat(getUiIntlLocale(locale), {day: "numeric", month: "short", ...(includeYear ? {year: "numeric"} : {})}).format(date).replace(".", "");
}

function activeRange({dateFrom, dateTo}: LedgerFilterValues, locale: UiLocale) {
  if (!dateFrom && !dateTo) return null;
  if (!dateFrom || !dateTo) {
    const date = formatDate(dateFrom || dateTo, locale);
    return dateFrom
      ? {label: uiText(`Desde ${date}`, `From ${date}`, locale), accessibleLabel: uiText(`Quitar filtro desde ${date}`, `Remove from ${date} filter`, locale)}
      : {label: uiText(`Hasta ${date}`, `To ${date}`, locale), accessibleLabel: uiText(`Quitar filtro hasta ${date}`, `Remove to ${date} filter`, locale)};
  }
  const sameYear = dateFrom.slice(0, 4) === dateTo.slice(0, 4);
  const from = formatDate(dateFrom, locale);
  const to = formatDate(dateTo, locale);
  return {
    label: `${sameYear ? formatDate(dateFrom, locale, false) : from} – ${to}`,
    accessibleLabel: uiText(`Quitar filtro de periodo del ${from} al ${to}`, `Remove period filter from ${from} to ${to}`, locale),
  };
}

type LedgerFilterStripProps<Key extends string> = {
  values: LedgerFilterValues;
  options: Readonly<{
    kinds: readonly LedgerFilterOption[];
    accounts: readonly LedgerFilterOption[];
    categories: readonly LedgerFilterOption[];
    sources: readonly LedgerFilterOption[];
  }>;
  activeFilters: readonly LedgerActiveFilter<LedgerFilterKey | Key>[];
  fields?: readonly LedgerFilterField<Key>[];
  detail?: string;
  locked?: boolean;
  activeOnly?: boolean;
  onClearRange?: () => void;
  onChange: (key: LedgerFilterKey | Key, value: string) => void;
  onRemoveFilter: (key: LedgerFilterKey | Key) => void;
  onClear: () => void;
};

export function LedgerFilterStrip<Key extends string = LedgerFilterKey>(props: LedgerFilterStripProps<Key>) {
  const locale = useUiLocale();
  const analyticsOptions = [
    {value: "all", label: uiText("Todas", "All", locale)},
    {value: "included", label: uiText("Solo analíticas", "Analytical only", locale)},
    {value: "excluded", label: uiText("Solo excluidas", "Excluded only", locale)},
  ];
  const {values, options, activeFilters, fields = [], detail, locked = false} = props;
  const {onChange, onRemoveFilter, onClear} = props;
  const [panel, setPanel] = useState<"period" | "filters" | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const lockedDescriptionId = useId();
  const [choosingRange, setChoosingRange] = useState(false);
  const range = activeRange(values, locale);
  const customPeriod = choosingRange || Boolean(range);
  const currentPeriodLabel = customPeriod ? uiText("Rango personalizado", "Custom range", locale)
    : values.month ? formatMonthTitle(new Date(`${values.month}-01T12:00:00`), locale) : uiText("Cualquier periodo", "Any period", locale);
  const visibleActiveFilters = activeFilters.filter(({key}) => key !== "dateFrom" && key !== "dateTo" && !(range && key === "month"));
  const refinementCount = visibleActiveFilters.filter(({key}) => key !== "query" && key !== "month").length;

  // Only an empty custom period needs local state. Populated periods come from the parent.
  useEffect(() => {
    if (values.month || values.dateFrom || values.dateTo) setChoosingRange(false);
  }, [values.month, values.dateFrom, values.dateTo]);

  useEffect(() => {
    if (locked || props.activeOnly) setPanel(null);
  }, [locked, props.activeOnly]);

  function change(key: LedgerFilterKey | Key, value: string) {
    if (!locked) onChange(key, value);
  }

  function control(key: LedgerFilterKey | Key, value: string) {
    return {
      value,
      disabled: locked,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => change(key, event.currentTarget.value),
    };
  }

  function clearRange() {
    setChoosingRange(false);
    if (props.onClearRange) return props.onClearRange();
    change("dateFrom", "");
    change("dateTo", "");
  }

  const refinements: (LedgerFilterField<LedgerFilterKey | Key> & {empty?: string})[] = [
    {key: "kind", label: uiText("Tipo", "Type", locale), value: values.kind, options: options.kinds, empty: uiText("Todos", "All", locale)},
    {key: "account", label: uiText("Cuenta", "Account", locale), value: values.account, options: options.accounts, empty: uiText("Todas", "All", locale)},
    {key: "category", label: uiText("Categoría", "Category", locale), value: values.category, options: options.categories, empty: uiText("Todas", "All", locale)},
    {key: "source", label: uiText("Origen", "Source", locale), value: values.source, options: options.sources, empty: uiText("Todos", "All", locale)},
    {key: "analytics", label: uiText("Base estadística", "Analytics basis", locale), value: values.analytics, options: analyticsOptions},
    ...fields,
  ];

  if (props.activeOnly && !visibleActiveFilters.length && !range && !detail) return null;
  return <section
    className={`ui-ledger-filter-strip${locked ? " is-locked" : ""}`}
    aria-label={uiText("Filtros del ledger", "Ledger filters", locale)}
    aria-describedby={locked ? lockedDescriptionId : undefined}
  >
    {!props.activeOnly && <div className="ui-ledger-filter-strip__bar">
      <label className="ui-ledger-filter-strip__search">
        <span className="sr-only">{uiText("Búsqueda", "Search", locale)}</span>
        <span className="ui-ledger-filter-strip__input">
          <input
            ref={searchRef}
            type="search"
            aria-label={uiText("Búsqueda", "Search", locale)}
            placeholder={uiText("Buscar movimiento…", "Search transaction…", locale)}
            {...control("query", values.query)}
          />
          {values.query && <button
            type="button"
            aria-label={uiText("Limpiar búsqueda", "Clear search", locale)}
            disabled={locked}
            onClick={(event) => {
              if (event.detail === 0) searchRef.current?.focus({preventScroll: true});
              change("query", "");
            }}
          >
            <X aria-hidden="true" />
          </button>}
        </span>
      </label>
      <TextButton disabled={locked} aria-haspopup="dialog" aria-label={uiText(`Periodo: ${currentPeriodLabel}`, `Period: ${currentPeriodLabel}`, locale)} onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        setPanel("period");
      }}>
        <CalendarDays aria-hidden="true" />{currentPeriodLabel}
      </TextButton>
      <Button variant="secondary" disabled={locked} aria-haspopup="dialog"
        aria-label={uiText(`Filtros${refinementCount ? `, ${refinementCount} aplicados` : ""}`, `Filters${refinementCount ? `, ${refinementCount} applied` : ""}`, locale)}
        onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          setPanel("filters");
        }}>{uiText("Filtros", "Filters", locale)}{refinementCount ? ` ${refinementCount}` : ""}</Button>
      {panel === "period" && !locked && <ActionSheet title={uiText("Periodo", "Period", locale)} onClose={() => setPanel(null)}>
        <div className="ui-ledger-filter-strip__period-menu">
          <label>{uiText("Mes", "Month", locale)}<input type="month" value={values.month} disabled={locked} onChange={(event) => {
            if (locked) return;
            change("month", event.target.value);
            clearRange();
          }} /></label>
          <button type="button" disabled={locked} className={customPeriod ? "is-active" : ""} onClick={() => {
            setChoosingRange(!range);
            change("month", "");
          }}>{uiText("Rango personalizado", "Custom range", locale)}</button>
          {customPeriod ? <div className="ui-ledger-filter-strip__range">
            <label>{uiText("Desde", "From", locale)}<input type="date" {...control("dateFrom", values.dateFrom)} /></label>
            <label>{uiText("Hasta", "To", locale)}<input type="date" {...control("dateTo", values.dateTo)} /></label>
          </div> : null}
        </div>
      </ActionSheet>}
      {panel === "filters" && !locked && <ActionSheet title={uiText("Filtros", "Filters", locale)} onClose={() => setPanel(null)}>
        <div className="ui-ledger-filter-strip__grid">
          {refinements.map(({key, value, label, options, empty}) => (
            <label key={key}>
              {label}
              {options ? <select {...control(key, value)}>
                {empty && <option value="">{empty}</option>}
                {options.map((option) => (
                  <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
                ))}
              </select> : <input type="text" {...control(key, value)} />}
            </label>
          ))}
        </div>
      </ActionSheet>}
    </div>}
    {locked ? <p className="sr-only" id={lockedDescriptionId}>{uiText("Los filtros se bloquean durante la selección.", "Filters are locked during selection.", locale)}</p> : null}
    {visibleActiveFilters.length || range ? <div className="ui-ledger-filter-strip__active" aria-live="polite">
      <span className="sr-only">{uiText("Filtros aplicados", "Applied filters", locale)}</span>
      {visibleActiveFilters.map(({key, label, value}) => (
        <button
          key={key}
          type="button"
          disabled={locked}
          className="ui-ledger-filter-strip__chip"
          aria-label={uiText(`Quitar filtro ${label}: ${value}`, `Remove filter ${label}: ${value}`, locale)}
          title={`${label}: ${value}`}
          onClick={() => onRemoveFilter(key)}
        >
          {label}: <strong>{value}</strong><X aria-hidden="true" />
        </button>
      ))}
      {range && <button
        type="button"
        disabled={locked}
        className="ui-ledger-filter-strip__chip ui-ledger-filter-strip__chip--period"
        aria-label={range.accessibleLabel}
        onClick={clearRange}
      >
        {range.label}<X aria-hidden="true" />
      </button>}
      <button type="button" disabled={locked} className="ui-ledger-filter-strip__clear" onClick={() => {
        setChoosingRange(false);
        onClear();
      }}>{uiText("Limpiar", "Clear", locale)}</button>
    </div> : null}
    {detail ? <p className="ui-ledger-filter-strip__detail">{detail}</p> : null}
  </section>;
}
