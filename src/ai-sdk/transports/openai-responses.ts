/**
 * OpenAI's Responses API transport.
 *
 * The chat-completions endpoint refuses function tools together with
 * reasoning on OpenAI's reasoning families (`Function tools with
 * reasoning_effort are not supported ... use /v1/responses`), and the model's
 * default effort ("none") is itself rejected there. A tool-using turn on those
 * models therefore only works over /v1/responses, so the hybrid OpenAI model
 * picks this transport whenever tools are present.
 */
import type {
  SdkAssistantPart,
  SdkCallOptions,
  SdkFinishReason,
  SdkGenerateResult,
  SdkModel,
  SdkPrompt,
  SdkStreamPart,
  SdkUsage,
} from "../model.js";
import { SdkProviderError, unknownUsage } from "../model.js";
import { optionalUsageToken, parseToolInput, sseData, throwResponseError } from "../transport-utils.js";
import { clampReasoningEffort } from "../../responses/helpers.js";
import { createOpenAICompatibleModel, isOpenAIReasoningModel, type OpenAICompatibleConfig } from "./openai-compatible.js";

export type OpenAIResponsesConfig = {
  provider: string;
  modelId: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
};

export function createOpenAIResponsesModel(config: OpenAIResponsesConfig): SdkModel {
  const fetchImpl = config.fetch ?? fetch;
  const url = `${config.baseURL.replace(/\/+$/, "")}/responses`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    ...config.headers,
  };
  const post = (options: SdkCallOptions, stream: boolean) => fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal: options.abortSignal,
    headers,
    body: JSON.stringify(responseRequestBody(config, options, stream)),
  });

  const doGenerate = async (options: SdkCallOptions): Promise<SdkGenerateResult> => {
    const response = await post(options, false);
    if (!response.ok) await throwResponseError(response);
    const payload: any = await response.json();
    return responseResult(payload);
  };

  const doStream = async (options: SdkCallOptions): Promise<{ stream: ReadableStream<SdkStreamPart> }> => {
    const response = await post(options, true);
    if (!response.ok) await throwResponseError(response);
    if (!response.body) throw new SdkProviderError("Provider returned an empty stream", { statusCode: response.status });

    const calls = new Map<string, { id: string; name: string }>();
    const stream = new ReadableStream<SdkStreamPart>({
      async start(controller) {
        const emit = (part: SdkStreamPart) => controller.enqueue(part);
        let started = false, textStarted = false, reasoningStarted = false, finished = false;
        const endText = () => { if (textStarted) { textStarted = false; emit({ type: "text-end", id: "txt-0" }); } };
        const endReasoning = () => { if (reasoningStarted) { reasoningStarted = false; emit({ type: "reasoning-end", id: "reasoning-0" }); } };
        try {
          emit({ type: "stream-start", warnings: [] });
          for await (const payload of sseData<Record<string, any>>(response.body!)) {
            if (payload === "[DONE]") break;
            if (payload?.type === "error" || payload?.type === "response.failed") {
              throw new SdkProviderError(
                typeof payload?.error?.message === "string" ? payload.error.message
                  : typeof payload?.response?.error?.message === "string" ? payload.response.error.message
                  : "Provider stream failed",
                { statusCode: 502, data: payload },
              );
            }
            if (!started && payload?.response) {
              started = true;
              emit({
                type: "response-metadata",
                id: typeof payload.response.id === "string" ? payload.response.id : undefined,
                modelId: typeof payload.response.model === "string" ? payload.response.model : undefined,
                ...(typeof payload.response.created_at === "number" ? { timestamp: new Date(payload.response.created_at * 1_000) } : {}),
              });
            }
            if (payload?.type === "response.output_text.delta" && typeof payload.delta === "string" && payload.delta) {
              if (!textStarted) { textStarted = true; emit({ type: "text-start", id: "txt-0" }); }
              emit({ type: "text-delta", id: "txt-0", delta: payload.delta });
              continue;
            }
            if ((payload?.type === "response.reasoning_summary_text.delta" || payload?.type === "response.reasoning_text.delta")
              && typeof payload.delta === "string" && payload.delta) {
              if (!reasoningStarted) { reasoningStarted = true; emit({ type: "reasoning-start", id: "reasoning-0" }); }
              emit({ type: "reasoning-delta", id: "reasoning-0", delta: payload.delta });
              continue;
            }
            if (payload?.type === "response.output_item.added" && payload.item?.type === "function_call") {
              endText(); endReasoning();
              const itemId = typeof payload.item.id === "string" ? payload.item.id : `item_${calls.size}`;
              const id = typeof payload.item.call_id === "string" && payload.item.call_id ? payload.item.call_id : itemId;
              calls.set(itemId, { id, name: String(payload.item.name ?? "") });
              emit({ type: "tool-input-start", id, toolName: String(payload.item.name ?? "") });
              continue;
            }
            if (payload?.type === "response.function_call_arguments.delta" && typeof payload.delta === "string" && payload.delta) {
              const call = calls.get(String(payload.item_id ?? ""));
              if (call) emit({ type: "tool-input-delta", id: call.id, delta: payload.delta });
              continue;
            }
            if (payload?.type === "response.output_item.done" && payload.item?.type === "function_call") {
              const itemId = typeof payload.item.id === "string" ? payload.item.id : "";
              const call = calls.get(itemId) ?? {
                id: typeof payload.item.call_id === "string" && payload.item.call_id ? payload.item.call_id : itemId,
                name: String(payload.item.name ?? ""),
              };
              calls.set(itemId, call);
              emit({ type: "tool-input-end", id: call.id });
              emit({
                type: "tool-call",
                toolCallId: call.id,
                toolName: call.name,
                input: parseToolInput(String(payload.item.arguments ?? "")),
              });
              continue;
            }
            if (payload?.type === "response.completed" || payload?.type === "response.incomplete") {
              endText(); endReasoning();
              finished = true;
              emit({ type: "finish", usage: responseUsage(payload.response), finishReason: responseFinishReason(payload.response, calls.size > 0) });
              continue;
            }
          }
          if (!finished) {
            endText(); endReasoning();
            emit({ type: "finish", usage: unknownUsage(), finishReason: { unified: calls.size ? "tool-calls" : "stop" } });
          }
        } catch (error) {
          controller.error(error);
        } finally {
          controller.close();
        }
      },
      async cancel() {
        await response.body?.cancel().catch(() => undefined);
      },
    });
    return { stream };
  };

  return { specificationVersion: "v4", provider: config.provider, modelId: config.modelId, supportedUrls: {}, doGenerate, doStream };
}

