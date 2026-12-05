import capture from "./media/gnome-session.webp?inline";

const source = "https://github.com/ArgonStark/NograOS";

export const verifiedBoot = {
  candidate: "RC2",
  report: source + "/blob/587e63c43a5514fe569b8cc7adf344ba513212c7/os/live/README.md#gnome-release-candidate-2",
  platform: "Debian 13 · GNOME · amd64",
  summary: "Live boot, installation and restart from disk passed in BIOS and UEFI virtual machines.",
  capture: {
    url: capture,
    alt: "GNOME RC2 running Mission Control with the local sample quote",
    filename: "nograos-rc2-gnome-session.webp",
  },
};

export type IsoDownload = {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
};

// Set after the published ISO URL, exact byte count and checksum for the same build are confirmed.
export const publishedIso: IsoDownload | null = null;

export function usableIso(download: IsoDownload | null): IsoDownload | null {
  if (!download || !download.version.trim() || !Number.isSafeInteger(download.bytes) || download.bytes <= 0 ||
      download.sha256.length !== 64 || !/^[0-9a-f]{64}$/i.test(download.sha256)) return null;
  try {
    const url = new URL(download.url);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return { ...download, url: url.href, sha256: download.sha256.toLowerCase() };
  } catch {
    return null;
  }
}
