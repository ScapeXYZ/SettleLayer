"use client";

import { useEffect, useState } from "react";
import { SiteShell } from "@/components/SiteShell";
import { ManagedRunWorkspace } from "@/components/ManagedRunWorkspace";
import { useWallet, publicClient, settleLayerVaultAbi, vaultAddress } from "@/components/WalletProvider";

export default function AIWorkspacePage() {
  const wallet = useWallet();
  const [free, setFree] = useState<bigint>();
  useEffect(() => {
    let current = true;
    setFree(undefined);
    if (wallet.address && wallet.chainId === 44005) void publicClient.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "free", args: [wallet.address] }).then((value) => { if (current) setFree(value); }).catch(() => { if (current) setFree(undefined); });
    return () => { current = false; };
  }, [wallet.address, wallet.chainId, wallet.refresh]);
  return <SiteShell active="app"><main id="main" className="container">
    <header className="screen-head"><h1>AI Workspace</h1><p>Prepare a task with an authenticated spending permission, a bounded budget and a supported target. New execution remains disabled until an approved hosted orchestration service is configured.</p></header>
    <div className="screen-body"><ManagedRunWorkspace availableAtomic={free} /></div>
  </main></SiteShell>;
}
