import OpenAI from "openai";
import type { Address } from "viem";
import type { AevumIntelligenceService } from "./service.js";

type OpenAIToolList = NonNullable<Parameters<OpenAI["responses"]["create"]>[0]["tools"]>;

export interface OpenAIResearchConfig {
  /** Select a model at runtime; no model or credential is hard-coded. */
  model: string;
}

export interface OpenAIResearchDependencies {
  client: Pick<OpenAI, "responses">;
  intelligence: AevumIntelligenceService;
}

/** Create the SDK client in server-only code; the key is neither persisted nor logged here. */
export function createServerOpenAIClient(apiKey: string): Pick<OpenAI, "responses"> {
  if (apiKey.trim().length === 0) throw new Error("An OpenAI API key must be supplied by server configuration");
  return new OpenAI({ apiKey });
}

const researchTools: OpenAIToolList = [
  {
    type: "function",
    name: "get_address_activity_summary",
    description: "Retrieve sourced Aevum address activity evidence for the requested address.",
    parameters: {
      type: "object",
      properties: { address: { type: "string", description: "Aevum account or contract address" } },
      required: ["address"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "analyze_token_flows",
    description: "Retrieve sourced Aevum token transfer evidence for the requested address.",
    parameters: {
      type: "object",
      properties: { address: { type: "string", description: "Aevum account or contract address" } },
      required: ["address"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "inspect_contract_bytecode_and_risk",
    description: "Retrieve bytecode and sourced risk indicators for an Aevum address.",
    parameters: {
      type: "object",
      properties: { address: { type: "string", description: "Aevum account or contract address" } },
      required: ["address"],
      additionalProperties: false,
    },
    strict: true,
  },
];

const researchInstructions =
  "Use the available Aevum research functions for address activity, token flows, and contract bytecode/risk. " +
  "Base claims only on returned evidence. If a source is unavailable, say so; do not infer or invent findings.";

function parseAddressArgument(argumentsJson: string): Address {
  const parsed: unknown = JSON.parse(argumentsJson);
  if (typeof parsed !== "object" || parsed === null || !("address" in parsed)) {
    throw new TypeError("Function arguments must contain an address");
  }
  const address = (parsed as { address?: unknown }).address;
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new TypeError("Function address must be a 20-byte hex address");
  }
  return address as Address;
}

/**
 * Server-side Responses API tool loop. The adapter has no default client creation,
 * API key source, HTTP route, or paid call; the caller must inject an SDK client.
 */
export async function runMerchantResearchAssistant(
  dependencies: OpenAIResearchDependencies,
  config: OpenAIResearchConfig,
  prompt: string,
  subject: Address,
): Promise<string> {
  let response = await dependencies.client.responses.create({
    model: config.model,
    instructions: researchInstructions,
    input: prompt,
    tools: researchTools,
  });
  const completedTools = new Set<string>();

  for (let iteration = 0; iteration < 4; iteration += 1) {
    const calls = response.output.filter((item) => item.type === "function_call");
    if (calls.length === 0) {
      if (completedTools.size === 3) return response.output_text;
      throw new Error("The model returned a report before collecting all required Aevum evidence");
    }

    const toolOutputs = await Promise.all(
      calls.map(async (call) => {
        const requestedAddress = parseAddressArgument(call.arguments);
        if (requestedAddress.toLowerCase() !== subject.toLowerCase()) {
          throw new Error("Research tool address does not match the requested report subject");
        }

        let result: unknown;
        switch (call.name) {
          case "get_address_activity_summary":
            completedTools.add(call.name);
            result = await dependencies.intelligence["getAddressActivitySummary"](subject);
            break;
          case "analyze_token_flows":
            completedTools.add(call.name);
            result = await dependencies.intelligence["analyzeTokenFlows"](subject);
            break;
          case "inspect_contract_bytecode_and_risk":
            completedTools.add(call.name);
            result = await dependencies.intelligence["inspectContractBytecodeAndRisk"](subject);
            break;
          default:
            throw new Error(`Unsupported research tool: ${call.name}`);
        }

        return {
          type: "function_call_output" as const,
          call_id: call.call_id,
          output: JSON.stringify(result, (_key, value: unknown) =>
            typeof value === "bigint" ? value.toString(10) : value,
          ),
        };
      }),
    );

    response = await dependencies.client.responses.create({
      model: config.model,
      instructions: researchInstructions,
      previous_response_id: response.id,
      input: toolOutputs,
      tools: researchTools,
    });
  }

  throw new Error("Research tool-call limit reached before the model returned a final report");
}
