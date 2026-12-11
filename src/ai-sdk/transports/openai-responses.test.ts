import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAIModel, createOpenAIResponsesModel } from "./openai-responses.js";
import type { SdkStreamPart } from "../model.js";

const tool = { type: "function" as const, name: "lookup", description: "Look up", inputSchema: { type: "object", properties: { q: { type: "string" } } } };

test("responses generate sends tools with an explicit reasoning effort", async () => {
  let request: { url: string; headers: Headers; body: any } | undefined;
  const model = createOpenAIResponsesModel({
    provider: "openai", modelId: "gpt-6.2-astra", baseURL: "https://api.openai.com/v1", apiKey: "secret",
    fetch: async (input, init) => {
      request = { url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
      return Response.json({
        id: "resp_1", object: "response", created_at: 1_700_000_000, model: "gpt-6.2-astra", status: "completed",
        output: [
          { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Considering" }] },
          { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Checking" }] },
          { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
        ],
        usage: { input_tokens: 12, output_tokens: 6, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } },
      });
    },
  });
  const result = await model.doGenerate({
    prompt: [
      { role: "system", content: "Be nice" },
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_0", toolName: "lookup", input: { q: "old" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_0", toolName: "lookup", output: { type: "text", value: "old result" } }] },
    ],
    tools: [tool],
    toolChoice: { type: "tool", toolName: "lookup" },
    reasoning: "high",
    maxOutputTokens: 64,
  });
  assert.ok(request);
  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.headers.get("authorization"), "Bearer secret");
  assert.equal(request.body.instructions, "Be nice");
  assert.equal(request.body.max_output_tokens, 64);
  assert.deepEqual(request.body.reasoning, { effort: "high" });
  assert.equal(request.body.tools[0].name, "lookup");
  assert.equal(request.body.tools[0].function, undefined);
  assert.deepEqual(request.body.tool_choice, { type: "function", name: "lookup" });
  assert.equal(request.body.input[0].role, "user");
  assert.equal(request.body.input[1].type, "function_call");
  assert.equal(request.body.input[1].call_id, "call_0");
  assert.equal(request.body.input[2].type, "function_call_output");
  assert.equal(request.body.input[2].output, "old result");
  assert.deepEqual(result.content.map((part) => part.type), ["reasoning", "text", "tool-call"]);
  assert.deepEqual((result.content[2] as any).input, { q: "x" });
  assert.equal(result.finishReason.unified, "tool-calls");
  assert.equal(result.usage.inputTokens.total, 12);
  assert.equal(result.usage.inputTokens.cacheRead, 4);
  assert.equal(result.usage.outputTokens.reasoning, 2);
  assert.equal(result.usage.outputTokens.text, 4);
});

test("responses stream maps text, reasoning and assembled function calls", async () => {
  const events = [
    { type: "response.created", response: { id: "resp_2", model: "gpt-6.2-astra", created_at: 1_700_000_000 } },
    { type: "response.reasoning_summary_text.delta", delta: "Think " },
    { type: "response.output_text.delta", delta: "Calling " },
    { type: "response.output_item.added", item: { type: "function_call", id: "fc_7", call_id: "call_7", name: "lookup", arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: "fc_7", delta: '{"q":' },
    { type: "response.function_call_arguments.delta", item_id: "fc_7", delta: '"x"}' },
    { type: "response.output_item.done", item: { type: "function_call", id: "fc_7", call_id: "call_7", name: "lookup", arguments: '{"q":"x"}' } },
    { type: "response.completed", response: { status: "completed", usage: { input_tokens: 9, output_tokens: 5, output_tokens_details: { reasoning_tokens: 1 } } } },
  ];
  const model = createOpenAIResponsesModel({
    provider: "openai", modelId: "gpt-6.2-astra", baseURL: "https://api.openai.com/v1", apiKey: "secret",
    fetch: async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }),
  });
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }], tools: [tool], reasoning: "medium" });
  const parts: SdkStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  const reasoning = parts.filter((part: any) => part.type === "reasoning-delta").map((part: any) => part.delta).join("");
  assert.equal(reasoning, "Think ");
  const text = parts.filter((part: any) => part.type === "text-delta").map((part: any) => part.delta).join("");
  assert.equal(text, "Calling ");
  const start = parts.find((part: any) => part.type === "tool-input-start") as any;
  assert.equal(start.id, "call_7");
  assert.equal(start.toolName, "lookup");
  const args = parts.filter((part: any) => part.type === "tool-input-delta").map((part: any) => part.delta).join("");
  assert.equal(args, '{"q":"x"}');
  const call = parts.find((part: any) => part.type === "tool-call") as any;
  assert.equal(call.toolCallId, "call_7");
  assert.deepEqual(call.input, { q: "x" });
  const finish = parts.find((part: any) => part.type === "finish") as any;
  assert.equal(finish.finishReason.unified, "tool-calls");
  assert.equal(finish.usage.inputTokens.total, 9);
  assert.equal(finish.usage.outputTokens.reasoning, 1);
});

test("responses stream surfaces a failed response envelope", async () => {
  const model = createOpenAIResponsesModel({
    provider: "openai", modelId: "gpt-6.2-astra", baseURL: "https://api.openai.com/v1", apiKey: "secret",
    fetch: async () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error: { message: "model overloaded" } } })}\n\n`, { headers: { "content-type": "text/event-stream" } }),
  });
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] });
  await assert.rejects(async () => { for await (const _part of stream) { /* consume */ } }, /model overloaded/);
});

test("the OpenAI model routes tool turns on reasoning models to responses", async () => {
  const urls: string[] = [];
  const respond = async (input: any) => {
    urls.push(String(input));
    return Response.json({
      id: "resp_3", model: "gpt-6.2-astra", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 2, output_tokens: 1 },
    });
  };
  for (const [modelId, tools] of [["gpt-6.2-astra", [tool]], ["gpt-6.2-astra", undefined], ["gpt-4o", [tool]]] as const) {
    const model = createOpenAIModel({
      provider: "openai", modelId, baseURL: "https://api.openai.com/v1", apiKey: "secret", fetch: respond as typeof fetch,
    });
    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      ...(tools ? { tools: [...tools] } : {}),
    });
  }
  assert.deepEqual(urls, [
    "https://api.openai.com/v1/responses",
    "https://api.openai.com/v1/chat/completions",
    "https://api.openai.com/v1/chat/completions",
  ]);
});
