import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Brand } from "./components/Brand";
import { applyTheme, chooseTheme, currentTheme, resolveTheme, THEME_KEY } from "./theme";

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.head.insertAdjacentHTML("beforeend", '<meta name="theme-color" content="#080c20" />');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove());
});

describe("theme choice", () => {
  it("starts dark when nothing was chosen", () => {
    expect(resolveTheme("")).toBe("dark");
  });

  it("stays dark even when the operating system prefers light", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("light"), media: query, addEventListener() {}, removeEventListener() {} }));
    expect(resolveTheme("")).toBe("dark");
  });

  it("uses a theme asked for in the address and remembers it", () => {
    expect(resolveTheme("?theme=light")).toBe("light");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("light");
    expect(resolveTheme("?view=market")).toBe("light");
  });

  it("lets the address override a stored choice", () => {
    window.localStorage.setItem(THEME_KEY, "light");
    expect(resolveTheme("?theme=dark")).toBe("dark");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("dark");
  });

  it("ignores values that are not a theme", () => {
    window.localStorage.setItem(THEME_KEY, "sepia");
    expect(resolveTheme("?theme=neon")).toBe("dark");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("sepia");
  });

  it("falls back to dark when the browser blocks storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(resolveTheme("")).toBe("dark");
    expect(resolveTheme("?theme=light")).toBe("light");
  });

  it("applies the theme to the page and to theme-color", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute("content", "#f1f5f9");
    applyTheme("dark");
    expect(currentTheme()).toBe("dark");
    expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute("content", "#080c20");
  });
});

describe("Theme button", () => {
  it("switches the page and keeps the choice for the next visit", () => {
    applyTheme("dark");
    render(<Brand title="Market" />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    expect(currentTheme()).toBe("light");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("light");
    expect(resolveTheme("")).toBe("light");
    fireEvent.click(screen.getByRole("button", { name: "Switch to dark theme" }));
    expect(currentTheme()).toBe("dark");
  });

  it("shows the light option on a fresh dark page", () => {
    chooseTheme("dark");
    render(<Brand title="Market" />);
    expect(screen.getByRole("button", { name: "Switch to light theme" })).toBeVisible();
  });
});
