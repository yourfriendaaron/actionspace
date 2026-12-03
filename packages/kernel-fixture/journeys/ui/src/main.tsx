/// <reference lib="dom" />
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("the fixture page has no root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
