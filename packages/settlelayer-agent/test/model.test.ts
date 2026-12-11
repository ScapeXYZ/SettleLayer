import assert from "node:assert/strict";
import test from "node:test";
import { createResponsesModel, MODEL_ID } from "../src/model.js";

function fakeClient(response: unknown) {
  let request: unknown;
  return { client: { responses: { create: async (body: unknown) => { request = body; return response; } } } as never,
    get request() { return request as Record<string, any>; } };
}

const completed = (output: unknown[]) => ({ status: "completed", model: MODEL_ID, output, usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } });

test("Responses adapter sends a strict closed schema and SDK-normalizes stateless continuation items", async () => {
  const fake = fakeClient(completed([
    { type: "reasoning", id: "rs_1", summary: [], content: [], encrypted_content: "cipher" },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_budget", arguments: "{}", status: "completed" },
  ]));
  const model = createResponsesModel("synthetic-test-key", MODEL_ID, fake.client);
  const reply = await model.request([], 2000);
  const body = fake.request;
  assert.equal(body.store, false);
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  assert.equal(body.max_output_tokens, 2048);
  const schema = body.text.format.schema;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.findings.items.properties.citations.items.properties.value.anyOf.length, 4);
  assert.equal(schema.properties.rejectedFindings.items.properties.finding.type, "string");
  assert.equal(reply.calls[0]?.name, "get_budget");
  assert.equal(reply.modelId, MODEL_ID);
  assert.equal((reply.outputItems[0] as { type: string }).type, "reasoning");
  assert.equal((reply.outputItems[0] as { encrypted_content?: string }).encrypted_content, "cipher");
});

test("Responses adapter rejects a model identifier that differs from the pinned model", async () => {
  const response = { ...completed([]), model: "another-model" };
  const model = createResponsesModel("synthetic-test-key", MODEL_ID, fakeClient(response).client);
  await assert.rejects(model.request([], 2000), /openai_response_model_mismatch/);
});

test("Responses adapter rejects a missing returned model identifier rather than substituting the requested ID", async () => {
  const withoutModel: Record<string, unknown> = { ...completed([]) };
  delete withoutModel.model;
  const model = createResponsesModel("synthetic-test-key", MODEL_ID, fakeClient(withoutModel).client);
  await assert.rejects(model.request([], 2000), /openai_response_model_mismatch/);
});

test("Responses adapter rejects incomplete responses before parsing partial output", async () => {
  const model = createResponsesModel("synthetic-test-key", MODEL_ID, fakeClient({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }).client);
  await assert.rejects(model.request([], 2000), /openai_response_incomplete/);
});

test("Responses adapter handles explicit refusal output", async () => {
  const model = createResponsesModel("synthetic-test-key", MODEL_ID, fakeClient(completed([
    { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "Synthetic refusal" }] },
  ])).client);
  await assert.rejects(model.request([], 2000), /openai_response_refused/);
});

test("Responses adapter rejects failed and queued statuses", async () => {
  for (const status of ["failed", "queued", "in_progress", "cancelled"]) {
    const model = createResponsesModel("synthetic-test-key", MODEL_ID, fakeClient({ status, output: [] }).client);
    await assert.rejects(model.request([], 2000), /openai_response_not_completed/);
  }
});
