import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MissionControlRouter } from "./MissionControlRouter";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MissionControlRouter />
  </StrictMode>,
);
