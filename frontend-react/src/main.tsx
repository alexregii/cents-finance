import React from "react";
import {createRoot} from "react-dom/client";
import {App} from "./App";
import {ensureCurrentHistoryEntryId} from "./shared/lib/navigation";
import {loadCatalog} from "./shared/i18n/catalog";
import {getLocale, setLocale} from "./shared/i18n/locale";
import "./styles.css";

async function start() {
  ensureCurrentHistoryEntryId();
  try {
    await loadCatalog(getLocale());
  } catch {
    // A missing chunk must never block sign-in or overwrite the user's choice.
    setLocale("en", {persist: false});
  }
  createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void start();
