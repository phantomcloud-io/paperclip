import { describe, expect, it } from "vitest";
import {
  modelProviderStreamProtocol,
  modelProviderSupportsChatStream,
} from "@paperclipai/shared";

describe("model provider stream protocol", () => {
  it("maps built-in providers to stream protocols", () => {
    expect(modelProviderStreamProtocol("anthropic")).toBe("anthropic_messages");
    expect(modelProviderStreamProtocol("openai")).toBe("openai_chat_completions");
    expect(modelProviderStreamProtocol("bedrock")).toBe("bedrock_converse");
  });

  it("treats unknown and legacy providers as unsupported", () => {
    expect(modelProviderStreamProtocol("cursor")).toBeNull();
    expect(modelProviderSupportsChatStream("cursor")).toBe(false);
    expect(modelProviderSupportsChatStream("unknown-vendor")).toBe(false);
  });
});
