import {useLayoutEffect, useRef, type ReactNode} from "react";
import {hasOpenDialog} from "../../shared/lib/dialogFocus";
import {isComposing} from "../../ui/foundations/isComposing";

export function CalendarDetail({date, anchored, children, onDismiss}: {
  date: string;
  anchored: boolean;
  children: ReactNode;
  onDismiss: (restoreFocus: boolean) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const card = panel.current;
    const layout = card?.closest<HTMLElement>(".planning-calendar-layout");
    const day = layout?.querySelector<HTMLButtonElement>(".planning-calendar-day.selected");
    if (!anchored || !card || !layout || !day) return;
    const place = () => {
      const bounds = getComputedStyle(document.documentElement);
      const top = parseFloat(bounds.scrollPaddingTop) || 0;
      if (getComputedStyle(card).position !== "absolute") {
        // Keep the close button in view when the first weeks have scrolled behind the header.
        const inset = top - layout.getBoundingClientRect().top;
        card.style.setProperty("--day-inset", inset > 0 ? `calc(${inset}px + var(--space-lg))` : "0px");
        return;
      }
      const anchor = day.getBoundingClientRect();
      const above = anchor.top - top;
      const below = innerHeight - anchor.bottom - (parseFloat(bounds.scrollPaddingBottom) || 0);
      const grid = day.parentElement!;
      const center = day.offsetLeft + day.offsetWidth / 2;
      const left = Math.max(grid.offsetLeft, Math.min(center - card.offsetWidth / 2, grid.offsetLeft + grid.clientWidth - card.offsetWidth));
      const edge = above >= below ? day.offsetTop - 4 : day.offsetTop + day.offsetHeight + 4;
      card.style.setProperty("--day-edge", edge + "px");
      card.style.setProperty("--card-left", left + "px");
      card.style.setProperty("--pointer-x", (center - left) + "px");
      card.style.setProperty("--card-room", Math.max(96, Math.max(above, below) - 16) + "px");
      card.classList.toggle("opens-above", above >= below);
    };
    place();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(day);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [date, anchored]);

  useLayoutEffect(() => {
    const card = panel.current;
    const month = card?.closest(".planning-calendar-layout")?.querySelector(".planning-calendar-month");
    const dismiss = (event: MouseEvent) => {
      const target = event.target;
      if (!event.detail || card?.closest("[inert]") || !(target instanceof Element) || card?.contains(target) || month?.contains(target)) return;
      // Capture runs before the opener can mount a dialog, including global search.
      if (!target.closest('[aria-haspopup="dialog"]') && !hasOpenDialog()) onDismiss(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event) || hasOpenDialog()) return;
      if (card?.isConnected && !card.closest("[inert]")) {
        onDismiss(!month?.contains(document.activeElement));
      }
    };
    // Closing on pointerdown would move the agenda out from under the pointer before the click.
    document.addEventListener("click", dismiss, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", dismiss, true);
      document.removeEventListener("keydown", escape);
    };
  }, [onDismiss]);

  return <article ref={panel} id={"planning-calendar-detail-" + date}
    aria-labelledby={"planning-calendar-detail-title-" + date}
    className="planning-calendar-detail" data-anchored={anchored}>
    <div className="planning-calendar-detail-content">{children}</div>
  </article>;
}
