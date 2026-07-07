export type RoomMessageAttachmentRecord = {
  assetId: string;
  originalFilename: string | null;
  contentType: string;
  byteSize: number;
  contentPath: string;
};

export const MAX_ROOM_MESSAGE_ATTACHMENTS = 5;

export function readRoomMessageAttachments(
  metadata: Record<string, unknown> | null | undefined,
): RoomMessageAttachmentRecord[] {
  if (!metadata || !Array.isArray(metadata.attachments)) return [];
  const rows: RoomMessageAttachmentRecord[] = [];
  for (const entry of metadata.attachments) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Partial<RoomMessageAttachmentRecord>;
    if (typeof row.assetId !== "string" || typeof row.contentPath !== "string") continue;
    rows.push({
      assetId: row.assetId,
      originalFilename: typeof row.originalFilename === "string" ? row.originalFilename : null,
      contentType: typeof row.contentType === "string" ? row.contentType : "application/octet-stream",
      byteSize: typeof row.byteSize === "number" ? row.byteSize : 0,
      contentPath: row.contentPath,
    });
  }
  return rows;
}
