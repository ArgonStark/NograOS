import capture from "./media/gnome-session.webp?inline";

const source = "https://github.com/ArgonStark/NograOS";

export const verifiedBoot = {
  candidate: "RC5",
  report: source + "/releases/tag/rc5-ab51562",
  platform: "Debian 13 · GNOME · amd64",
  summary: "Live boot, installation and restart from disk passed in BIOS and UEFI virtual machines.",
};

// Keep the capture's own candidate label when the newest verified report changes.
export const bootCapture = {
  candidate: "RC5",
  url: capture,
  alt: "GNOME RC5 virtual machine running Mission Control with the local sample quote",
  filename: "nograos-rc5-gnome-session.webp",
};

export type IsoDownload = {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
};

export const publishedIso: IsoDownload = {
  version: "RC5 · amd64",
  url: "https://nograos.com/downloads/NograOS-RC5-ab51562-amd64.iso",
  bytes: 2310733824,
  sha256: "4e173d83ca8db5f6cd50fd2aa77a5a1bb0048f1b324236d67d3205819c7eb04f",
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
