import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  type ConverseStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import type { BedrockModelProviderSecret, ModelProviderId } from "@paperclipai/shared";
import { modelProviderStreamProtocol } from "@paperclipai/shared";

export type LlmChatMessage = {
  // "system" carries an ephemeral, non-user instruction appended at the final
  // inference boundary (never persisted). Only the OpenAI-compatible wire format
  // accepts a system role inline in the messages array; every path that speaks a
  // format without an inline system role (Bedrock Converse and Anthropic Messages
  // here, plus the Phantom forwarder in stream-via-phantom.ts for anthropic)
  // folds it into that transport's dedicated top-level `system` field instead,
  // so it is never dropped and never re-attributed to the user.
  role: "user" | "assistant" | "system";
  content: string;
};

/**
 * Partition a chat payload into conversation turns (user/assistant) and any
 * out-of-band system instructions. Transports whose wire format has no inline
 * system role (Bedrock Converse, Anthropic Messages) carry instructions in a
 * dedicated top-level `system` field, so a system-role message is folded there
 * rather than dropped or misattributed to the user. Behaviour is unchanged for
 * payloads without a system message (systemExtras stays empty). Exported so the
 * Phantom forwarder can apply the identical fold before crossing the service
 * boundary.
 */
export function splitConversationAndSystem(messages: LlmChatMessage[]): {
  conversation: Array<{ role: "user" | "assistant"; content: string }>;
  systemExtras: string[];
} {
  const conversation: Array<{ role: "user" | "assistant"; content: string }> = [];
  const systemExtras: string[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      systemExtras.push(message.content);
    } else {
      conversation.push({ role: message.role, content: message.content });
    }
  }
  return { conversation, systemExtras };
}

export type StreamBoardChatLlmInput = {
  provider: ModelProviderId;
  model: string;
  systemPrompt: string;
  messages: LlmChatMessage[];
  signal?: AbortSignal;
  onChunk: (text: string) => void;
  apiKey?: string;
  apiBaseUrl?: string;
  bedrock?: BedrockModelProviderSecret & { region: string };
};

export async function streamBoardChatLlm(input: StreamBoardChatLlmInput): Promise<string> {
  switch (modelProviderStreamProtocol(input.provider)) {
    case "bedrock_converse":
      return streamBedrock(input);
    case "anthropic_messages":
      return streamAnthropic(input);
    case "openai_chat_completions":
      return streamOpenAiCompatible(input);
    default:
      throw new Error(`Model provider "${input.provider}" does not support chat streaming.`);
  }
}

async function streamBedrock(input: StreamBoardChatLlmInput): Promise<string> {
  if (!input.bedrock) {
    throw new Error("Bedrock credentials are not configured");
  }

  const client = new BedrockRuntimeClient({
    region: input.bedrock.region,
    credentials: {
      accessKeyId: input.bedrock.accessKeyId,
      secretAccessKey: input.bedrock.secretAccessKey,
    },
  });

  const { conversation, systemExtras } = splitConversationAndSystem(input.messages);
  const response = await client.send(
    new ConverseStreamCommand({
      modelId: input.model,
      system: [{ text: input.systemPrompt }, ...systemExtras.map((text) => ({ text }))],
      messages: conversation.map((message) => ({
        role: message.role,
        content: [{ text: message.content }],
      })),
      inferenceConfig: { maxTokens: 4096 },
    }),
    { abortSignal: input.signal },
  );

  let full = "";
  if (!response.stream) return full;

  for await (const event of response.stream as AsyncIterable<ConverseStreamOutput>) {
    if (input.signal?.aborted) break;
    const text = event.contentBlockDelta?.delta?.text;
    if (typeof text === "string" && text.length > 0) {
      full += text;
      input.onChunk(text);
    }
  }

  return full;
}

async function streamAnthropic(input: StreamBoardChatLlmInput): Promise<string> {
  const base = (input.apiBaseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const { conversation, systemExtras } = splitConversationAndSystem(input.messages);
  const response = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": input.apiKey ?? "",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: input.model,
      max_tokens: 4096,
      system: systemExtras.length
        ? [input.systemPrompt, ...systemExtras].join("\n\n")
        : input.systemPrompt,
      messages: conversation.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      stream: true,
    }),
    signal: input.signal,
  });

  if (!response.ok || !response.body) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Model provider API error (${response.status})${body ? `: ${body.slice(0, 300)}` : ""}`,
    );
  }

  return readSseTextStream(response.body, input.signal, (payload) => {
    if (payload.type === "content_block_delta" && payload.delta?.type === "text_delta") {
      const text = payload.delta.text;
      if (typeof text === "string" && text.length > 0) {
        input.onChunk(text);
        return text;
      }
    }
    return "";
  });
}

async function streamOpenAiCompatible(input: StreamBoardChatLlmInput): Promise<string> {
  const base = (input.apiBaseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.apiKey ?? ""}`,
    },
    body: JSON.stringify({
      model: input.model,
      max_tokens: 4096,
      stream: true,
      messages: [
        { role: "system", content: input.systemPrompt },
        ...input.messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      ],
    }),
    signal: input.signal,
  });

  if (!response.ok || !response.body) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Model provider API error (${response.status})${body ? `: ${body.slice(0, 300)}` : ""}`,
    );
  }

  return readSseTextStream(response.body, input.signal, (payload) => {
    const text = payload.choices?.[0]?.delta?.content;
    if (typeof text === "string" && text.length > 0) {
      input.onChunk(text);
      return text;
    }
    return "";
  });
}

async function readSseTextStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  extract: (payload: any) => string,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const payload = JSON.parse(data);
        full += extract(payload);
      } catch {
        // ignore malformed chunks
      }
    }
    if (signal?.aborted) break;
  }

  return full;
}
