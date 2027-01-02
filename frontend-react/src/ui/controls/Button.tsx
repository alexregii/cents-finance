import type {AnchorHTMLAttributes, ButtonHTMLAttributes, ComponentProps, ReactNode} from "react";
import {ChevronRight} from "lucide-react";
import {joinClasses} from "./joinClasses";

export type ButtonVariant = "default" | "primary" | "secondary" | "danger";

export type ButtonProps = ComponentProps<"button"> & {
  variant?: ButtonVariant;
  fullWidth?: boolean;
  loading?: boolean;
  loadingLabel?: ReactNode;
};

function buttonClasses(variant: ButtonVariant, fullWidth: boolean, className?: string) {
  return joinClasses(
    "ui-button",
    variant !== "default" && `ui-button--${variant}`,
    (variant === "primary" || variant === "secondary") && "ui-pill",
    fullWidth && "ui-button--full",
    className,
  );
}

export function Button({
  variant = "default",
  fullWidth = false,
  loading = false,
  loadingLabel,
  className,
  disabled,
  type = "button",
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={buttonClasses(variant, fullWidth, className)}
      disabled={disabled || loading}
      aria-busy={loading ? true : props["aria-busy"]}
    >
      {loading && loadingLabel !== undefined ? loadingLabel : children}
    </button>
  );
}

export function ButtonLink({
  variant = "default",
  fullWidth = false,
  className,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: ButtonVariant;
  fullWidth?: boolean;
}) {
  return <a {...props} className={buttonClasses(variant, fullWidth, className)} />;
}

export type IconButtonVariant = "default" | "primary" | "subtle";

export type IconButtonProps = Omit<ComponentProps<"button">, "aria-label"> & {
  "aria-label": string;
  variant?: IconButtonVariant;
};

export function IconButton({
  variant = "default",
  className,
  type = "button",
  ...props
}: IconButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={joinClasses(
        "ui-icon-button",
        variant !== "default" && `ui-icon-button--${variant}`,
        className,
      )}
    />
  );
}

export function TextButton({className, type = "button", ...props}: ComponentProps<"button">) {
  return <button {...props} type={type} className={joinClasses("ui-text-button", className)} />;
}

export function TextLink({className, ...props}: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <a {...props} className={joinClasses("ui-text-button", className)} />;
}

type CardActionBase = {
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
};

export type CardActionProps = CardActionBase & (
  | ({href: string} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "children">)
  | ({href?: undefined} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">)
);

export function CardAction({icon, children, className, ...props}: CardActionProps) {
  const classes = joinClasses("ui-text-button ui-card-action", className);
  const content = (
    <>
      {icon}
      <span>{children}</span>
      <ChevronRight aria-hidden="true" />
    </>
  );
  if ("href" in props && props.href !== undefined) {
    return <a {...props} className={classes}>{content}</a>;
  }
  const {type = "button", ...buttonProps} = props as ButtonHTMLAttributes<HTMLButtonElement>;
  return <button {...buttonProps} type={type} className={classes}>{content}</button>;
}

export type NoticeTone = "default" | "high" | "critical";

type NoticeTileBase = {
  stamp: ReactNode;
  stampTitle?: string;
  tone?: NoticeTone;
  title: ReactNode;
  detail?: ReactNode;
  srNote?: string;
  copyId?: string;
  className?: string;
};

export type NoticeTileProps = NoticeTileBase & (
  | ({href: string} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "children" | "title">)
  | ({href?: undefined} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "title">)
);

export function NoticeTile({
  stamp,
  stampTitle,
  tone = "default",
  title,
  detail,
  srNote,
  copyId,
  className,
  ...props
}: NoticeTileProps) {
  const classes = joinClasses("ui-notice-tile", className);
  const content = (
    <>
      <span
        className={joinClasses("ui-notice-tile__stamp", tone !== "default" && `is-${tone}`)}
        title={stampTitle}
        aria-hidden={stampTitle ? undefined : true}
      >
        {stamp}
      </span>
      <span id={copyId} className="ui-notice-tile__copy">
        <strong>{title}</strong>
        {srNote && <span className="sr-only">{srNote}</span>}
        {detail && <span>{detail}</span>}
      </span>
    </>
  );
  if ("href" in props && props.href !== undefined) {
    return <a {...props} className={classes}>{content}</a>;
  }
  const {type = "button", ...buttonProps} = props as ButtonHTMLAttributes<HTMLButtonElement>;
  return <button {...buttonProps} type={type} className={classes}>{content}</button>;
}
