import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { loadEntries } from "./load";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);
loadEntries().then(({ entries, warning }) => {
  root.render(
    <StrictMode>
      <App entries={entries} warning={warning} />
    </StrictMode>,
  );
});
