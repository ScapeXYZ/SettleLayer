"use client";
import { useState } from "react";

export function CopyButton({ value, label = "Copy full hash" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return <button className="copy" type="button" onClick={async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFailed(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setFailed(true);
      setCopied(false);
    }
  }} aria-label={label}>{copied ? "Copied" : "Copy"}<span className="sr-only" role="status" aria-live="polite">{copied ? "Copied to clipboard" : failed ? "Copy failed. Select and copy the disclosed full value." : ""}</span></button>;
}
