import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import captured from "../fixtures/market-mission-budget.json";
import MarketMission, { readMarketMission } from "./MarketMission";

beforeEach(async () => {
  const {webcrypto} = await vi.importActual<{webcrypto: Crypto}>("node:crypto");
  vi.stubGlobal("crypto",webcrypto);
  vi.spyOn(Date,"now").mockReturnValue(captured.observed_at_unix_s * 1000);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("binds the actual producer response to scenario limits, a fresh observation and the canonical digest", async () => {
  const at = captured.observed_at_unix_s;
  const report = await readMarketMission(captured,"budget",at);
  expect(report.selected).toBe(captured.selected_model);
  expect(report.models).toHaveLength(2);
  expect(report.digest).toBe(captured.evidence_sha256);
  for (const change of [{evidence_sha256:"0".repeat(64)}, {spent_atomic:"1"}, {transactions:1},
    {selected_model:captured.offers.find(m=>!m.eligible)?.model}, {source:"/other"}]) {
    await expect(readMarketMission({...captured,...change},"budget",at)).rejects.toThrow();
  }
  await expect(readMarketMission(captured,"zero",at)).rejects.toThrow();
  await expect(readMarketMission(captured,"budget",at+60)).rejects.toThrow();
});

it("runs only the selected free GET, clears a previous decision on failure and requires no guest", async () => {
  const fetcher=vi.fn().mockResolvedValueOnce(Response.json(captured)).mockResolvedValueOnce(new Response("",{status:503}));
  vi.stubGlobal("fetch",fetcher);
  render(<MarketMission/>);
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"Compare live offers"}));
  const status=within(screen.getByRole("status"));
  expect(await status.findByText(captured.selected_model!)).toBeVisible();
  expect(fetcher.mock.calls[0][0]).toBe("/api/mission-preview/v1/budget");
  expect(fetcher.mock.calls[0][1]).toMatchObject({method:"GET",credentials:"omit",cache:"no-store"});
  expect(screen.getByText(/Spent 0 tinybar/)).toBeVisible();
  fireEvent.change(screen.getByRole("combobox"),{target:{value:"zero"}});
  expect(status.queryByText(captured.selected_model!)).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Compare live offers"}));
  expect(await status.findByText(/Live offer unavailable/)).toBeVisible();
  expect(fetcher.mock.calls[1][0]).toBe("/api/mission-preview/v1/zero");
  expect(screen.queryByText("Decision evidence")).toBeNull();
});
