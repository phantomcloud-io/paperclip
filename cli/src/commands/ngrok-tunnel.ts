import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";

const NGROK_API = "http://127.0.0.1:4040/api/tunnels";

export type NgrokTunnel = {
  publicUrl: string;
  stop: () => void;
};

function resolveNgrokBinary(): string | null {
  try {
    const out = execFileSync("sh", ["-c", "command -v ngrok"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readPublicUrl(): Promise<string | null> {
  try {
    const res = await fetch(NGROK_API);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      tunnels?: Array<{ public_url?: string; proto?: string }>;
    };
    const https = data.tunnels?.find((t) => t.public_url?.startsWith("https://"));
    if (https?.public_url) return https.public_url.replace(/\/$/, "");
    const any = data.tunnels?.find((t) => t.public_url?.startsWith("http"));
    return any?.public_url?.replace(/\/$/, "") ?? null;
  } catch {
    return null;
  }
}

/**
 * Start `ngrok http <port>` and wait for a public HTTPS URL.
 * Sets nothing itself — caller should assign PAPERCLIP_PUBLIC_URL / webhook env.
 */
export async function startNgrokTunnel(port: number): Promise<NgrokTunnel> {
  const binary = resolveNgrokBinary();
  if (!binary) {
    throw new Error(
      "ngrok is not installed or not on PATH.\n" +
        "Install: https://ngrok.com/download\n" +
        "Then authenticate once: ngrok config add-authtoken <token>",
    );
  }

  // Reuse an existing ngrok agent if one is already exposing this port.
  const existing = await readPublicUrl();
  if (existing) {
    return {
      publicUrl: existing,
      stop: () => {
        /* leave pre-existing agent alone */
      },
    };
  }

  const child: ChildProcess = spawn(binary, ["http", String(port), "--log=stdout"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout?.on("data", () => {
    /* ngrok logs to stdout when --log=stdout */
  });

  const stop = () => {
    if (child.killed) return;
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  };

  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode != null) {
      throw new Error(
        `ngrok exited before becoming ready (code ${child.exitCode}).\n${stderr.trim() || "No stderr output."}`,
      );
    }
    const publicUrl = await readPublicUrl();
    if (publicUrl) {
      return { publicUrl, stop };
    }
    await sleep(250);
  }

  stop();
  throw new Error(
    `Timed out waiting for ngrok public URL on ${NGROK_API}.\n${stderr.trim() || "Is another ngrok agent using port 4040?"}`,
  );
}
