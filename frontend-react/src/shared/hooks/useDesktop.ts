import {useSyncExternalStore} from "react";

// Match the rail breakpoint, including browser zoom and larger default fonts.
let desktop: MediaQueryList | undefined;
export function desktopMedia() {
  return desktop ??= window.matchMedia("(min-width: 64rem)");
}

const isDesktop = () => desktopMedia().matches;

function subscribe(update: () => void) {
  const media = desktopMedia();
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

export function useDesktop() {
  return useSyncExternalStore(subscribe, isDesktop);
}
