import { render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { MissionControlRouter } from "./MissionControlRouter";

afterEach(() => window.history.replaceState({}, "", "/"));

it("opens the product site with separate links to the desktop, mission viewer and boot evidence", async () => {
  render(<MissionControlRouter />);
  expect(await screen.findByRole("heading", { name: "An operating system for agents." })).toBeVisible();
  expect(screen.getByRole("link", { name: /Launch desktop demo/ })).toHaveAttribute("href", "?view=desktop");
  expect(screen.getByRole("link", { name: /Inspect a mission/ })).toHaveAttribute("href", "?view=mission");
  expect(screen.getByRole("link", { name: /Read the boot report/ })).toHaveAttribute("href", expect.stringContaining("os/live/README.md"));
});

it("retains explicit access to Mission Control", async () => {
  window.history.replaceState({}, "", "/?view=mission");
  render(<MissionControlRouter />);
  expect(await screen.findByRole("heading", { name: "Mission Control" })).toBeVisible();
});
