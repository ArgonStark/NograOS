import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import NativeDemoRecording, { verifiedNativeRecording } from "./NativeDemoRecording";

const source = "a".repeat(40);
const fixture = {
  version: "QA fixture",
  source,
  isoSha256: "b".repeat(64),
  mission: 21,
  frames: ["running", "completed"].map(scene => ({
    scene, file: `gnome-aaaaaaa-${scene}.png`, width: 1280, height: 800, sha256: "c".repeat(64),
  })),
};
const assets = {
  "./media/native-demo/gnome-aaaaaaa-running.png": "/running.png",
  "./media/native-demo/gnome-aaaaaaa-completed.png": "/completed.png",
};

describe("recorded GNOME demo", () => {
  it("rejects missing evidence and binds both frames to an exact source", () => {
    expect(verifiedNativeRecording(null, assets)).toBeNull();
    expect(verifiedNativeRecording(fixture, {})).toBeNull();
    expect(verifiedNativeRecording({ ...fixture, source: "d".repeat(40) }, assets)).toBeNull();
    expect(verifiedNativeRecording({ ...fixture, frames: fixture.frames.slice().reverse() }, assets)).toBeNull();
    expect(verifiedNativeRecording(fixture, assets)?.mission).toBe(21);
  });

  it("discloses the offline installed capture and opens both steps and the walkthrough", () => {
    const openWalkthrough = vi.fn();
    const recording = verifiedNativeRecording(fixture, assets)!;
    render(<NativeDemoRecording recording={recording} openWalkthrough={openWalkthrough} />);
    expect(screen.getByText(/offline virtual machine.*local test planner/i)).toBeVisible();
    expect(screen.getByRole("img", { name: /reopens the completed mission/ })).toHaveAttribute("src", "/completed.png");
    fireEvent.click(screen.getByRole("button", { name: "Mission running" }));
    expect(screen.getByRole("button", { name: "Mission running" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("img", { name: /recorded tool grants/ })).toHaveAttribute("src", "/running.png");
    fireEvent.click(screen.getByText("Source and ISO checksum"));
    expect(screen.getByRole("link", { name: source })).toHaveAttribute("href", `https://github.com/ArgonStark/NograOS/commit/${source}`);
    fireEvent.click(screen.getByRole("button", { name: "Open interactive walkthrough" }));
    expect(openWalkthrough).toHaveBeenCalledOnce();
  });
});
