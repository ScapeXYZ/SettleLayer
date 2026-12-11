"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { chain, publicClient, VAULT_ADDRESS, TOKEN_ADDRESS, TOKEN_DECIMALS } from "@/lib/protocol";
import { erc20Abi } from "../../../packages/aevum/src/contracts";
import { settleLayerVaultAbi } from "../../../packages/settlelayer-offchain/src/generated/settleLayerVaultAbi";

type InjectedWallet = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, callback: (...args: unknown[]) => void): void;
  removeListener?(event: string, callback: (...args: unknown[]) => void): void;
};
declare global { interface Window { ethereum?: InjectedWallet } }

type WalletState = {
  address?: Address;
  chainId?: number;
  providerAvailable: boolean;
  error?: string;
  refresh: number;
  connect(): Promise<void>;
  changeAccount(): Promise<void>;
  disconnect(): void;
  switchNetwork(): Promise<void>;
  refreshBalances(): void;
};
const Context = createContext<WalletState | null>(null);
export function useWallet() { const state = useContext(Context); if (!state) throw new Error("WalletProvider is missing."); return state; }
function chainNumber(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) throw new Error("Wallet returned an invalid chain ID.");
  const id = Number(BigInt(value));
  if (!Number.isSafeInteger(id)) throw new Error("Wallet returned an unsupported chain ID.");
  return id;
}
function friendlyError(error: unknown, fallback: string): string {
  const code = typeof error === "object" && error !== null && "code" in error ? Number((error as { code: unknown }).code) : undefined;
  if (code === 4001) return "The wallet request was rejected.";
  if (code === 4900 || code === 4901) return "The wallet is disconnected from this network.";
  return error instanceof Error ? error.message : fallback;
}
export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<Address>();
  const [chainId, setChainId] = useState<number>();
  const [providerAvailable, setProviderAvailable] = useState(false);
  const [error, setError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const sync = useCallback(async () => {
    const provider = window.ethereum;
    setProviderAvailable(!!provider);
    if (!provider) { setAddress(undefined); setChainId(undefined); return; }
    try {
      const [accounts, id] = await Promise.all([
        provider.request({ method: "eth_accounts" }),
        provider.request({ method: "eth_chainId" }),
      ]);
      const first = Array.isArray(accounts) ? accounts[0] : undefined;
      setAddress(typeof first === "string" && isAddress(first) ? getAddress(first) : undefined);
      setChainId(chainNumber(id));
      setError(undefined);
    } catch (cause) { setError(friendlyError(cause, "Could not read the connected wallet.")); }
  }, []);
  useEffect(() => {
    const provider = window.ethereum;
    void sync();
    const onAccounts = () => { void sync(); };
    const onChain = (id: unknown) => { try { setChainId(chainNumber(id)); setError(undefined); } catch (cause) { setError(friendlyError(cause, "Invalid wallet network.")); } };
    provider?.on?.("accountsChanged", onAccounts);
    provider?.on?.("chainChanged", onChain);
    return () => { provider?.removeListener?.("accountsChanged", onAccounts); provider?.removeListener?.("chainChanged", onChain); };
  }, [sync]);
  const connect = useCallback(async () => {
    const provider = window.ethereum;
    setError(undefined);
    if (!provider) { setError("No injected wallet was found. Install or enable a supported browser wallet."); return; }
    try {
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      const id = await provider.request({ method: "eth_chainId" });
      const first = Array.isArray(accounts) ? accounts[0] : undefined;
      if (typeof first !== "string" || !isAddress(first)) throw new Error("The wallet returned no usable account.");
      setAddress(getAddress(first)); setChainId(chainNumber(id)); setProviderAvailable(true);
    } catch (cause) { setError(friendlyError(cause, "Wallet connection failed.")); }
  }, []);
  const changeAccount = useCallback(async () => {
    if (!window.ethereum) { setError("No injected wallet was found."); return; }
    try { await window.ethereum.request({ method: "eth_requestAccounts" }); await sync(); }
    catch (cause) { setError(friendlyError(cause, "Account selection failed.")); }
  }, [sync]);
  const disconnect = useCallback(() => { setAddress(undefined); setChainId(undefined); setError(undefined); }, []);
  const switchNetwork = useCallback(async () => {
    const provider = window.ethereum;
    if (!provider) throw new Error("No injected wallet was found.");
    const chainIdHex = `0x${chain.id.toString(16)}`;
    setError(undefined);
    try { await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] }); }
    catch (cause) {
      const code = typeof cause === "object" && cause !== null && "code" in cause ? Number((cause as { code: unknown }).code) : undefined;
      if (code !== 4902) { setError(friendlyError(cause, "Network switch failed.")); throw cause; }
      try { await provider.request({ method: "wallet_addEthereumChain", params: [{ chainId: chainIdHex, chainName: "Aevum Testnet", nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 }, rpcUrls: ["https://rpc-test.qday.info"], blockExplorerUrls: ["https://explorer-test.qday.info"] }] }); }
      catch (addError) { setError(friendlyError(addError, "Adding Aevum Testnet was rejected.")); throw addError; }
    }
    await sync();
  }, [sync]);
  const value = useMemo<WalletState>(() => ({ address, chainId, providerAvailable, error, refresh, connect, changeAccount, disconnect, switchNetwork, refreshBalances: () => setRefresh(value => value + 1) }), [address, chainId, providerAvailable, error, refresh, connect, changeAccount, disconnect, switchNetwork]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export { chain, publicClient, erc20Abi, settleLayerVaultAbi, VAULT_ADDRESS as vaultAddress, TOKEN_ADDRESS as tokenAddress, TOKEN_DECIMALS as tokenDecimals };
