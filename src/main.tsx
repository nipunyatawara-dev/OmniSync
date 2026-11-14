import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./app/globals.css";
import { installTauriRuntimeBridge } from "@/lib/bridge";
import App from "./App";

installTauriRuntimeBridge();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
