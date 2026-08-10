/**
 * MOCK upstream provider — a REAL `http.createServer` that records every request
 * it receives and returns a canned inference response.
 *
 * This is the ONLY mock in the composed harness's *network* topology: it stands
 * in for Anthropic/OpenAI's inference endpoint. It is a real listener reached
 * over real HTTP so the broker's `forward()` genuinely pins the resolved
 * credential onto the upstream `Authorization` header and genuinely relays a
 * response — the leak-audit can then confirm the credential appears ONLY on the
 * pinned upstream auth header (a sanctioned channel) and nowhere else.
 *
 * It records requests so the primary-flow spec can assert the pinned header
 * carried the resolved credential, and adversarial specs can assert NO upstream
 * call happened when resolution was denied (fail-closed).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedUpstreamRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  authorization: string | undefined;
  body: string;
}

export interface MockProviderUpstream {
  baseUrl: string;
  requests: RecordedUpstreamRequest[];
  /** Reset the recorded requests + response override between cases. */
  reset(): void;
  /** Force the next N responses to a status/body (e.g. 500/redirect) for error-path cases. */
  setNextResponse(response: { status: number; body?: unknown; headers?: Record<string, string> }): void;
  close(): Promise<void>;
}

export async function startMockProviderUpstream(): Promise<MockProviderUpstream> {
  const requests: RecordedUpstreamRequest[] = [];
  let nextResponse: { status: number; body?: unknown; headers?: Record<string, string> } | null = null;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        authorization: req.headers.authorization,
        body,
      });
      const override = nextResponse;
      nextResponse = null;
      if (override) {
        res.writeHead(override.status, { "content-type": "application/json", ...(override.headers ?? {}) });
        res.end(JSON.stringify(override.body ?? { ok: false }));
        return;
      }
      // Canned "inference" response — deliberately contains NO credential.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "mock-inference-1",
          model: "mock-provider/echo",
          content: [{ type: "text", text: "seam1 mock inference ok" }],
          usage: { input_tokens: 7, output_tokens: 3 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    reset() {
      requests.length = 0;
      nextResponse = null;
    },
    setNextResponse(response) {
      nextResponse = response;
    },
    close() {
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
