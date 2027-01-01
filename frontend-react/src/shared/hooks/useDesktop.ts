import {useSyncExternalStore} from "react";

// Match the rail breakpoint, including browser zoom and larger default fonts.
const query = "(min-width: 64rem)";

function subscribe(update: () => void) {
  const media = window.matchMedia(query);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

export function useDesktop() {
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}
