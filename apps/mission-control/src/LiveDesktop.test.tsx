import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import DesktopDemo from "./DesktopDemo";

afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();vi.useRealTimers()});

it("opens the live guest by default and keeps the guided tour an explicit choice", async ()=>{
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify({state:"ready"}),{status:200}));
  vi.stubGlobal("fetch",fetch);
  render(<DesktopDemo/>);
  expect(await screen.findByText("Guest available")).toBeVisible();
  expect(screen.queryByRole("button",{name:"Open Mission Control"})).toBeNull();
  expect(screen.getByRole("region",{name:"Recorded RC9 GNOME walkthrough"})).toBeVisible();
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

it.each(["offline", "starting", "busy"])("shows recorded evidence immediately while the guest is %s", async state => {
  const mock = vi.fn(async () => Response.json({state}));
  vi.stubGlobal("fetch",mock);
  render(<DesktopDemo/>);
  const image = screen.getByRole("img", {name:"Recorded GNOME desktop · Economic result"});
  expect(image).toBeVisible();
  expect(screen.getByText(/tool quoted 6,600 tinybar/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"Agent graph"}));
  expect(screen.getByAltText("Recorded GNOME desktop · Agent graph")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"Play walkthrough"}));
  expect(screen.getByRole("button", {name:"Pause walkthrough"})).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"Pause walkthrough"}));
  await act(async () => {});
  expect(mock.mock.calls).toHaveLength(1);
});

it("recovers automatically through waiting, live, stale sequence and a fresh frame", async () => {
  vi.useFakeTimers();
  let state = "offline", session = "waiting", sequence = 1, frameReads = 0;
  Object.defineProperty(URL,"createObjectURL",{configurable:true,value:vi.fn(()=>"blob:frame")});
  Object.defineProperty(URL,"revokeObjectURL",{configurable:true,value:vi.fn()});
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if(url.endsWith("/status")) return Response.json({state});
    if(url.endsWith("/session") && init?.method==="POST") return Response.json({token:"a".repeat(43)});
    if(url.endsWith("/session")) return Response.json({state:session,position:1,remaining_seconds:80,frame:sequence});
    if(url.endsWith("/frame")) {
      frameReads++;
      return new Response(new Uint8Array([255,216,255,217]),{headers:{"Content-Type":"image/jpeg","X-Frame-Sequence":String(sequence)}});
    }
    if(url.endsWith("/close")) return Response.json({});
    throw Error("Unexpected request");
  });
  vi.stubGlobal("fetch",fetcher);
  async function advance(ms: number){await act(async()=>{await vi.advanceTimersByTimeAsync(ms)});}
  render(<DesktopDemo/>);
  await advance(0);
  expect(screen.getByText("Live display unavailable")).toBeVisible();
  state="ready"; await advance(5000);
  expect(screen.getByText("Guest available")).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"Start live session"}));
  await advance(0);
  expect(screen.getByText(/Queue position 1/)).toBeVisible();
  expect(screen.getByRole("region",{name:"Recorded RC9 GNOME walkthrough"})).toBeVisible();
  session="live"; await advance(850);
  expect(screen.getByAltText(/Current framebuffer/)).toBeVisible();
  expect(screen.queryByRole("region",{name:"Recorded RC9 GNOME walkthrough"})).toBeNull();
  expect(screen.getByRole("button",{name:"Show agent graph"})).toBeEnabled();
  await advance(5950);
  expect(screen.getByText("Live display unavailable")).toBeVisible();
  expect(screen.getByAltText(/Recorded GNOME desktop · Economic result/)).toBeVisible();
  expect(frameReads).toBe(1);
  sequence=2; await advance(850);
  expect(screen.getByAltText(/Current framebuffer/)).toBeVisible();
  expect(frameReads).toBe(2);
});
