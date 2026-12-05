import capture from "./media/gnome-rc7-branded.webp?inline";

const source = "https://github.com/ArgonStark/NograOS";

export const verifiedBoot = {
  candidate: "RC8",
  report: source + "/blob/main/os/live/releases/rc8-efccf2e.md",
  platform: "Debian 13 · GNOME · amd64",
  summary: "RC8 passed live boot, installation and restart from the installed disk with the ISO removed in BIOS and UEFI virtual machines. Physical boot testing is pending.",
};

// Keep the capture's own candidate label when the newest verified report changes.
export const bootCapture = {
  candidate: "RC7",
  url: capture,
  alt: "NograOS RC7 in a virtual machine with the dark GNOME overview, NograOS wallpaper and application dock",
  filename: "nograos-rc7-gnome-session.webp",
};

export type IsoDownload = {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
};

export const publishedIso: IsoDownload = {
  version: "RC7 · amd64",
  url: "https://nograos.com/downloads/NograOS-RC7-22be99d-amd64.iso",
  bytes: 2310733824,
  sha256: "54c0c254ae9f28af17d250d17781ea9b2bee72943f83080e4afe97f2ff3470d8",
};

export function usableIso(download: Partial<IsoDownload> | null): IsoDownload | null {
  if (!download) return null;
  const { version, bytes, sha256, url: location } = download;
  if (typeof version !== "string" || !version.trim() || typeof location !== "string" ||
      typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0 ||
      typeof sha256 !== "string" || sha256.length !== 64 || !/^[0-9a-f]{64}$/i.test(sha256)) return null;
  try {
    const url = new URL(location);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return { version, bytes, url: url.href, sha256: sha256.toLowerCase() };
  } catch {
    return null;
  }
}
