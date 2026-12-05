import desktopPreview from "./media/browser-desktop.webp?inline";
import guestCapture from "./media/gnome-session.webp?inline";
import "./ProductHome.css";

const source = "https://github.com/ArgonStark/NograOS";
const bootReport = source + "/blob/587e63c43a5514fe569b8cc7adf344ba513212c7/os/live/README.md#gnome-release-candidate-2";

export default function ProductHome() {
  return (
    <div className="os-site">
      <header className="os-site-nav os-site-width">
        <a className="os-wordmark" href="./" aria-label="NograOS home"><img src="./brand/nogra-mark.svg" width="32" height="32" alt="" fetchPriority="high" />Nogra<span>OS</span></a>
        <nav aria-label="Product navigation">
          <a href="#system">The system</a><a href="?view=market">Market</a><a href={source}>GitHub <span aria-hidden="true">↗</span></a>
        </nav>
      </header>
      <main>
        <section className="os-hero os-site-width" aria-labelledby="product-heading">
          <div className="os-intro">
            <p className="os-kicker">Debian Linux / GNOME</p>
            <h1 id="product-heading">An operating system <em>for agents.</em></h1>
            <p className="os-intro-copy">Give an agent a mission. See what it can run, how much the work costs, and the evidence it returns.</p>
            <a className="os-launch" href="?view=desktop">Launch desktop demo <span aria-hidden="true">↗</span></a>
          </div>
          <figure className="os-desktop-shot">
            <a href="?view=desktop" aria-label="Open the interactive desktop preview"><img src={desktopPreview} alt="The NograOS browser desktop with Agent Terminal open" width="1280" height="800" /></a>
            <figcaption><span className="os-indicator" aria-hidden="true" /> Interactive browser preview</figcaption>
          </figure>
        </section>
        <section id="system" className="os-system os-site-width" aria-labelledby="system-heading">
          <div className="os-section-intro"><h2 id="system-heading">Inside NograOS</h2><p>Follow a mission from its first quote to its result.</p></div>
          <div className="os-capabilities">
            <article><h3>Mission Control</h3><p>Inspect a sample order, its spending limit and the Guard decision before execution.</p><a href="?view=mission">Inspect a mission <span aria-hidden="true">→</span></a></article>
            <article><h3>Service market</h3><p>Explore the contracts and sample inputs for document extraction and CSV conversion.</p><a href="?view=market">Browse services <span aria-hidden="true">→</span></a></article>
            <article><h3>Agent identity</h3><p>Look up the agent’s Ethereum name and inspect its public records.</p><a href="?view=identity">View identity <span aria-hidden="true">→</span></a></article>
          </div>
        </section>
        <section className="os-build os-site-width" aria-labelledby="build-heading">
          <div><p className="os-kicker">Live image / amd64</p><h2 id="build-heading">The booted desktop</h2><p>See Mission Control running in GNOME with a local sample quote. The release candidate booted, installed and restarted from disk in both BIOS and UEFI virtual machines.</p><a href={bootReport}>Read the boot report <span aria-hidden="true">↗</span></a></div>
          <a href={guestCapture} aria-label="Download the full-size capture of the booted GNOME desktop" download="nograos-gnome-session.webp"><img src={guestCapture} width="1280" height="800" loading="lazy" alt="GNOME desktop running Mission Control with the local sample quote" /></a>
        </section>
      </main>
    </div>
  );
}
