import {useId, useMemo, useState, type KeyboardEvent} from "react";
import {isComposing} from "../foundations/isComposing";
import {uiText, useUiLocale} from "../foundations/locale";

export type ChoiceOption = Readonly<{id: number | string; label: string}>;
export type ChoiceProps = {
  value: string;
  onChange: (value: string) => void;
  onCancel?: (restoreFocus?: boolean) => void;
  allowUncategorized?: boolean;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
};

const focusInline = (input: HTMLInputElement | null) => input?.focus({preventScroll: true});

type ChoiceComboboxProps = ChoiceProps & {
  options: readonly ChoiceOption[];
  placeholder: string;
  autoFocus?: boolean;
  inline?: boolean;
};

type Search = {
  query: string;
  cursor?: {id: string; selectedValue: string};
};

// Keep the active option visible without moving the editor or scrolling the page.
function revealOption(option: HTMLButtonElement | null) {
  const list = option?.parentElement;
  if (!option || !list) return;
  // Rounded offsets can clip the focus ring on multiline options.
  const inset = list.clientHeight >= option.offsetHeight + 4 ? 2 : 0;
  const top = option.offsetTop - inset;
  const bottom = option.offsetTop + option.offsetHeight + inset;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

export function ChoiceCombobox(props: ChoiceComboboxProps) {
  const locale = useUiLocale();
  const uncategorized = useMemo(() => ({id: "", label: uiText("uncategorized", locale)}), [locale]);
  const {options, value, placeholder, onChange, onCancel, autoFocus, inline = false} = props;
  const {ariaLabel, ariaInvalid, ariaDescribedBy, allowUncategorized = !inline} = props;
  const inputId = useId();
  const listboxId = `${inputId}-options`;
  // Inline choices stay open until the parent ends the edit. A closed category shows its label.
  const [search, setSearch] = useState<Search | null>(inline ? {query: ""} : null);
  const query = search?.query ?? "";
  const filter = query.trim().toLocaleLowerCase();
  const matches = useMemo(() => {
    if (!filter) return allowUncategorized ? [uncategorized, ...options] : options;
    return options.filter(({label}) => label.toLocaleLowerCase().includes(filter));
  }, [filter, allowUncategorized, options, uncategorized]);
  const selected = (option: ChoiceOption) => String(option.id) === value;
  const cursor = search?.cursor;
  const cursorIndex = cursor?.selectedValue === value
    ? matches.findIndex((option) => String(option.id) === cursor.id)
    : -1;
  const defaultIndex = filter ? 0 : matches.findIndex(selected);
  const index = cursorIndex >= 0 ? cursorIndex : defaultIndex;
  const active = search && matches[index];

  function move(direction: 1 | -1) {
    const last = matches.length - 1;
    const start = direction === 1 ? 0 : last;
    const next = active ? Math.min(last, Math.max(0, index + direction)) : start;
    const option = matches[next];
    // The parent may reorder the options while the input has focus.
    setSearch(option ? {query, cursor: {id: String(option.id), selectedValue: value}} : {query});
  }

  function choose(option: ChoiceOption) {
    onChange(String(option.id));
    if (!inline) setSearch(null);
  }

  function cancel(restoreFocus: boolean) {
    if (!inline) setSearch(null);
    onCancel?.(restoreFocus);
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (isComposing(event.nativeEvent)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" && search && (active || !inline)) {
      if (active) choose(active);
    } else if (event.key === "Escape" && search) {
      cancel(true);
    } else return;
    event.preventDefault();
  }

  return <div className={inline ? "ui-review-choice-combobox" : "ui-category-combobox"}>
    <input
      id={inputId}
      ref={inline ? focusInline : undefined}
      type={inline ? undefined : "text"}
      role="combobox"
      aria-label={ariaLabel}
      aria-invalid={ariaInvalid || undefined}
      aria-describedby={ariaDescribedBy}
      aria-expanded={Boolean(search)}
      aria-controls={search ? listboxId : undefined}
      aria-autocomplete="list"
      aria-activedescendant={active ? `${listboxId}-${index}` : undefined}
      value={search ? query : options.find(selected)?.label || (allowUncategorized ? uncategorized.label : "")}
      placeholder={placeholder}
      autoComplete="off"
      autoFocus={autoFocus}
      onFocus={inline ? undefined : () => setSearch({query: ""})}
      onChange={(event) => setSearch({query: event.target.value})}
      onKeyDown={navigate}
      onBlur={({currentTarget}) => window.setTimeout(() => {
        if (currentTarget.isConnected && document.activeElement !== currentTarget) cancel(false);
      }, 0)}
    />
    {search && <div
      id={listboxId}
      role="listbox"
      aria-label={inline && ariaLabel ? uiText("choicesAvailable", locale, {label: ariaLabel}) : uiText("availableCategories", locale)}
      className={inline ? "ui-review-choice-combobox__options" : "ui-category-combobox-options"}>
      {matches.length ? matches.map((option, i) => <button
        id={`${listboxId}-${i}`}
        key={option.id}
        ref={i === index ? revealOption : undefined}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected(option)}
        className={i === index ? "active" : ""}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => choose(option)}
      >{option.label}</button>) : (
        <span className={inline ? "ui-review-choice-combobox__empty" : "ui-category-combobox-empty"}>
          {uiText("noMatches", locale)}
        </span>
      )}
    </div>}
  </div>;
}
