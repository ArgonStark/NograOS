import capture from "./media/gnome-rc6-branded.webp?inline";

const source = "https://github.com/ArgonStark/NograOS";

export const verifiedBoot = {
  candidate: "RC6",
  report: source + "/releases/tag/rc6-84f77ed",
  platform: "Debian 13 · GNOME · amd64",
  summary: "The branded GNOME desktop passed live boot, installation and restart from disk in BIOS and UEFI virtual machines.",
};

// Keep the capture's own candidate label when the newest verified report changes.
export const bootCapture = {
  candidate: "RC6",
  url: capture,
  alt: "NograOS RC6 GNOME overview with the NograOS wallpaper and application dock",
  filename: "nograos-rc6-gnome-session.webp",
};

export type IsoDownload = {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
};

export const publishedIso: IsoDownload = {
  version: "RC6 · amd64",
  url: "https://nograos.com/downloads/NograOS-RC6-84f77ed-amd64.iso",
  bytes: 2310733824,
  sha256: "c86b60a89c9b288abfe350addd6367ec9c438a912653e8739923e28b32bb170e",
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
