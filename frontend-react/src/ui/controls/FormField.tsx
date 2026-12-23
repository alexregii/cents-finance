import {FileUp} from "lucide-react";
import type {ComponentProps, ReactNode} from "react";
import {joinClasses} from "./joinClasses";

export function FormField({
  label,
  hint,
  error,
  errorId,
  fullWidth = false,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  errorId?: string;
  fullWidth?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={joinClasses("ui-field", fullWidth && "ui-field--full", className)}>
      <span className="ui-field__label">{label}{hint ? <span className="ui-field__hint">{hint}</span> : null}</span>
      {children}
      {error ? <span id={errorId} className="ui-field__error">{error}</span> : null}
    </label>
  );
}

export function Input({className, ...props}: ComponentProps<"input">) {
  return <input {...props} className={joinClasses("ui-input", className)} />;
}

const decimal = String.raw`(?:[0-9]+|[0-9]*\.[0-9]{1,2})`;
const decimalPatterns = {
  signed: "-?(?:[0-9]+|[0-9]*[.][0-9]{1,2}0*)",
  nonnegative: decimal,
  positive: "(?!0*([.]0*)?$)" + decimal,
  percentage: "0*(?:[0-9]{1,2}([.][0-9]{1,2})?|[.][0-9]{1,2}|100([.]0{1,2})?)",
};

// Native number inputs can discard a typed comma before React sees it (2,80 → 280).
export function DecimalInput({range, onChange, ...props}: Omit<ComponentProps<"input">, "type" | "inputMode" | "min" | "max" | "step" | "pattern"> & {
  range: keyof typeof decimalPatterns;
}) {
  return <Input {...props} type="text" inputMode="decimal" pattern={decimalPatterns[range]} onChange={(event) => {
    const field = event.currentTarget;
    if (field.value.includes(",")) {
      const cursor = field.selectionStart;
      field.value = field.value.replace(/,/g, ".");
      field.setSelectionRange(cursor, cursor);
    }
    onChange?.(event);
  }} />;
}

export function Select({className, ...props}: ComponentProps<"select">) {
  return <select {...props} className={joinClasses("ui-select", className)} />;
}

export function FilePicker({label, prompt, fileName, ...props}: Omit<ComponentProps<"input">, "type" | "value"> & {
  label: string;
  prompt: string;
  fileName?: string;
}) {
  return <span className="ui-file-picker">
    <FileUp aria-hidden="true" />
    <span aria-hidden="true">{fileName || prompt}</span>
    <input {...props} type="file" aria-label={label} />
  </span>;
}

export function Textarea({className, ...props}: ComponentProps<"textarea">) {
  return <textarea {...props} className={joinClasses("ui-textarea", className)} />;
}
