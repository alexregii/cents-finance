import {useLayoutEffect, useRef, type ReactNode} from "react";

// The panel shares the week's coordinates. Scrolling moves the anchor and panel together.
export function CalendarDetail({date, floating, children, onDismiss}: {
  date: string;
  floating: boolean;
  children: ReactNode;
  onDismiss: (restoreFocus: boolean) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const card = panel.current;
    const day = card?.parentElement?.querySelector<HTMLButtonElement>(".planning-calendar-day.selected");
    if (!card || !day || !floating) return;
    const place = () => {
      const anchor = day.getBoundingClientRect();
      const bounds = getComputedStyle(document.documentElement);
      const above = anchor.top - (parseFloat(bounds.scrollPaddingTop) || 0);
      const below = innerHeight - anchor.bottom - (parseFloat(bounds.scrollPaddingBottom) || 0);
      const width = card.parentElement!.clientWidth;
      const center = day.offsetLeft + day.offsetWidth / 2;
      const left = Math.max(0, Math.min(center - card.offsetWidth / 2, width - card.offsetWidth));
      card.style.left = left + "px";
      card.style.setProperty("--pointer-x", (center - left) + "px");
      card.style.setProperty("--card-room", Math.max(96, Math.max(above, below) - 16) + "px");
      card.classList.toggle("opens-above", above >= below);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [floating, date]);

  useLayoutEffect(() => {
    const card = panel.current;
    const anchor = card?.parentElement?.querySelector(".planning-calendar-day.selected");
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !card?.contains(event.target) && !anchor?.contains(event.target)) onDismiss(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && card?.isConnected && !card.closest("[inert]")) onDismiss(true);
    };
    if (floating) document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [floating, onDismiss]);

  return <article ref={panel} id={"planning-calendar-detail-" + date}
    aria-labelledby={"planning-calendar-detail-title-" + date}
    className={"planning-calendar-detail" + (floating ? " is-floating" : "")}>
    <div className="planning-calendar-detail-content">{children}</div>
  </article>;
}
