import { describe, expect, it } from "vitest";
import { splitConversationAndSystem, type LlmChatMessage } from "./board-chat-llm-stream.js";

// splitConversationAndSystem is the fold seam used by the Bedrock/Anthropic
// direct paths and (via re-use) the Phantom forwarder: system-role messages must
// leave the conversation array and surface as out-of-band system instructions,
// never dropped and never turned into a user/assistant turn.
describe("splitConversationAndSystem", () => {
  it("pulls a trailing system directive out of the conversation into systemExtras", () => {
    const messages: LlmChatMessage[] = [
      { role: "assistant", content: "Hello." },
      { role: "user", content: "[Ben]: plan the launch" },
      { role: "system", content: "TURN-DIRECTIVE: apply the approved guidance" },
    ];
    const { conversation, systemExtras } = splitConversationAndSystem(messages);

    expect(conversation).toEqual([
      { role: "assistant", content: "Hello." },
      { role: "user", content: "[Ben]: plan the launch" },
    ]);
    // The conversation type itself excludes "system" (compile-time guarantee).
    expect(systemExtras).toEqual(["TURN-DIRECTIVE: apply the approved guidance"]);
  });

  it("preserves user/assistant ordering and never invents a user turn from a system message", () => {
    const messages: LlmChatMessage[] = [
      { role: "system", content: "S1" },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "system", content: "S2" },
    ];
    const { conversation, systemExtras } = splitConversationAndSystem(messages);
    expect(conversation).toEqual([
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
    ]);
    expect(systemExtras).toEqual(["S1", "S2"]);
  });

  it("is a no-op partition when there is no system message (existing behavior unchanged)", () => {
    const messages: LlmChatMessage[] = [
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
    ];
    const { conversation, systemExtras } = splitConversationAndSystem(messages);
    expect(conversation).toEqual(messages);
    expect(systemExtras).toEqual([]);
  });
});
