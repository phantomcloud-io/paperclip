import { describe, expect, it } from "vitest";
import { readRoomMessageAttachments } from "./conference-room-attachments.js";

describe("conference-room-attachments", () => {
  it("reads attachment records from message metadata", () => {
    const rows = readRoomMessageAttachments({
      attachments: [
        {
          assetId: "asset-1",
          originalFilename: "plan.pdf",
          contentType: "application/pdf",
          byteSize: 2048,
          contentPath: "/api/assets/asset-1/content",
        },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.originalFilename).toBe("plan.pdf");
  });
});
