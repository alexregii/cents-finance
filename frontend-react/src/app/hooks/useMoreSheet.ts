import {useCallback, useLayoutEffect, useRef, useState} from "react";
import {desktopMedia} from "../../shared/hooks/useDesktop";
import {wrapTabFocus} from "../../ui/controls/wrapTabFocus";

export type MoreSheetState = ReturnType<typeof useMoreSheet>;

export function useMoreSheet() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const toggle = () => setOpen((value) => !value);

  useLayoutEffect(() => {
    if (!open) {
      // The exit animation retains the panel for a few frames. Only return focus
      // if the selected action has not already opened a form or focused a field.
      if (sheetRef.current && (document.activeElement === document.body || sheetRef.current.contains(document.activeElement))) {
        triggerRef.current?.focus({preventScroll: true});
      }
      return;
    }
    const desktop = desktopMedia();
    desktop.addEventListener("change", close);
    const scrollY = window.scrollY;
    const html = document.documentElement;
    const body = document.body;
    const htmlOverflow = html.style.overflow;
    const {overflow, position, top, width} = body.style;
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.width = "100%";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(sheetRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])") || []);
      wrapTabFocus(event, focusable, true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      desktop.removeEventListener("change", close);
      window.removeEventListener("keydown", onKeyDown);
      html.style.overflow = htmlOverflow;
      Object.assign(body.style, {overflow, position, top, width});
      window.scrollTo(0, scrollY);
    };
  }, [open, close]);

  return {open, close, toggle, triggerRef, sheetRef};
}
