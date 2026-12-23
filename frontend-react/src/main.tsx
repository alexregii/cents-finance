import React from "react";
import {createRoot} from "react-dom/client";
import {App} from "./App";
import {ensureCurrentHistoryEntryId} from "./shared/lib/navigation";
import "./styles.css";

ensureCurrentHistoryEntryId();
createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