/**
 * OpenAI answers plain chat-completions turns; a tool-using turn on one of its
 * reasoning families can only be served over /v1/responses. Pick per request,
 * so ordinary turns keep the chat path and no client has to know the rule.
 */
export function createOpenAIModel(config: OpenAICompatibleConfig): SdkModel {
  const chat = createOpenAICompatibleModel(config);
  const responses = createOpenAIResponsesModel({
    provider: config.provider,
    modelId: config.modelId,
    baseURL: config.baseURL,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.headers ? { headers: config.headers } : {}),
    ...(config.fetch ? { fetch: config.fetch } : {}),
  });
  const pick = (options: SdkCallOptions) =>
    isOpenAIReasoningModel(config.modelId) && Boolean(options.tools?.length) ? responses : chat;
  return {
    specificationVersion: "v4",
    provider: config.provider,
    modelId: config.modelId,
    supportedUrls: {},
    doGenerate: (options) => pick(options).doGenerate(options),
    doStream: (options) => pick(options).doStream(options),
  };
}

/** Responses `input` is an item list, so system text becomes `instructions`. */
function toResponsesInput(prompt: SdkPrompt): { instructions?: string; input: any[] } {
  const instructions: string[] = [];
  const input: any[] = [];
  for (const message of prompt) {
    if (message.role === "system") { instructions.push(message.content); continue; }
    if (message.role === "user") {
      const content = message.content.map((part) => part.type === "text"
        ? { type: "input_text", text: part.text }
        : {
            type: "input_image",
            image_url: part.data.type === "url" ? part.data.url.toString() : `data:${part.mediaType};base64,${part.data.data}`,
          });
      input.push({ type: "message", role: "user", content });
      continue;
    }
    if (message.role === "assistant") {
      const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
      if (text) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      for (const part of message.content) {
        if (part.type !== "tool-call") continue;
        input.push({ type: "function_call", call_id: part.toolCallId, name: part.toolName, arguments: JSON.stringify(part.input ?? {}) });
      }
      continue;
    }
    for (const result of message.content) {
      input.push({ type: "function_call_output", call_id: result.toolCallId, output: result.output.value });
    }
  }
  return { ...(instructions.length ? { instructions: instructions.join("\n\n") } : {}), input };
}

