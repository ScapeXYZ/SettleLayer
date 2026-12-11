"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { chain, publicClient, VAULT_ADDRESS, TOKEN_ADDRESS, TOKEN_DECIMALS } from "@/lib/protocol";
import { erc20Abi } from "../../../packages/aevum/src/contracts";
import { settleLayerVaultAbi } from "../../../packages/settlelayer-offchain/src/generated/settleLayerVaultAbi";

type InjectedWallet = {
  info?: { uuid?: string; name?: string; icon?: string; rdns?: string };
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, callback: (...args: unknown[]) => void): void;
  removeListener?(event: string, callback: (...args: unknown[]) => void): void;
};
declare global { interface Window { ethereum?: InjectedWallet & { providers?: InjectedWallet[] }; dispatchEvent?(event: Event): boolean } }
type WalletChoice = { key: string; name: string; provider: InjectedWallet };

type WalletState = {
  address?: Address;
  chainId?: number;
  providerAvailable: boolean;
  providers: { key: string; name: string }[];
  selectProvider(key: string): void;
  error?: string;
  refresh: number;
  connect(): Promise<void>;
  signMessage(message: string): Promise<string | undefined>;
  readConnectedAccount(): Promise<string | undefined>;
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
  if (code === -32002) return "A wallet request is already pending. Complete or dismiss it in your wallet.";
  if (code === -32601 || code === 4200) return "This wallet does not support the requested network action.";
  if (code === 4902) return "Aevum Testnet is not added to this wallet yet.";
  if (code === -32603 || code === -32000) return "The wallet could not complete the network request. Check its connection and try again.";
  return fallback;
}
export function WalletProvider({ children }: { children: ReactNode }) {
  const [choices, setChoices] = useState<WalletChoice[]>([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [address, setAddress] = useState<Address>();
  const [chainId, setChainId] = useState<number>();
  const [providerAvailable, setProviderAvailable] = useState(false);
  const [error, setError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const selected = choices.find((choice) => choice.key === selectedKey)?.provider;
  const provider = selected ?? (choices.length === 1 ? choices[0].provider : undefined);
  const sync = useCallback(async () => {
    const active = selected ?? (choices.length === 1 ? choices[0].provider : undefined);
    setProviderAvailable(choices.length > 0 || !!window.ethereum);
    if (!active) { setAddress(undefined); setChainId(undefined); return; }
    const [accountsResult, chainResult] = await Promise.allSettled([
      active.request({ method: "eth_accounts" }),
      active.request({ method: "eth_chainId" }),
    ]);
    if (accountsResult.status === "fulfilled") {
      const first = Array.isArray(accountsResult.value) ? accountsResult.value[0] : undefined;
      setAddress(typeof first === "string" && isAddress(first) ? getAddress(first) : undefined);
    } else setError(friendlyError(accountsResult.reason, "Could not read the connected account."));
    if (chainResult.status === "fulfilled") {
      try { setChainId(chainNumber(chainResult.value)); }
      catch (cause) { setChainId(undefined); setError(friendlyError(cause, "Wallet returned an invalid network.")); }
    } else {
      setChainId(undefined);
      setError(friendlyError(chainResult.reason, "Could not read the wallet network."));
    }
    if (accountsResult.status === "fulfilled" && chainResult.status === "fulfilled") setError(undefined);
  }, [choices, selected]);
  useEffect(() => {
    const byKey = new Map<string, WalletChoice>();
    const add = (key: string, name: string, wallet: InjectedWallet) => {
      if (typeof wallet.request === "function") byKey.set(key, { key, name, provider: wallet });
    };
    const announce = (event: Event) => {
      const detail = (event as CustomEvent<{ info?: InjectedWallet["info"]; provider?: InjectedWallet }>).detail;
      if (detail?.provider) add(detail.info?.uuid || detail.info?.rdns || `eip6963-${byKey.size}`, detail.info?.name || "Browser wallet", detail.provider);
      setChoices([...byKey.values()]);
    };
    window.addEventListener("eip6963:announceProvider", announce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const legacy = window.ethereum;
    if (legacy?.providers?.length) legacy.providers.forEach((item, index) => add(item.info?.uuid || item.info?.rdns || `legacy-${index}`, item.info?.name || `Injected wallet ${index + 1}`, item));
    else if (legacy) add(legacy.info?.uuid || legacy.info?.rdns || "injected-default", legacy.info?.name || "Injected wallet", legacy);
    const timer = window.setTimeout(() => {
      setChoices((current) => {
        const merged = new Map(current.map((choice) => [choice.key, choice]));
        for (const choice of byKey.values()) merged.set(choice.key, choice);
        const result = [...merged.values()];
        const savedKey = window.localStorage.getItem("settlelayer.wallet-provider") || "";
        if (savedKey && result.some((choice) => choice.key === savedKey)) setSelectedKey(savedKey);
        else if (result.length === 1) setSelectedKey((key) => key || result[0].key);
        else if (selectedKey && !result.some((choice) => choice.key === selectedKey)) setSelectedKey("");
        return result;
      });
    }, 250);
    return () => { window.clearTimeout(timer); window.removeEventListener("eip6963:announceProvider", announce); };
    // Provider discovery runs once on mount; EIP-6963 announcements are collected for 250ms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const selectProvider = useCallback((key: string) => { window.localStorage.setItem("settlelayer.wallet-provider", key); setSelectedKey(key); setAddress(undefined); setChainId(undefined); setError(undefined); }, []);
  useEffect(() => {
    if (!provider) return;
    void sync();
    const onAccounts = () => { void sync(); };
    const onChain = (id: unknown) => { try { setChainId(chainNumber(id)); setError(undefined); setRefresh((value) => value + 1); } catch (cause) { setError(friendlyError(cause, "Invalid wallet network.")); } };
    provider.on?.("accountsChanged", onAccounts);
    provider.on?.("chainChanged", onChain);
    return () => { provider.removeListener?.("accountsChanged", onAccounts); provider.removeListener?.("chainChanged", onChain); };
  }, [provider, sync]);
  const connect = useCallback(async () => {
    setError(undefined);
    const active = selected ?? (choices.length === 1 ? choices[0].provider : undefined);
    if (!active) { setError(choices.length > 1 ? "Choose a wallet first." : "No injected wallet was found. Install or enable a supported browser wallet."); return; }
    try {
      const accounts = await active.request({ method: "eth_requestAccounts" });
      const id = await active.request({ method: "eth_chainId" });
      const first = Array.isArray(accounts) ? accounts[0] : undefined;
      if (typeof first !== "string" || !isAddress(first)) throw new Error("The wallet returned no usable account.");
      setAddress(getAddress(first)); setChainId(chainNumber(id)); setProviderAvailable(true); setRefresh((value) => value + 1);
    } catch (cause) { setError(friendlyError(cause, "Wallet connection failed.")); }
  }, [choices, selected]);
  const signMessage = useCallback(async (message: string) => {
    if (!provider || !address) return undefined;
    const signature = await provider.request({ method: "personal_sign", params: [message, address] });
    return typeof signature === "string" ? signature : undefined;
  }, [provider, address]);
  const readConnectedAccount = useCallback(async () => {
    if (!provider) return undefined;
    const accounts = await provider.request({ method: "eth_accounts" });
    const first = Array.isArray(accounts) ? accounts[0] : undefined;
    return typeof first === "string" && isAddress(first) ? getAddress(first) : undefined;
  }, [provider]);
  const changeAccount = useCallback(async () => {
    if (!provider) { setError("Choose a wallet before selecting an account."); return; }
    try { await provider.request({ method: "eth_requestAccounts" }); await sync(); }
    catch (cause) { setError(friendlyError(cause, "Account selection failed.")); }
  }, [provider, sync]);
  const disconnect = useCallback(() => { setAddress(undefined); setChainId(undefined); setError(undefined); }, []);
  const switchNetwork = useCallback(async () => {
    if (!provider) throw new Error("Choose a wallet before switching networks.");
    // Read the provider first: an already-correct wallet needs no switch prompt.
    let currentId: number;
    try { currentId = chainNumber(await provider.request({ method: "eth_chainId" })); }
    catch (cause) { setError(friendlyError(cause, "Could not read the wallet network.")); throw cause; }
    setChainId(currentId);
    if (currentId === chain.id) { setError(undefined); setRefresh((value) => value + 1); return; }
    const chainIdHex = `0x${chain.id.toString(16)}`;
    setError(undefined);
    try { await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] }); }
    catch (cause) {
      const code = typeof cause === "object" && cause !== null && "code" in cause ? Number((cause as { code: unknown }).code) : undefined;
      if (code !== 4902) { setError(friendlyError(cause, "Network switch failed.")); throw cause; }
      try { await provider.request({ method: "wallet_addEthereumChain", params: [{ chainId: chainIdHex, chainName: "Aevum Testnet", nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 }, rpcUrls: ["https://rpc-test.qday.info"], blockExplorerUrls: ["https://explorer-test.qday.info"] }] }); }
      catch (addError) { setError(friendlyError(addError, "Adding Aevum Testnet failed.")); throw addError; }
    }
    // Wallet RPCs can resolve before chainChanged fires; confirm provider state directly.
    const confirmedId = chainNumber(await provider.request({ method: "eth_chainId" }));
    setChainId(confirmedId);
    if (confirmedId !== chain.id) { const mismatch = new Error(`Wallet still reports chain ${confirmedId} after the switch request.`); setError(mismatch.message); throw mismatch; }
    setError(undefined); setRefresh((value) => value + 1);
  }, [provider]);
  const value = useMemo<WalletState>(() => ({ address, chainId, providerAvailable, providers: choices.map(({ key, name }) => ({ key, name })), selectProvider, error, refresh, connect, signMessage, readConnectedAccount, changeAccount, disconnect, switchNetwork, refreshBalances: () => setRefresh(value => value + 1) }), [address, chainId, providerAvailable, choices, selectProvider, error, refresh, connect, signMessage, readConnectedAccount, changeAccount, disconnect, switchNetwork]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export { chain, publicClient, erc20Abi, settleLayerVaultAbi, VAULT_ADDRESS as vaultAddress, TOKEN_ADDRESS as tokenAddress, TOKEN_DECIMALS as tokenDecimals };
