import Link from "next/link";
import { Brand } from "./Brand";

export function SiteShell({ children, active, theme = "light" }: { children: React.ReactNode; active: string; theme?: "light" | "dark" }) {
  return <>
    <a className={`skip skip-${theme}`} href="#main">Skip to content</a>
    <div className={`site-theme theme-${theme}`}><header className="masthead"><div className="container masthead-inner">
      <Brand />
      <nav className="nav" aria-label="Main navigation">
        <Link href="/" aria-current={active === "overview" ? "page" : undefined}>Overview</Link>
        <Link href="/execution" aria-current={active === "execution" ? "page" : undefined}>Execution</Link>
        <Link href="/verification" aria-current={active === "verification" ? "page" : undefined}>Verification</Link>
      </nav>
      <span className="repo">Aevum Testnet</span>
    </div></header>
    {children}
    <footer className="footer"><div className="container footer-inner"><Brand /><span>Testnet, project-operated accounts</span><nav className="footer-links" aria-label="Public project evidence"><a href="https://github.com/ScapeXYZ/SettleLayer" target="_blank" rel="noreferrer">Public GitHub repository</a><a href="https://explorer-test.qday.info/address/0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" target="_blank" rel="noreferrer">Vault explorer</a></nav></div></footer></div>
  </>;
}
