import { ThemeToggle } from "./ThemeToggle";

/** The NograOS mark with the page's eyebrow and title. The mark is decorative: the words carry the name. */
export function Brand({ eyebrow = "NograOS", title }: { eyebrow?: string; title: string }) {
  return (
    <div className="brand">
      <a className="brand-home" href="./" aria-label="NograOS home">
        <img className="brand-mark" src={`${import.meta.env.BASE_URL}brand/nogra-mark.svg`} alt="" width="52" height="52" fetchPriority="high" />
      </a>
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
      </div>
      <ThemeToggle />
    </div>
  );
}
