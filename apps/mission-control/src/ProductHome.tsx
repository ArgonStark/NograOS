import { useEffect, useState } from "react";
import desktopPreview from "./media/browser-desktop.webp?inline";
import { bootCapture, publishedIso, usableIso, verifiedBoot, type IsoDownload } from "./releaseStatus";
import "./ProductHome.css";

const source = "https://github.com/ArgonStark/NograOS";

export default function ProductHome({ download = publishedIso }: { download?: Partial<IsoDownload> | null } = {}) {
  const iso = usableIso(download);
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    const section = window.location.hash;
    if (section === "#download" || section === "#live-demo") {
      document.getElementById(section.slice(1))?.scrollIntoView?.();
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
