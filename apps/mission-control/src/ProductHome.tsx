import { useEffect, useState } from "react";
import { SiteHeader } from "./components/SiteHeader";
import desktopPreview from "./media/browser-desktop.webp?inline";
import { bootCapture, publishedIso, usableIso, verifiedBoot, type IsoDownload } from "./releaseStatus";
import "./ProductHome.css";

const source = "https://github.com/ArgonStark/NograOS";
const gnomeGuide = source + "/blob/main/os/live/README.md#private-gnome-missions";

const features = [
  { icon: "⊞", title: "Mission Control", copy: "Inspect each mission, from the Guard decision to the worker’s result.", href: "?view=mission", label: "Inspect a mission" },
  { icon: ">_", title: "Nogra Shell", copy: "Give a local agent a goal and choose the tools it can use.", href: "#first-mission", label: "Explore a mission" },
  { icon: "▦", title: "Marketplace", copy: "Discover services and request an extraction quote in tinybar on Hedera Mainnet. Purchases are disabled.", href: "?view=market", label: "Browse services and quote guide" },
  { icon: "◇", title: "Wallet & Identity", copy: "Read the agent’s Ethereum name and published service records.", href: "?view=identity", label: "View identity" },
];

export default function ProductHome({ download = publishedIso }: { download?: Partial<IsoDownload> | null } = {}) {
  const iso = usableIso(download);
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    const section = window.location.hash.slice(1);
    if (section === "download" || section === "live-demo" || section === "first-mission" || section === "system") {
      const target = document.getElementById(section);
      if (section === "first-mission") target?.focus({ preventScroll: true });
      target?.scrollIntoView?.();
    }
  }, []);

  async function copyChecksum(checksum: string) {
    try {
      await navigator.clipboard.writeText(checksum);
      setCopyStatus("SHA-256 copied.");
    } catch {
      setCopyStatus("Select the checksum to copy it.");
    }
  }

  return (
    <div className="os-site">
      <SiteHeader current="product" />
      <main>
        <section id="live-demo" className="os-hero" aria-labelledby="product-heading">
          <div className="os-intro os-site-width">
            <h1 id="product-heading">The Autonomous <span>Operating System</span></h1>
            <p className="os-intro-copy">An AI-native desktop for running agent workflows, inspecting their decisions, and discovering services.</p>
            <div className="os-actions">
              <a className="product-button" href="#system">Explore NograOS <span aria-hidden="true">→</span></a>
              <a className="product-button os-outline-button" href="?view=desktop">Try an economic mission <span aria-hidden="true">▷</span></a>
            </div>
          </div>
          <figure className="os-desktop-shot os-hero-preview">
            <a href="?view=desktop" aria-label="Open the economic mission tour"><img src={desktopPreview} alt="The NograOS browser desktop with Agent Terminal open" width="1280" height="800" /></a>
            <figcaption>NograOS desktop walkthrough</figcaption>
          </figure>
        </section>
        <section id="system" className="os-system os-site-width" aria-labelledby="system-heading">
          <div className="os-section-intro">
            <h2 id="system-heading">A unified OS for agents</h2>
            <p>Run a mission, trace its decisions, and discover the services it can use.</p>
          </div>
          <div className="os-capabilities">
            {features.map(({ icon, title, copy, href, label }) => (
              <article key={title}>
                <span className="os-feature-icon" aria-hidden="true">{icon}</span>
                <h3>{title}</h3>
                <p>{copy}</p>
                <a href={href}>{label} <span aria-hidden="true">→</span></a>
              </article>
            ))}
          </div>
        </section>
        <section id="first-mission" className="os-first-mission os-site-width" tabIndex={-1} aria-labelledby="first-mission-heading">
          <h2 id="first-mission-heading">Explore an economic mission</h2>
          <p>Compare a compute offer with the mission budget, inspect why Guard refuses it, and preview the action an owner would approve in Wallet.</p>
          <a className="product-button" href="?view=desktop&mode=tour">Open the economic mission tour <span aria-hidden="true">→</span></a>
          <p>For installation and a local runtime check, <a href="#download">check the ISO download</a> and <a href={gnomeGuide}>open the GNOME mission guide</a>.</p>
        </section>
        <section id="download" className="os-build os-site-width" aria-labelledby="build-heading">
          <div className="os-build-copy">
            <p className="os-kicker">Live image / amd64</p>
            <h2 id="build-heading">Get NograOS</h2>
            {iso ? <div className="os-release-details">
              <p>{iso.version} · {iso.bytes.toLocaleString("en-US")} bytes</p>
              <a className="product-button" href={iso.url}>Download ISO <span aria-hidden="true">↓</span></a>
              <a className="os-download-instructions" href="?view=docs">Installation guide</a>
              <div className="os-checksum">
                <span>SHA-256</span>
                <code>{iso.sha256}</code>
                <button type="button" onClick={() => void copyChecksum(iso.sha256)}>Copy checksum</button>
                <span role="status">{copyStatus}</span>
              </div>
            </div> : <p className="os-release-status">Public ISO download pending verification</p>}
            <div className="os-boot-evidence">
              <h3>Verified boot evidence · {verifiedBoot.candidate}</h3>
              <p>{verifiedBoot.platform}</p>
              <p>{verifiedBoot.summary}</p>
              <a href={verifiedBoot.report}>Read the boot report <span aria-hidden="true">↗</span></a>
            </div>
          </div>
          <figure className="os-desktop-shot os-build-shot">
            <a href={bootCapture.url} aria-label={"Download the full-size " + bootCapture.candidate + " GNOME screenshot"} download={bootCapture.filename}>
              <img src={bootCapture.url} width="1280" height="800" loading="lazy" alt={bootCapture.alt} />
            </a>
            <figcaption>{bootCapture.candidate} · GNOME running in a virtual machine</figcaption>
          </figure>
        </section>
      </main>
      <footer className="os-footer os-site-width">
        <a href="./" aria-label="NograOS home">NograOS</a>
        <div><a href="?view=docs">Documentation</a><a href={source}>GitHub ↗</a></div>
      </footer>
    </div>
  );
}
