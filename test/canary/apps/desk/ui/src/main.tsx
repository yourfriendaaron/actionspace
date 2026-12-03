/// <reference lib="dom" />
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@yourfriendaaron/design-system/styles.scss";
import { App } from "./App.js";

const root = document.getElementById("root");
if (root === null) throw new Error("the desk page has no root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
