import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import DesktopDemo from "./DesktopDemo";

afterEach(()=>{cleanup();vi.unstubAllGlobals()});

it("opens the live guest by default and keeps the guided tour an explicit choice", async ()=>{
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify({state:"ready"}),{status:200}));
  vi.stubGlobal("fetch",fetch);
  render(<DesktopDemo/>);
  expect(await screen.findByText("Guest available")).toBeVisible();
  expect(screen.getByRole("button",{name:"Open Mission Control"})).toBeDisabled();
  expect(fetch.mock.calls.map(args=>args[0])).toEqual(["/api/desktop-demo/status"]);
  fireEvent.click(screen.getByRole("button",{name:"Open guided economic tour"}));
  expect(screen.getByRole("heading",{name:/Goal to receipt/})).toBeVisible();
});

it("disables controls and shows the connection state when the guest is offline", async ()=>{
  vi.stubGlobal("fetch",vi.fn().mockRejectedValue(new TypeError("disconnected")));
  render(<DesktopDemo/>);
  expect(await screen.findByText("Live display unavailable")).toBeVisible();
  expect(screen.queryByAltText(/framebuffer/)).toBeNull();
  expect(screen.getByRole("button",{name:"Start live session"})).toBeDisabled();
});
