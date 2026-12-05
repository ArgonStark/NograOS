import { useEffect, useState } from "react";
import desktopPreview from "./media/browser-desktop.webp?inline";
import { bootCapture, publishedIso, usableIso, verifiedBoot, type IsoDownload } from "./releaseStatus";
import "./ProductHome.css";

const source = "https://github.com/ArgonStark/NograOS";
const gnomeGuide = source + "/blob/main/os/live/README.md#private-gnome-missions";
const modelGuide = source + "/blob/main/workers/local/README.md#remember-a-local-model-for-the-installed-desktop";

export default function ProductHome({ download = publishedIso }: { download?: Partial<IsoDownload> | null } = {}) {
  const iso = usableIso(download);
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    const section = window.location.hash.slice(1);
    if (section === "download" || section === "live-demo" || section === "first-mission") {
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
      <header className="os-site-nav os-site-width">
        <a className="os-wordmark" href="./" aria-label="NograOS home"><img src="./brand/nogra-mark.svg" width="32" height="32" alt="" />Nogra<span>OS</span></a>
        <nav aria-label="Product navigation">
          <a href="#live-demo">Live demo</a><a href="#download">Download</a><a href="?view=market">Market</a><a href={source}>GitHub <span aria-hidden="true">↗</span></a>
        </nav>
      </header>
      <main>
        <section id="live-demo" className="os-hero os-site-width" aria-labelledby="product-heading">
          <div className="os-intro">
            <p className="os-kicker">Debian Linux / GNOME</p>
            <h1 id="product-heading">An operating system <em>for agents.</em></h1>
            <p className="os-intro-copy">Give an agent a mission. See what it can run, how much the work costs, and the evidence it returns.</p>
            <div className="os-actions">
              <a className="os-launch" href="?view=desktop">Launch desktop demo <span aria-hidden="true">↗</span></a>
              <a className="os-secondary" href="#download">Check download status</a>
            </div>
            <p className="os-demo-note">Browser simulation with a sample mission. Device access and payments are disabled.</p>
          </div>
          <figure className="os-desktop-shot">
            <a href="?view=desktop" aria-label="Open the interactive desktop preview"><img src={desktopPreview} alt="The NograOS browser desktop with Agent Terminal open" width="1280" height="800" /></a>
            <figcaption><span className="os-indicator" aria-hidden="true" /> Sample mission in the browser desktop</figcaption>
          </figure>
        </section>
        <section id="system" className="os-system os-site-width" aria-labelledby="system-heading">
          <div className="os-section-intro"><h2 id="system-heading">Inside NograOS</h2><p>Follow a mission from its first quote to its result.</p></div>
          <div className="os-capabilities">
            <article><h3>Mission Control</h3><p>Inspect a sample order, its spending limit and the Guard decision before execution.</p><a href="?view=mission">Inspect a mission <span aria-hidden="true">→</span></a></article>
            <article><h3>Service market</h3><p>Browse public contracts and learn how to request a document extraction quote in tinybar on Hedera Mainnet. Purchases are disabled.</p><a href="?view=market">Browse services and quote guide <span aria-hidden="true">→</span></a></article>
            <article><h3>Agent identity</h3><p>Look up the agent’s Ethereum name and inspect its public records.</p><a href="?view=identity">View identity <span aria-hidden="true">→</span></a></article>
          </div>
        </section>
        <section id="first-mission" className="os-first-mission os-site-width" tabIndex={-1} aria-labelledby="first-mission-heading">
          <p className="os-kicker">On NograOS GNOME</p>
          <h2 id="first-mission-heading">Run Disk + Note</h2>
          <ol>
            <li><strong>Start.</strong> <a href="#download">Check the ISO download</a> and boot NograOS. In <strong>NograOS Start</strong>, check the supervisor and local model, then choose <strong>Open Missions</strong>.</li>
            <li><strong>Create.</strong> In <strong>NograOS Missions</strong>, choose <strong>New mission</strong> and ask for free disk space and a summary of your note. Select <strong>Disk</strong> and <strong>Document summary</strong>, attach a short UTF-8 note, then choose <strong>Create</strong> and <strong>Run / resume</strong>.</li>
            <li><strong>Inspect.</strong> Keep the same mission ID in <strong>Agent graph</strong> and <strong>Timeline</strong>. A completed two-tool run shows disk bytes, a summary with a source excerpt, and zero external spend. Check <strong>Model tokens</strong> when the tab is available.</li>
          </ol>
          <p>Model unavailable? <a href={modelGuide}>Set up the local model</a>, then resume the saved mission before its deadline.</p>
          <a href={gnomeGuide}>Open the GNOME mission guide</a>
        </section>
        <section id="download" className="os-build os-site-width" aria-labelledby="build-heading">
          <div>
            <p className="os-kicker">Live image / amd64</p>
            <h2 id="build-heading">Download NograOS</h2>
            {iso ? <div className="os-release-details">
              <p>{iso.version} · {iso.bytes.toLocaleString("en-US")} bytes</p>
              <a className="os-launch" href={iso.url}>Download ISO <span aria-hidden="true">↓</span></a>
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
            <figcaption><span className="os-indicator" aria-hidden="true" /> {bootCapture.candidate} · Booted virtual machine · WebP screenshot</figcaption>
          </figure>
        </section>
      </main>
    </div>
  );
}
