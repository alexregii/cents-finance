import type {ComponentProps} from "react";
import {CategoryCombobox} from "./CategoryCombobox";
import type {TransactionEditorCategory} from "./TransactionEditor";
import {uiText, useUiLocale} from "../foundations/locale";

type Props = Omit<ComponentProps<typeof CategoryCombobox>, "categories"> & {
  categories: readonly TransactionEditorCategory[];
};

export function TransactionCategoryEditor({categories, ariaLabel, ...props}: Props) {
  const locale = useUiLocale();
  const options = categories.map((category) => ({id: category.id, label: category.display_name}));
  return <CategoryCombobox {...props} ariaLabel={ariaLabel ?? uiText("Categoría", "Category", locale)} categories={options} />;
}
