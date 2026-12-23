import {ChoiceCombobox, type ChoiceOption, type ChoiceProps} from "./ChoiceCombobox";
import {uiText, useUiLocale} from "../foundations/locale";

export type CategoryComboboxOption = ChoiceOption;

export function CategoryCombobox({categories, placeholder, ...props}: ChoiceProps & {
  categories: readonly CategoryComboboxOption[];
  autoFocus?: boolean;
  placeholder?: string;
}) {
  const locale = useUiLocale();
  return <ChoiceCombobox {...props} options={categories} placeholder={placeholder ?? uiText("Busca una categoría…", "Search for a category…", locale)} />;
}
