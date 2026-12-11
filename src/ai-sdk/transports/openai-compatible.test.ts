import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAICompatibleModel } from "./openai-compatible.js";
import type { SdkStreamPart } from "../model.js";

test("compatible generate translates messages, controls and provider usage", async () => {
  let request: { url: string; headers: Headers; body: any } | undefined;
  const model = createOpenAICompatibleModel({
    provider: "deepseek",
    modelId: "deepseek-chat",
    baseURL: "https://api.deepseek.com",
    apiKey: "secret",
    fetch: async (input, init) => {
      request = { url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
      return Response.json({
        id: "chat_1", object: "chat.completion", created: 1_700_000_000, model: "deepseek-chat",
        choices: [{ index: 0, finish_reason: "tool_calls", message: {
          role: "assistant", content: "Checking",
          reasoning_content: "I should look",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
        } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } },
      });
    },
  });
  const result = await model.doGenerate({
    prompt: [
      { role: "system", content: "Be nice" },
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "earlier thought" }], },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_0", toolName: "lookup", input: { q: "old" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_0", toolName: "lookup", output: { type: "text", value: "old result" } }] },
    ],
    tools: [{ type: "function", name: "lookup", description: "Look up", inputSchema: { type: "object" }, strict: true }],
    toolChoice: { type: "tool", toolName: "lookup" },
    responseFormat: { type: "json" },
    reasoning: "low",
    maxOutputTokens: 64,
    temperature: 0.2,
  });
  assert.ok(request);
  assert.equal(request.url, "https://api.deepseek.com/chat/completions");
  assert.equal(request.headers.get("authorization"), "Bearer secret");
  assert.equal(request.body.model, "deepseek-chat");
  assert.equal(request.body.max_tokens, 64);
  assert.equal(request.body.temperature, 0.2);
  assert.equal(request.body.reasoning_effort, "low");
  assert.deepEqual(request.body.response_format, { type: "json_object" });
  assert.equal(request.body.tool_choice.function.name, "lookup");
  assert.equal(request.body.tools[0].function.strict, true);
  assert.equal(request.body.messages[0].content, "Be nice");
  assert.equal(request.body.messages[1].content, "Hi");
  assert.equal(request.body.messages[2].reasoning_content, "earlier thought");
  assert.equal(request.body.messages[3].tool_calls[0].function.arguments, '{"q":"old"}');
  assert.equal(request.body.messages[4].role, "tool");
  assert.equal(request.body.messages[4].tool_call_id, "call_0");
  assert.deepEqual(result.content.map((part) => part.type), ["text", "reasoning", "tool-call"]);
  assert.deepEqual((result.content[2] as any).input, { q: "x" });
  assert.equal(result.finishReason.unified, "tool-calls");
  assert.equal(result.usage.inputTokens.total, 10);
  assert.equal(result.usage.inputTokens.cacheRead, 3);
  assert.equal(result.usage.outputTokens.reasoning, 2);
  assert.equal(result.usage.outputTokens.text, 2);
});

test("compatible generate surfaces provider failures with the upstream envelope", async () => {
  const model = createOpenAICompatibleModel({
    provider: "groq", modelId: "test", baseURL: "https://api.groq.com/openai/v1", apiKey: "secret",
    fetch: async () => Response.json({ error: { message: "Rate limit reached", type: "rate_limit_error" } }, { status: 429 }),
  });
  await assert.rejects(
    () => model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] }),
    (error: any) => error.statusCode === 429 && error.message === "Rate limit reached" && /rate_limit_error/.test(error.responseBody),
  );
});

