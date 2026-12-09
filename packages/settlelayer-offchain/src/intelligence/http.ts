import { getAddress, isAddress } from "viem";
import type { AevumIntelligenceService } from "./service.js";

function stringifyBigInts(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString(10) : item));
}

/** Framework-neutral POST handler. It returns provider-backed findings only; no demo research is fabricated. */
export function createMerchantIntelligenceHandler(service: AevumIntelligenceService) {
  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "POST" } });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Request body must be valid JSON" }, { status: 400 });
    }

    if (typeof body !== "object" || body === null || !("address" in body)) {
      return Response.json({ error: "An address is required" }, { status: 400 });
    }
    const address = (body as { address?: unknown }).address;
    if (typeof address !== "string" || !isAddress(address)) {
      return Response.json({ error: "Address must be a valid EVM address" }, { status: 400 });
    }

    try {
      const report = await service.composeFinalReport(getAddress(address));
      return new Response(stringifyBigInts(report), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    } catch {
      // Do not substitute placeholder findings when an Aevum data source is unavailable.
      return Response.json({ error: "Intelligence sources are unavailable" }, { status: 503 });
    }
  };
}
