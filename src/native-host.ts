import { chmodSync, mkdirSync, unlinkSync } from "fs";
import { createServer, type Socket } from "net";
import { join } from "path";
import { BRIDGE_EXT_ID, getHeliumConfigDir, getRuntimeDir } from "./constants";
import { identifyProfileForBridge } from "./profiles";
import type { BridgeMeta, ExtensionInfo, RpcRequest, RpcResponse } from "./types";

interface PendingCall {
  resolve: (res: RpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

function sendNativeMessage(payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

export async function runNativeHost(): Promise<void> {
  const configDir = getHeliumConfigDir();
  const runtimeDir = getRuntimeDir();
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(runtimeDir, 0o700);
  } catch {
    // Ignore if already set
  }

  const socketPath = join(runtimeDir, `host-${process.pid}.sock`);
  try {
    unlinkSync(socketPath);
  } catch {
    // Ignore if absent
  }

  let selfId = BRIDGE_EXT_ID;
  let profileToken: string | null = null;
  let extensionIds: string[] = [];
  let profileDir: string | null = null;
  let profileName: string | null = null;
  let reqSeq = 0;

  const pending = new Map<string, PendingCall>();

  function refreshProfileMatch(): void {
    const matched = identifyProfileForBridge(selfId, profileToken, extensionIds, configDir);
    if (matched) {
      profileDir = matched.dir;
      profileName = matched.name;
    }
  }

  function callExtension(
    action: string,
    params?: Record<string, unknown>,
    timeoutMs = 10000,
  ): Promise<RpcResponse> {
    return new Promise((resolve) => {
      const id = `r${++reqSeq}`;
      const boundedTimeout = Math.max(1000, Math.min(180000, timeoutMs));
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: `Timed out waiting for Helium extension (${action})` });
      }, boundedTimeout);

      pending.set(id, { resolve, timer });
      try {
        sendNativeMessage({ id, action, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  function handleNativeMessage(raw: Record<string, unknown>): void {
    if (raw.type === "hello") {
      if (typeof raw.selfId === "string") selfId = raw.selfId;
      if (typeof raw.profileToken === "string") profileToken = raw.profileToken;
      if (Array.isArray(raw.extensions)) {
        extensionIds = (raw.extensions as ExtensionInfo[])
          .map((e) => e?.id)
          .filter((x): x is string => typeof x === "string");
      }
      refreshProfileMatch();
      return;
    }

    if (raw.type === "response" && typeof raw.id === "string") {
      const entry = pending.get(raw.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(raw.id);
      entry.resolve({
        ok: Boolean(raw.ok),
        data: raw.data,
        error: typeof raw.error === "string" ? raw.error : undefined,
      });
    }
  }

  function writeSocketResponse(sock: Socket, res: RpcResponse): void {
    try {
      sock.write(JSON.stringify(res) + "\n");
    } catch {
      // Client disconnected early
    }
  }

  const server = createServer((sock) => {
    let buffer = "";

    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");
        if (!line) continue;

        void (async () => {
          let req: RpcRequest;
          try {
            req = JSON.parse(line) as RpcRequest;
          } catch {
            writeSocketResponse(sock, { ok: false, error: "Invalid JSON request" });
            return;
          }

          if (req.action === "meta") {
            refreshProfileMatch();
            const meta: BridgeMeta = {
              pid: process.pid,
              socketPath,
              selfId,
              profileDir,
              profileName,
              profileToken,
              extensionIds,
            };
            writeSocketResponse(sock, { ok: true, data: meta });
            return;
          }

          const res = await callExtension(req.action, req.params, req.timeoutMs);
          if (req.action === "list" && res.ok && Array.isArray(res.data)) {
            extensionIds = (res.data as ExtensionInfo[]).map((e) => e.id);
          }
          writeSocketResponse(sock, res);
        })();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 0o600);
      } catch {
        // Ignore
      }
      resolve();
    });
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: "Native host shutting down" });
    }
    pending.clear();
    try {
      server.close();
    } catch {
      // Ignore
    }
    try {
      unlinkSync(socketPath);
    } catch {
      // Ignore
    }
    process.exit(0);
  };

  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
  process.on("SIGHUP", cleanup);

  // Read Chrome Native Messaging length-prefixed JSON messages from stdin
  let incoming = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    incoming = Buffer.concat([incoming, chunk]);
    while (incoming.length >= 4) {
      const msgLen = incoming.readUInt32LE(0);
      if (msgLen === 0 || msgLen > 16 * 1024 * 1024) {
        cleanup();
        return;
      }
      if (incoming.length < 4 + msgLen) break;
      const body = incoming.subarray(4, 4 + msgLen).toString("utf8");
      incoming = incoming.subarray(4 + msgLen);
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object") {
          handleNativeMessage(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed message
      }
    }
  });

  process.stdin.on("end", cleanup);
  process.stdin.on("close", cleanup);
  process.stdin.resume();
}