test("compatible stream forwards reasoning, text and incrementally assembled tool calls", async () => {
  let body: any;
  const chunks = [
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "let me " }, finish_reason: null }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: { reasoning_content: "think" }, finish_reason: null }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: { content: "Calling " }, finish_reason: null }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "lookup", arguments: "" } }] }, finish_reason: null }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] }, finish_reason: null }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: null }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "deepseek-chat", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, completion_tokens_details: { reasoning_tokens: 1 } } },
  ];
  const model = createOpenAICompatibleModel({
    provider: "deepseek", modelId: "deepseek-chat", baseURL: "https://api.deepseek.com", apiKey: "secret",
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] });
  const parts: SdkStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  const reasoning = parts.filter((part) => part.type === "reasoning-delta").map((part: any) => part.delta).join("");
  assert.equal(reasoning, "let me think");
  const text = parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta).join("");
  assert.equal(text, "Calling ");
  const toolStart = parts.find((part: any) => part.type === "tool-input-start") as any;
  assert.equal(toolStart.id, "call_9");
  assert.equal(toolStart.toolName, "lookup");
  const args = parts.filter((part) => part.type === "tool-input-delta").map((part: any) => part.delta).join("");
  assert.equal(args, '{"q":"x"}');
  const toolCall = parts.find((part: any) => part.type === "tool-call") as any;
  assert.deepEqual(toolCall.input, { q: "x" });
  const finish = parts.find((part) => part.type === "finish") as any;
  assert.equal(finish.finishReason.unified, "tool-calls");
  assert.equal(finish.usage.inputTokens.total, 7);
  assert.equal(finish.usage.outputTokens.reasoning, 1);
});

test("compatible stream buffers tool arguments that arrive before the tool name", async () => {
  const chunks = [
    { object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":"early"}' } }] }, finish_reason: null }] },
    { object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_early", function: { name: "lookup" } }] }, finish_reason: "tool_calls" }] },
  ];
  const model = createOpenAICompatibleModel({
    provider: "test", modelId: "test", baseURL: "https://example.test/v1", apiKey: "k",
    fetch: async () => new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"),
  });
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] });
  const parts: any[] = [];
  for await (const part of stream) parts.push(part);
  assert.ok(parts.findIndex((part) => part.type === "tool-input-start") < parts.findIndex((part) => part.type === "tool-input-delta"));
  const toolCall = parts.find((part) => part.type === "tool-call");
  assert.deepEqual(toolCall.input, { q: "early" });
});

test("compatible stream maps an error payload to a provider error", async () => {
  const model = createOpenAICompatibleModel({
    provider: "test", modelId: "test", baseURL: "https://example.test/v1", apiKey: "k",
    fetch: async () => new Response(`data: ${JSON.stringify({ error: { message: "context length exceeded" } })}\n\n`),
  });
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] });
  await assert.rejects(async () => { for await (const _part of stream) { /* consume */ } }, /context length exceeded/);
});

test("compatible cache measurements distinguish absent, invalid and explicit zero", async () => {
  for (const cached of [undefined, null, "0", 0, 3]) {
    const model = createOpenAICompatibleModel({
      provider: "fixture", modelId: "model", baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
      fetch: async () => Response.json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2,
          ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) },
      }),
    });
    const result = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "source" }] }] });
    const expected = typeof cached === "number" ? cached : undefined;
    assert.equal(result.usage.inputTokens.cacheRead, expected);
    assert.equal(result.usage.inputTokens.noCache, expected === undefined ? undefined : 10 - expected);
    assert.equal(result.usage.inputTokens.total, 10);
  }
});

test("compatible chat never sends the unsupported minimal effort to GPT models", async () => {
  const sent: string[] = [];
  for (const [modelId, reasoning] of [["gpt-6.1-terra", "minimal"], ["deepseek-chat", "minimal"]] as const) {
    const model = createOpenAICompatibleModel({
      provider: "fixture", modelId, baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
      fetch: async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)).reasoning_effort);
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      },
    });
    await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }], reasoning });
  }
  assert.deepEqual(sent, ["low", "minimal"]);
});

