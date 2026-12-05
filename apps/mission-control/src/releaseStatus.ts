import capture from "./media/gnome-rc9-branded.webp?inline";

export const verifiedBoot = {
  candidate: "RC9",
  report: "/releases/rc9-01085d2.md",
  platform: "Debian 13 · GNOME · amd64",
  summary: "RC9 passed automatic Live boot in BIOS and UEFI Secure Boot virtual machines. Both checks reached Mission Control. Physical boot testing is pending.",
};

export const bootCapture = {
  candidate: "RC9",
  url: capture,
  alt: "NograOS RC9 booted in a UEFI Secure Boot virtual machine with the dark GNOME overview, NograOS wallpaper and application dock",
  filename: "nograos-rc9-gnome-session.webp",
};

export type IsoDownload = {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
};

export const publishedIso: IsoDownload = {
  version: "RC9 · amd64",
  url: "https://nograos.com/downloads/NograOS-RC9-01085d2-amd64.iso",
  bytes: 2310733824,
  sha256: "2f5c13536199982c278b1f5bbfabf80fc21229e3dd166207c6e6a81c61913ca7",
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
