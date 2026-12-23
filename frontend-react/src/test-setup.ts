import "@testing-library/jest-dom/vitest";
import {afterEach} from "vitest";
import {cleanup, configure} from "@testing-library/react";
import {setLocale} from "./shared/i18n/locale";

// Existing product tests assert Spanish UI by default; browser runtime detects navigator language.
setLocale("es", {persist: false});

afterEach(() => {
  cleanup();
  setLocale("es", {persist: false});
});
configure({asyncUtilTimeout: 5_000});

if (typeof window !== "undefined" && !window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

if (typeof window !== "undefined") {
  // JSDOM logs `scrollTo` as unimplemented; Playwright covers real scrolling.
  window.scrollTo = () => undefined;
}
