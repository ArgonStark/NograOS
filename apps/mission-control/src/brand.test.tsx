import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import { MissionControlRouter } from "./MissionControlRouter";
import Wallet from "./Wallet";
import { walletConfig } from "./walletBalance";

// Vitest runs from the app folder, and its CSS handling empties a ?raw import, so read the files directly.
// A Windows checkout may have CRLF line endings; the checks below do not depend on them.
const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const css = read("src/styles.css");
const palette = read("src/brand.css");
const html = read("index.html");
const SHEETS = ["src/styles.css", "src/market.css", "src/components/LocalToolEvents.css"];

function tokens(block: string, inherited: Record<string, string> = {}): Record<string, string> {
  const values = { ...inherited };
  for (const match of block.matchAll(/--([a-z-]+):\s*(?:(#[0-9a-f]{6})|var\(--([a-z-]+)\));/g)) {
    values[match[1]] = match[2] ?? values[match[3]];
  }
  return values;
}
const light = tokens(palette.slice(palette.indexOf(":root {"), palette.indexOf("@media (prefers-color-scheme: dark)")));
const darkMatch = palette.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/);
const dark = tokens(darkMatch?.[1] ?? "", light);

const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// Text and the control borders each must reach their WCAG level in both schemes.
const PAIRS: [string, string, number][] = [
  ["ink", "paper", 4.5], ["ink", "card", 4.5], ["muted", "paper", 4.5], ["muted", "card", 4.5],
  ["accent", "paper", 4.5], ["accent", "card", 4.5], ["on-accent", "accent", 4.5], ["on-accent", "accent-hover", 4.5],
  ["ai", "card", 4.5], ["wait", "wait-bg", 4.5], ["bad", "bad-bg", 4.5], ["good", "good-bg", 4.5],
  ["ink", "neutral-bg", 4.5], ["bad", "card", 4.5], ["good", "card", 4.5], ["wait", "card", 4.5],
  ["field", "card", 3], ["ai-fill", "card", 3], ["accent", "card", 3],
];

describe("brand palette", () => {
  for (const [scheme, t] of [["light", light], ["dark", dark]] as const) {
    it.each(PAIRS)(`${scheme}: %s on %s reaches %f:1`.replace("%f", "%s"), (fg, bg, need) => {
      expect(t[fg], `--${fg} missing`).toBeDefined();
      expect(t[bg], `--${bg} missing`).toBeDefined();
      expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(need);
    });
  }

  it("reads a dark scheme that differs from the light one", () => {
    expect(darkMatch, "dark block not found").not.toBeNull();
    expect(dark.paper).not.toBe(light.paper);
    expect(dark.ink).not.toBe(light.ink);
  });

  it("uses the reference colours for the dark theme", () => {
    expect(css).toContain('@import "./brand.css"');
    expect(light["nogra-midnight"]).toBe("#080c20");
    expect(light["nogra-blue"]).toBe("#3b82f6");
    expect(light["nogra-indigo"]).toBe("#6366f1");
    expect(dark.paper).toBe("#080c20");
    expect(dark.card).toBe("#151b35");
    expect(dark.line).toBe("#303b60");
    expect(dark.ink).toBe("#f1f5f9");
    expect(dark.muted).toBe("#94a3b8");
    expect(dark.accent).toBe("#3b82f6");
    expect(dark["ai-fill"]).toBe("#6366f1");
    expect(dark.good).toBe("#22c55e");
    expect(dark.wait).toBe("#f59e0b");
  });

  it("leaves no hard-coded colour in a rule", () => {
    const rules = css.slice(css.indexOf("* { box-sizing"));
    expect(rules.match(/#[0-9a-fA-F]{3,6}\b/g)).toBeNull();
    for (const sheet of SHEETS.slice(1)) expect(read(sheet).match(/#[0-9a-fA-F]{3,6}\b/g), sheet).toBeNull();
  });

  it("defines every colour variable any stylesheet uses", () => {
    const defined = new Set(Object.keys(light));
    for (const sheet of SHEETS) {
      for (const m of read(sheet).matchAll(/var\(--([a-z-]+)/g)) {
        expect(defined.has(m[1]) || ["font", "mono"].includes(m[1]), `${sheet} uses undefined --${m[1]}`).toBe(true);
      }
    }
  });
});

describe("brand in the page", () => {
  it("shows the mark beside the title on Mission Control, as decoration", () => {
    const { container } = render(<App />);
    expect(screen.getByRole("heading", { level: 1, name: "Mission Control" })).toBeInTheDocument();
    const mark = container.querySelector("img.brand-mark");
    expect(screen.getByRole("link", { name: "NograOS home" })).toContainElement(mark as HTMLElement);
    expect(mark).not.toBeNull();
    expect(mark).toHaveAttribute("alt", "");
    expect(mark?.getAttribute("src")).toMatch(/brand\/nogra-mark\.svg$/);
  });

  it("shows one shared brand mark on Marketplace", () => {
    window.history.replaceState({}, "", "/?view=market");
    try {
      render(<MissionControlRouter />);
      expect(screen.getByRole("heading", { level: 1, name: "Marketplace" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "NograOS home" })).toContainElement(
        screen.getByRole("banner").querySelector("img"),
      );
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  it("shows the same mark on Wallet", () => {
    const { container } = render(<Wallet config={walletConfig()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Wallet" })).toBeInTheDocument();
    expect(container.querySelector("img.brand-mark")).not.toBeNull();
  });

  it("links the favicon with a path that works from disk", () => {
    expect(html).toMatch(/rel="icon" type="image\/svg\+xml" href="\.\/favicon\.svg"/);
    expect(html).toMatch(/rel="icon" type="image\/png" sizes="32x32" href="\.\/favicon-32\.png"/);
  });

  it("keeps the links to Market and the other views", () => {
    render(<App />);
    expect(screen.getByRole("link", { name: "Market" })).toHaveAttribute("href", "?view=market");
  });
});
