import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "ol/ol.css";
import App from "./App";
import { AuthGate } from "@/auth/AuthGate";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AuthGate><App /></AuthGate>
  </React.StrictMode>,
);