export function responseRequestBody(config: OpenAIResponsesConfig, options: SdkCallOptions, stream: boolean): Record<string, unknown> {
  const { instructions, input } = toResponsesInput(options.prompt);
  const body: Record<string, unknown> = { model: config.modelId, input };
  if (instructions !== undefined) body.instructions = instructions;
  if (stream) body.stream = true;
  if (options.maxOutputTokens !== undefined) body.max_output_tokens = options.maxOutputTokens;
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.topP !== undefined) body.top_p = options.topP;
  // Tools and an explicit effort are allowed here: this is the endpoint the
  // chat-completions refusal points at.
  if (options.reasoning !== undefined && options.reasoning !== "provider-default") {
    body.reasoning = { effort: clampReasoningEffort(config.modelId, options.reasoning) };
  }
  if (options.tools?.length) {
    body.tools = options.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      parameters: tool.inputSchema,
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    }));
  }
  if (options.toolChoice !== undefined) {
    body.tool_choice = options.toolChoice.type === "tool"
      ? { type: "function", name: options.toolChoice.toolName }
      : options.toolChoice.type;
  }
  if (options.responseFormat !== undefined && options.responseFormat.type !== "text") {
    body.text = {
      format: options.responseFormat.schema
        ? {
            type: "json_schema",
            name: options.responseFormat.name ?? "answer",
            ...(options.responseFormat.description !== undefined ? { description: options.responseFormat.description } : {}),
            schema: options.responseFormat.schema,
          }
        : { type: "json_object" },
    };
  }
  return body;
}

function responseUsage(payload: any): SdkUsage {
  const usage = payload?.usage;
  if (usage == null || typeof usage !== "object") return unknownUsage();
  const inputTokens = optionalUsageToken(usage.input_tokens);
  const outputTokens = optionalUsageToken(usage.output_tokens);
  const cacheRead = optionalUsageToken(usage.input_tokens_details?.cached_tokens);
  const reasoning = optionalUsageToken(usage.output_tokens_details?.reasoning_tokens);
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens !== undefined && cacheRead !== undefined ? inputTokens - cacheRead : undefined,
      cacheRead,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens !== undefined && reasoning !== undefined ? Math.max(0, outputTokens - reasoning) : undefined,
      reasoning,
    },
    raw: usage,
  };
}

function responseFinishReason(payload: any, hasToolCalls: boolean): SdkFinishReason {
  if (hasToolCalls) return { unified: "tool-calls", raw: payload?.status };
  const incomplete = payload?.incomplete_details?.reason;
  if (payload?.status === "incomplete") {
    return incomplete === "content_filter" ? { unified: "content-filter", raw: incomplete } : { unified: "length", raw: incomplete };
  }
  if (payload?.status === "failed") return { unified: "error", raw: "failed" };
  return { unified: "stop", raw: payload?.status };
}

export function responseResult(payload: any): SdkGenerateResult {
  const content: SdkAssistantPart[] = [];
  for (const item of payload?.output ?? []) {
    if (item?.type === "message") {
      for (const part of item.content ?? []) {
        if (part?.type === "output_text" && typeof part.text === "string" && part.text) content.push({ type: "text", text: part.text });
        else if (part?.type === "refusal" && typeof part.refusal === "string" && part.refusal) content.push({ type: "text", text: part.refusal });
      }
      continue;
    }
    if (item?.type === "reasoning") {
      const text = (item.summary ?? []).map((entry: any) => entry?.text).filter((entry: any) => typeof entry === "string").join("");
      if (text) content.push({ type: "reasoning", text });
      continue;
    }
    if (item?.type === "function_call") {
      content.push({
        type: "tool-call",
        toolCallId: typeof item.call_id === "string" && item.call_id ? item.call_id : String(item.id ?? ""),
        toolName: String(item.name ?? ""),
        input: parseToolInput(String(item.arguments ?? "")),
      });
    }
  }
  const hasToolCalls = content.some((part) => part.type === "tool-call");
  return {
    content,
    finishReason: responseFinishReason(payload, hasToolCalls),
    usage: responseUsage(payload),
    warnings: [],
    response: {
      id: typeof payload?.id === "string" ? payload.id : undefined,
      modelId: typeof payload?.model === "string" ? payload.model : undefined,
      ...(typeof payload?.created_at === "number" ? { timestamp: new Date(payload.created_at * 1_000) } : {}),
    },
  };
}
