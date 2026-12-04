import { useState } from "react";
import { chooseTheme, currentTheme, type Theme } from "../theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const next: Theme = theme === "dark" ? "light" : "dark";
  return (
    <button type="button" className="theme-toggle" onClick={() => { chooseTheme(next); setTheme(next); }}>
      Switch to {next} theme
    </button>
  );
}