test("compatible chat sends completion bounds under the parameter the model certifies", async () => {
  const cases = [
    { provider: "openai", modelId: "gpt-6.2-astra", expected: "max_completion_tokens" },
    { provider: "azure-foundry", modelId: "gpt-4.1", expected: "max_completion_tokens" },
    { provider: "openrouter", modelId: "openai/gpt-6.2-astra", expected: "max_completion_tokens" },
    { provider: "deepseek", modelId: "deepseek-chat", expected: "max_tokens" },
    { provider: "groq", modelId: "llama-3.3-70b", expected: "max_tokens" },
  ] as const;
  for (const { provider, modelId, expected } of cases) {
    let body: any;
    const model = createOpenAICompatibleModel({
      provider, modelId, baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      },
    });
    await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }], maxOutputTokens: 32 });
    assert.equal(body[expected], 32, `${provider}/${modelId} sends ${expected}`);
    assert.equal(body[expected === "max_tokens" ? "max_completion_tokens" : "max_tokens"], undefined);
  }
});

test("compatible chat retries once with max_completion_tokens when the upstream rejects max_tokens", async () => {
  const bodies: any[] = [];
  const model = createOpenAICompatibleModel({
    provider: "fixture", modelId: "routed-openai-model", baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.max_tokens !== undefined) {
        return Response.json({ error: {
          message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          type: "invalid_request_error", param: "max_tokens", code: "unsupported_parameter",
        } }, { status: 400 });
      }
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    },
  });
  const result = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }], maxOutputTokens: 16 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].max_tokens, 16);
  assert.equal(bodies[1].max_tokens, undefined);
  assert.equal(bodies[1].max_completion_tokens, 16);
  assert.equal((result.content[0] as any).text, "ok");
});

test("compatible chat does not retry an unrelated provider rejection", async () => {
  const bodies: any[] = [];
  const model = createOpenAICompatibleModel({
    provider: "fixture", modelId: "routed-openai-model", baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: "Invalid request: unknown field 'n'" } }, { status: 400 });
    },
  });
  await assert.rejects(
    () => model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }], maxOutputTokens: 16 }),
    /unknown field 'n'/,
  );
  assert.equal(bodies.length, 1);
});

test("compatible chat drops reasoning effort when function tools go to an OpenAI reasoning model", async () => {
  const tool = { type: "function" as const, name: "lookup", inputSchema: { type: "object" } };
  const cases = [
    { provider: "openai", modelId: "gpt-6.2-astra", tools: [tool], reasoning: "high", expected: undefined },
    { provider: "openrouter", modelId: "openai/o3-mini", tools: [tool], reasoning: "high", expected: undefined },
    { provider: "openai", modelId: "gpt-6.2-astra", tools: undefined, reasoning: "high", expected: "high" },
    { provider: "openai", modelId: "gpt-4o", tools: [tool], reasoning: "high", expected: "high" },
    { provider: "deepseek", modelId: "deepseek-chat", tools: [tool], reasoning: "high", expected: "high" },
  ] as const;
  for (const { provider, modelId, tools, reasoning, expected } of cases) {
    let body: any;
    const model = createOpenAICompatibleModel({
      provider, modelId, baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      },
    });
    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      ...(tools ? { tools: [...tools] } : {}),
      reasoning,
    });
    assert.equal(body.reasoning_effort, expected, `${provider}/${modelId} reasoning_effort`);
    assert.equal(body.tools?.length ?? 0, tools?.length ?? 0);
  }
});

test("compatible chat retries with reasoning_effort none when the upstream refuses tools plus effort", async () => {
  const bodies: any[] = [];
  const model = createOpenAICompatibleModel({
    provider: "fixture", modelId: "routed-reasoning-model", baseURL: "https://fixture.invalid/v1", apiKey: "fixture",
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.tools && body.reasoning_effort !== "none") {
        return Response.json({ error: {
          message: "Function tools with reasoning_effort are not supported for routed-reasoning-model in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
          type: "invalid_request_error", param: "reasoning_effort", code: "upstream_error",
        } }, { status: 400 });
      }
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    },
  });
  const result = await model.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    reasoning: "medium",
  });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, "medium");
  assert.equal(bodies[1].reasoning_effort, "none");
  assert.equal(bodies[1].tools.length, 1);
  assert.equal((result.content[0] as any).text, "ok");
});
