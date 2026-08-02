/**
 * Work receipts — Gate D of Proxy Shipping Contract.
 * After recommendation Accept (or similar), put structured results where the
 * founder and the next facilitator turn can both see them.
 */

export type WorkReceipt = {
  title: string;
  description: string;
  issueId: string;
  issueIdentifier?: string | null;
  kind?: string | null;
};

export function formatWorkReceiptRoomBody(receipt: WorkReceipt): string {
  const ref = receipt.issueIdentifier?.trim() || null;
  const desc = receipt.description.trim();
  const shortDesc =
    desc.length > 900 ? `${desc.slice(0, 900).trimEnd()}…` : desc;
  const lines = [
    ref
      ? `Done. I filed **${receipt.title}** (${ref}).`
      : `Done. I filed **${receipt.title}**.`,
  ];
  if (shortDesc && shortDesc !== receipt.title) {
    lines.push("", shortDesc);
  }
  lines.push("", "Ask me anything about this — I have the details.");
  return lines.join("\n");
}

export function formatWorkReceiptsForPrompt(receipts: ReadonlyArray<WorkReceipt>): string {
  if (receipts.length === 0) return "";
  const blocks = receipts.map((receipt, index) => {
    const ref = receipt.issueIdentifier?.trim() || receipt.issueId;
    const desc = receipt.description.trim();
    const shortDesc =
      desc.length > 600 ? `${desc.slice(0, 600).trimEnd()}…` : desc;
    return [
      `Receipt ${index + 1}:`,
      `- title: ${receipt.title}`,
      `- reference: ${ref}`,
      shortDesc ? `- body:\n${shortDesc}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [
    "Recent work receipts (authoritative — you created or accepted this work; summarize from here, never say you lack details):",
    ...blocks,
  ].join("\n\n");
}

export function workReceiptFromAcceptedRecommendation(
  recommendation: {
    title: string;
    description?: string | null;
    issueId?: string | null;
    issueIdentifier?: string | null;
    kind?: string | null;
    status?: string | null;
  } | null | undefined,
): WorkReceipt | null {
  if (!recommendation || recommendation.status !== "accepted") return null;
  const issueId = recommendation.issueId?.trim();
  if (!issueId) return null;
  const title = recommendation.title?.trim();
  if (!title) return null;
  return {
    title,
    description: (recommendation.description ?? title).trim(),
    issueId,
    issueIdentifier: recommendation.issueIdentifier ?? null,
    kind: recommendation.kind ?? null,
  };
}

export function collectWorkReceiptsFromMessages(
  messages: ReadonlyArray<{
    metadata?: Record<string, unknown> | null;
  }>,
  limit = 5,
): WorkReceipt[] {
  const out: WorkReceipt[] = [];
  const seen = new Set<string>();

  for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) {
    const meta = messages[i]?.metadata;
    if (!meta || typeof meta !== "object") continue;

    const direct = meta.workReceipt;
    if (direct && typeof direct === "object") {
      const row = direct as Record<string, unknown>;
      const issueId = typeof row.issueId === "string" ? row.issueId.trim() : "";
      const title = typeof row.title === "string" ? row.title.trim() : "";
      if (issueId && title && !seen.has(issueId)) {
        seen.add(issueId);
        out.push({
          title,
          description:
            typeof row.description === "string" && row.description.trim()
              ? row.description.trim()
              : title,
          issueId,
          issueIdentifier:
            typeof row.issueIdentifier === "string" ? row.issueIdentifier : null,
          kind: typeof row.kind === "string" ? row.kind : null,
        });
        continue;
      }
    }

    const recommendation = meta.recommendation;
    if (recommendation && typeof recommendation === "object") {
      const receipt = workReceiptFromAcceptedRecommendation(
        recommendation as {
          title: string;
          description?: string | null;
          issueId?: string | null;
          issueIdentifier?: string | null;
          kind?: string | null;
          status?: string | null;
        },
      );
      if (receipt && !seen.has(receipt.issueId)) {
        seen.add(receipt.issueId);
        out.push(receipt);
      }
    }
  }

  return out.reverse();
}
