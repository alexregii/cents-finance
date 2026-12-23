import {ChoiceCombobox, type ChoiceProps} from "./ChoiceCombobox";

export type ReviewInlineChoiceOption = Readonly<{id: string; label: string}>;

export function ReviewInlineChoice(props: ChoiceProps & {
  ariaLabel: string;
  options: readonly ReviewInlineChoiceOption[];
  placeholder: string;
  emptyLabel?: string;
  onCancel: (restoreFocus?: boolean) => void;
}) {
  return <ChoiceCombobox {...props} inline />;
}
