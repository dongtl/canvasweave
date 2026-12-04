import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { installGlobalDiagnostics } from "./diagnostics";
import { initializeLocale } from './i18n';
import "./styles.css";
import "./workspace.css";
import "./WorkbenchLayout.css";
initializeLocale();
installGlobalDiagnostics();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary><App /></ErrorBoundary>
  </React.StrictMode>,
);
