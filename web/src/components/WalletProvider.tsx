"use client";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPublicClient, custom, defineChain, formatEther, http, type Address } from "viem";
import { settleLayerVaultAbi } from "../../../packages/settlelayer-offchain/src/generated/settleLayerVaultAbi";

declare global { interface Window { ethereum?: { request(args: { method: string; params?: unknown[] }): Promise<unknown>; on?(event: string, cb: (...args: unknown[]) => void): void; removeListener?(event: string, cb: (...args: unknown[]) => void): void } } }
const chain = defineChain({ id: 44005, name: "Aevum Testnet", nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } }, blockExplorers: { default: { name: "Aevum Explorer", url: "https://explorer-test.qday.info" } } });
export const tokenAddress = "0x456569838f1d43009A91ebA4263147Afd7233483" as Address;
export const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
export const erc20Abi = [{ type:"function", name:"balanceOf", stateMutability:"view", inputs:[{name:"account",type:"address"}], outputs:[{type:"uint256"}] },{type:"function",name:"allowance",stateMutability:"view",inputs:[{name:"owner",type:"address"},{name:"spender",type:"address"}],outputs:[{type:"uint256"}]},{type:"function",name:"approve",stateMutability:"nonpayable",inputs:[{name:"spender",type:"address"},{name:"amount",type:"uint256"}],outputs:[{type:"bool"}]}] as const;
const publicClient = createPublicClient({ chain, transport: http("https://rpc-test.qday.info", { timeout: 8000, retryCount: 0 }) });
type Wallet = { address?: Address; chainId?: number; error?: string; refresh: number; connect(): Promise<void>; disconnect(): void; switchNetwork(): Promise<void>; refreshBalances(): void };
const Context = createContext<Wallet | null>(null);
export function useWallet() { const ctx = useContext(Context); if (!ctx) throw new Error("WalletProvider missing"); return ctx; }
export function WalletProvider({ children }: { children: ReactNode }) {
  const [address,setAddress]=useState<Address>(); const [chainId,setChainId]=useState<number>(); const [error,setError]=useState<string>(); const [refresh,setRefresh]=useState(0);
  const disconnect=()=>{setAddress(undefined);setChainId(undefined);setError(undefined);};
  const sync=async()=>{ try { if(!window.ethereum)return; const [accounts,id]=await Promise.all([window.ethereum.request({method:"eth_accounts"}),window.ethereum.request({method:"eth_chainId"})]); setAddress((accounts as string[])[0] as Address|undefined);setChainId(Number(id)); }catch(e){setError(e instanceof Error?e.message:"Wallet unavailable");} };
  useEffect(()=>{ void sync(); const ac=()=>void sync(), ch=()=>void sync(); window.ethereum?.on?.("accountsChanged",ac);window.ethereum?.on?.("chainChanged",ch);return()=>{window.ethereum?.removeListener?.("accountsChanged",ac);window.ethereum?.removeListener?.("chainChanged",ch)}; },[]);
  const value=useMemo<Wallet>(()=>({address,chainId,error,refresh,disconnect,refreshBalances:()=>setRefresh(x=>x+1),connect:async()=>{setError(undefined);try{if(!window.ethereum)throw new Error("No injected wallet was found.");const accounts=await window.ethereum.request({method:"eth_requestAccounts"}) as string[];setAddress(accounts[0] as Address);setChainId(Number(await window.ethereum.request({method:"eth_chainId"})));}catch(e){setError(e instanceof Error?e.message:"Wallet connection failed");}},switchNetwork:async()=>{if(!window.ethereum)throw new Error("No injected wallet was found.");try{await window.ethereum.request({method:"wallet_switchEthereumChain",params:[{chainId:"0xabd5"}]});}catch(e){if((e as {code?:number}).code!==4902)throw e;await window.ethereum.request({method:"wallet_addEthereumChain",params:[{chainId:"0xabd5",chainName:"Aevum Testnet",nativeCurrency:{name:"tQDAY",symbol:"tQDAY",decimals:18},rpcUrls:["https://rpc-test.qday.info"],blockExplorerUrls:["https://explorer-test.qday.info"]}]});}}}),[address,chainId,error,refresh]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export { chain, publicClient, settleLayerVaultAbi };
export function walletClient() { if(!window.ethereum)throw new Error("No injected wallet was found.");return createPublicClient({chain,transport:custom(window.ethereum)}); }
export function formatNative(v: bigint) { return formatEther(v); }
