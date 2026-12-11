"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { formatUnits } from "viem";
import { Brand } from "@/components/Brand";
import { useWallet } from "@/components/WalletProvider";
import { publicClient } from "@/lib/protocol";
import styles from "./AppHeader.module.css";

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export function AppHeader({ active, theme }: { active: string; theme: "light" | "dark" }) {
  const path = usePathname();
  const wallet = useWallet();
  const [nativeBalance, setNativeBalance] = useState<bigint>();
  useEffect(() => {
    let current = true;
    setNativeBalance(undefined);
    if (wallet.address && wallet.chainId === 44005) void publicClient.getBalance({ address: wallet.address }).then((balance) => { if (current) setNativeBalance(balance); }).catch(() => { if (current) setNativeBalance(undefined); });
    return () => { current = false; };
  }, [wallet.address, wallet.chainId, wallet.refresh]);
  const app = active === "app" || active === "sessions" || active === "activity";
  const network = wallet.chainId === 44005 ? "Aevum Testnet" : wallet.chainId ? "Wrong network" : "Network unavailable";
  return <header className={`masthead ${app ? styles.appMasthead : ""}`}>
    <div className={`container masthead-inner ${app ? styles.appMastheadInner : ""}`}>
      <Brand />
      {app ? <>
        <nav className={`nav ${styles.appNav}`} aria-label="App navigation">
          <Link href="/app" aria-current={path === "/app" || path === "/app/ai" ? "page" : undefined}>Workspace</Link>
          <Link href="/app/vault" aria-current={path === "/app/vault" ? "page" : undefined}>Funds</Link>
          <Link href="/app/permissions" aria-current={path === "/app/permissions" ? "page" : undefined}>Permissions</Link>
        </nav>
        <div className={styles.wallet}>
          {wallet.address ? <>
            <span className={styles.network}><span className={`${styles.networkDot} ${wallet.chainId === 44005 ? styles.networkGood : ""}`} />{network}</span>
            {wallet.chainId !== 44005 && <button className={styles.switch} onClick={() => void wallet.switchNetwork().catch(() => undefined)}>Switch network</button>}
            <details className={styles.walletDetails}><summary aria-label={`Connected wallet ${short(wallet.address)}`}>{short(wallet.address)}</summary><div className={styles.walletPanel}><p className={styles.fullAddress}>{wallet.address}</p><p>Native gas balance <strong>{nativeBalance === undefined ? "Unavailable" : `${formatUnits(nativeBalance, 18)} tQDAY`}</strong></p><p>Network <strong>{network}</strong> <span className={styles.secondary}>({wallet.chainId ?? "unknown"})</span></p><button onClick={wallet.changeAccount}>Change account</button> <button onClick={wallet.disconnect}>Disconnect</button>{wallet.providers.length > 1 && <div><p>Wallet provider</p>{wallet.providers.map((provider) => <button key={provider.key} onClick={() => wallet.selectProvider(provider.key)}>{provider.name}</button>)}</div>}</div></details>
          </> : wallet.providers.length > 1 ? <details className={styles.walletDetails}><summary>Choose wallet</summary><div className={styles.walletPanel}>{wallet.providers.map((provider) => <button key={provider.key} onClick={() => { wallet.selectProvider(provider.key); window.setTimeout(() => void wallet.connect(), 0); }}>{provider.name}</button>)}</div></details> : <button className={styles.connect} onClick={() => void wallet.connect()}>Connect wallet</button>}
          {wallet.error && <span className={styles.error} role="status">{wallet.error}</span>}
        </div>
      </> : <>
        <nav className={`nav ${styles.publicNav}`} aria-label="Main navigation">
          <Link href="/" aria-current={active === "overview" ? "page" : undefined}>Overview</Link>
          <Link href="/execution" aria-current={active === "execution" ? "page" : undefined}>Execution</Link>
          <Link href="/verification" aria-current={active === "verification" ? "page" : undefined}>Verification</Link>
          <Link className={`action launch-app-link ${theme === "dark" ? styles.darkLaunch : ""}`} href="/app" aria-current={active === "app" ? "page" : undefined}>Launch App</Link>
        </nav>
        <span className="repo">Aevum Testnet</span>
      </>}
    </div>
  </header>;
}
