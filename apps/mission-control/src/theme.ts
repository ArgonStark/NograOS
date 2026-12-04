export type Theme = "dark" | "light";

/** The browser storage key that remembers an explicit choice. */
export const THEME_KEY = "nogra-theme";

const isTheme = (value: unknown): value is Theme => value === "dark" || value === "light";

function remember(theme: Theme) {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage can be blocked (private windows, policy). The choice then lasts for this page only.
  }
}

/**
 * Dark is the first theme. Only an explicit choice changes it: `?theme=` in the
 * address, then the choice stored from an earlier visit. The operating system's
 * colour preference is not followed.
 */
export function resolveTheme(search: string = window.location.search): Theme {
  const asked = new URLSearchParams(search).get("theme");
  if (isTheme(asked)) {
    remember(asked);
    return asked;
  }
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (isTheme(saved)) return saved;
  } catch {
    // Treated as no stored choice.
  }
  return "dark";
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#f1f5f9" : "#080c20");
}

/** A choice made with the Theme button: applied now and kept for the next visit. */
export function chooseTheme(theme: Theme) {
  remember(theme);
  applyTheme(theme);
}
