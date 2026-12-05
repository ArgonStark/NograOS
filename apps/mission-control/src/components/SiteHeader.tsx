import "./SiteHeader.css";

type SitePage = "product" | "market" | "docs";

const pages: { page?: SitePage; label: string; href: string }[] = [
  { page: "product", label: "Product", href: "./#system" },
  { page: "market", label: "Marketplace", href: "?view=market" },
  { page: "docs", label: "Docs", href: "?view=docs" },
  { label: "Live Demo", href: "?view=desktop" },
];

export function SiteHeader({ current }: { current?: SitePage }) {
  return (
    <header className="product-nav">
      <div className="product-nav-inner os-site-width">
        <a className="product-brand" href="./" aria-label="NograOS home">
          <img src="./brand/nogra-mark.svg" width="31" height="31" alt="" />
          Nogra<span>OS</span>
        </a>
        <nav className="product-nav-links" aria-label="Product navigation">
          {pages.map(({ page, label, href }) => (
            <a key={href} href={href} aria-current={page && current === page ? "page" : undefined}>{label}</a>
          ))}
        </nav>
        <a className="product-button product-nav-download" href={current === "product" ? "#download" : "./#download"}>Download</a>
      </div>
    </header>
  );
}
