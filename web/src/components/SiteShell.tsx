import Link from "next/link";
import { Brand } from "./Brand";
import { AppHeader } from "./AppHeader";

const release = "959cde7bc403de121db14037ba093ab5c2412560";
const repository = "https://github.com/ScapeXYZ/SettleLayer";

export function SiteShell({ children, active, theme = "light" }: { children: React.ReactNode; active: string; theme?: "light" | "dark" }) {
  return <>
    <a className={`skip skip-${theme}`} href="#main">Skip to content</a>
    <div className={`site-theme theme-${theme}`}><AppHeader active={active} theme={theme} />
    {children}
    <footer className="footer">
      <div className="container footer-inner">
        <div className="footer-identity">
          <Brand />
          <p className="footer-tagline">Deferred settlement, made inspectable.</p>
        </div>
        <nav className="footer-group" aria-labelledby="footer-product">
          <h2 id="footer-product">Product</h2>
          <ul>
            <li><Link href="/">Overview</Link></li>
            <li><Link href="/execution">Execution</Link></li>
            <li><Link href="/verification">Verification</Link></li>
          </ul>
        </nav>
        <nav className="footer-group" aria-labelledby="footer-developers">
          <h2 id="footer-developers">Developers</h2>
          <ul>
            <li><a href={repository} target="_blank" rel="noreferrer">GitHub</a></li>
            <li><a href={`${repository}/blob/${release}/README.md`} target="_blank" rel="noreferrer">Documentation</a></li>
            <li><a href={`${repository}/tree/${release}/evidence`} target="_blank" rel="noreferrer">Evidence</a></li>
          </ul>
        </nav>
        <nav className="footer-group" aria-labelledby="footer-network">
          <h2 id="footer-network">Network</h2>
          <ul>
            <li><a href="https://explorer-test.qday.info/" target="_blank" rel="noreferrer">Aevum Testnet</a></li>
            <li><a href="https://explorer-test.qday.info/address/0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" target="_blank" rel="noreferrer">Vault explorer</a></li>
            <li><a href="https://qday.io/builder-challenge" target="_blank" rel="noreferrer">QDay</a></li>
          </ul>
        </nav>
        <div className="footer-meta">
          <span>© 2026 PQA Labs</span>
          <a href={`${repository}/blob/${release}/LICENSE`} target="_blank" rel="noreferrer">MIT License</a>
          <span>Testnet, project-operated accounts</span>
        </div>
      </div>
    </footer></div>
  </>;
}
