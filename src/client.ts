import { existsSync, readdirSync, unlinkSync } from "fs";
import { createConnection } from "net";
import { join } from "path";
import {
  BRIDGE_EXT_ID,
  getHeliumConfigDir,
  getRuntimeDir,
  UBLOCK_EXT_ID,
} from "./constants";
import {
  isHeliumRunning,
  isProcessAlive,
  listProfiles,
  readOfflineExtensions,
  resolveProfile,
  setOfflineExtensionEnabled,
} from "./profiles";
import type {
  BridgeMeta,
  ExtensionInfo,
  GroupMutationResult,
  GroupRemoveResult,
  ProfileInfo,
  RpcRequest,
  RpcResponse,
  TabGroupColor,
  TabGroupInfo,
} from "./types";

export interface TargetContext {
  mode: "live" | "offline" | "live-unbridged";
  profile: ProfileInfo;
  bridge: BridgeMeta | null;
}

export function sendSocketRpc<T = unknown>(
  socketPath: string,
  req: RpcRequest,
  timeoutMs = 5000,
): Promise<RpcResponse<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: RpcResponse<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
      resolve(res);
    };

    const sock = createConnection(socketPath);
    const timer = setTimeout(() => {
      finish({ ok: false, error: "Timed out connecting to Helium bridge socket" });
    }, timeoutMs);

    let buf = "";
    sock.on("connect", () => {
      sock.write(JSON.stringify(req) + "\n");
    });

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      const line = buf.slice(0, idx).trim();
      try {
        finish(JSON.parse(line) as RpcResponse<T>);
      } catch {
        finish({ ok: false, error: "Invalid JSON response from Helium bridge" });
      }
    });

    sock.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });

    sock.on("end", () => {
      if (!settled) {
        finish({ ok: false, error: "Helium bridge closed connection without responding" });
      }
    });
  });
}

export async function discoverBridges(runtimeDir = getRuntimeDir()): Promise<BridgeMeta[]> {
  if (!existsSync(runtimeDir)) return [];
  const entries = readdirSync(runtimeDir).filter((f) => f.startsWith("host-") && f.endsWith(".sock"));
  const results: BridgeMeta[] = [];

  for (const file of entries) {
    const sockPath = join(runtimeDir, file);
    const pidMatch = file.match(/^host-(\d+)\.sock$/);
    if (pidMatch) {
      const pid = Number.parseInt(pidMatch[1]!, 10);
      if (!isProcessAlive(pid)) {
        try {
          unlinkSync(sockPath);
        } catch {
          // Ignore stale cleanup error
        }
        continue;
      }
    }

    const res = await sendSocketRpc<BridgeMeta>(sockPath, { action: "meta" }, 1000);
    if (res.ok && res.data) {
      results.push({ ...res.data, socketPath: sockPath });
    } else {
      // Remove unresponsive stale socket if process is gone
      if (pidMatch && !isProcessAlive(Number.parseInt(pidMatch[1]!, 10))) {
        try {
          unlinkSync(sockPath);
        } catch {
          // Ignore
        }
      }
    }
  }

  return results;
}

export async function resolveTargetContext(
  profileQuery?: string,
  configDir = getHeliumConfigDir(),
  runtimeDir = getRuntimeDir(),
): Promise<TargetContext> {
  const profiles = listProfiles(configDir);
  if (profiles.length === 0) {
    throw new Error(`No Helium profiles found in ${configDir}`);
  }

  const profile = resolveProfile(profileQuery, configDir);
  if (!profile) {
    const names = profiles.map((p) => `${p.name} (${p.dir})`).join(", ");
    throw new Error(`Unknown profile "${profileQuery}". Available: ${names}`);
  }

  const bridges = await discoverBridges(runtimeDir);
  const matchedBridge =
    bridges.find((b) => b.profileDir === profile.dir) ||
    (!profileQuery && bridges.length === 1 ? bridges[0]! : null);

  if (matchedBridge) {
    const effectiveProfile =
      profiles.find((p) => p.dir === matchedBridge.profileDir) || profile;
    return { mode: "live", profile: effectiveProfile, bridge: matchedBridge };
  }

  if (isHeliumRunning(configDir)) {
    return { mode: "live-unbridged", profile, bridge: null };
  }

  return { mode: "offline", profile, bridge: null };
}

export async function getExtensions(
  ctx: TargetContext,
  options: { includeAll?: boolean; configDir?: string } = {},
): Promise<ExtensionInfo[]> {
  const configDir = options.configDir || getHeliumConfigDir();
  let list: ExtensionInfo[];

  if (ctx.mode === "live" && ctx.bridge) {
    const res = await sendSocketRpc<ExtensionInfo[]>(ctx.bridge.socketPath, { action: "list" });
    if (!res.ok || !Array.isArray(res.data)) {
      throw new Error(res.error || "Failed to list extensions from live Helium bridge");
    }
    list = res.data.map((ext) => ({
      ...ext,
      isSelf: ext.id === BRIDGE_EXT_ID || Boolean(ext.isSelf),
      isComponent: ext.id === UBLOCK_EXT_ID || ext.installType === "other",
    }));
  } else {
    list = readOfflineExtensions(ctx.profile.dir, configDir);
  }

  const filtered = options.includeAll ? list : list.filter((e) => !e.isSelf);
  return filtered.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export async function setExtensionState(
  ctx: TargetContext,
  ext: ExtensionInfo,
  enabled: boolean,
  options: { force?: boolean; configDir?: string } = {},
): Promise<ExtensionInfo> {
  const configDir = options.configDir || getHeliumConfigDir();

  if (ctx.mode === "live" && ctx.bridge) {
    const res = await sendSocketRpc<ExtensionInfo>(ctx.bridge.socketPath, {
      action: "setEnabled",
      params: { id: ext.id, enabled, force: Boolean(options.force) },
    });
    if (!res.ok || !res.data) {
      const rawErr = res.error || "Failed to update extension";
      if (rawErr.includes("cannot be modified by user")) {
        throw new Error(
          `${ext.name} is a built-in Helium component extension and cannot be toggled while Helium is running. Close Helium and run the same command to toggle it offline.`,
        );
      }
      throw new Error(rawErr);
    }
    return res.data;
  }

  if (ctx.mode === "live-unbridged") {
    throw new Error(
      `Helium is running, but the live bridge is not connected for profile "${ctx.profile.name}". Run "helium-ext setup" and restart Helium (or load the unpacked bridge once in chrome://extensions).`,
    );
  }

  if (ext.id === BRIDGE_EXT_ID && !enabled && !options.force) {
    throw new Error("Refusing to disable Helium Ext Bridge (pass --force to override)");
  }

  return setOfflineExtensionEnabled(ctx.profile.dir, ext.id, enabled, configDir);
}

export function matchExtension(
  extensions: ExtensionInfo[],
  query: string,
): { match: ExtensionInfo | null; candidates: ExtensionInfo[] } {
  const q = query.trim().toLowerCase();
  if (!q) return { match: null, candidates: [] };

  // 1. Exact ID or exact name/shortName match
  const exactId = extensions.find((e) => e.id.toLowerCase() === q);
  if (exactId) return { match: exactId, candidates: [exactId] };

  const exactName = extensions.filter(
    (e) => e.name.toLowerCase() === q || e.shortName.toLowerCase() === q,
  );
  if (exactName.length === 1) return { match: exactName[0]!, candidates: exactName };

  // 2. Prefix match on ID or name
  const prefix = extensions.filter(
    (e) =>
      e.id.toLowerCase().startsWith(q) ||
      e.name.toLowerCase().startsWith(q) ||
      e.shortName.toLowerCase().startsWith(q),
  );
  if (prefix.length === 1) return { match: prefix[0]!, candidates: prefix };

  // 3. Substring match on normalized name/id (ignore punctuation/spaces)
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const qNorm = norm(q);
  const sub = extensions.filter(
    (e) =>
      e.name.toLowerCase().includes(q) ||
      e.shortName.toLowerCase().includes(q) ||
      (qNorm.length >= 2 && norm(e.name).includes(qNorm)),
  );
  if (sub.length === 1) return { match: sub[0]!, candidates: sub };

  return { match: null, candidates: sub.length > 0 ? sub : prefix };
}

function requireLiveBridge(ctx: TargetContext): BridgeMeta {
  if (ctx.mode === "live" && ctx.bridge) {
    return ctx.bridge;
  }
  if (ctx.mode === "offline") {
    throw new Error(
      "Helium is not running. Start Helium (with the bridge configured via `helium-ext setup`) to manage tab groups.",
    );
  }
  throw new Error(
    `Helium is running, but the live bridge is not connected for profile "${ctx.profile.name}". Restart Helium (or load ~/.local/share/helium-ext/extension unpacked in chrome://extensions) and try again.`,
  );
}

export function normalizePageUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || trimmed.startsWith("about:")) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

export function parseGroupSelector(target: string): { groupId?: number; title?: string } {
  const trimmed = target.trim();
  if (/^\d+$/.test(trimmed)) {
    return { groupId: Number.parseInt(trimmed, 10) };
  }
  return { title: trimmed };
}

export async function listTabGroups(ctx: TargetContext): Promise<TabGroupInfo[]> {
  const bridge = requireLiveBridge(ctx);
  const res = await sendSocketRpc<TabGroupInfo[]>(bridge.socketPath, { action: "groups.list" }, 10000);
  if (!res.ok || !Array.isArray(res.data)) {
    throw new Error(res.error || "Failed to list tab groups");
  }
  return res.data;
}

export async function createTabGroup(
  ctx: TargetContext,
  options: {
    title: string;
    urls: string[];
    color?: TabGroupColor;
    collapsed?: boolean;
    discard?: boolean;
    allowDuplicates?: boolean;
  },
): Promise<GroupMutationResult> {
  const bridge = requireLiveBridge(ctx);
  const timeoutMs = Math.min(180000, Math.max(15000, Math.ceil(options.urls.length / 5) * 6000 + 10000));
  const res = await sendSocketRpc<GroupMutationResult>(
    bridge.socketPath,
    {
      action: "groups.create",
      timeoutMs,
      params: {
        title: options.title,
        urls: options.urls,
        color: options.color,
        collapsed: options.collapsed,
        discard: Boolean(options.discard),
        allowDuplicates: Boolean(options.allowDuplicates),
      },
    },
    timeoutMs + 2000,
  );
  if (!res.ok || !res.data) {
    throw new Error(res.error || "Failed to create tab group");
  }
  return res.data;
}

export async function addPagesToGroup(
  ctx: TargetContext,
  options: {
    target: string;
    urls: string[];
    color?: TabGroupColor;
    collapsed?: boolean;
    discard?: boolean;
    createIfMissing?: boolean;
    allowDuplicates?: boolean;
  },
): Promise<GroupMutationResult> {
  const bridge = requireLiveBridge(ctx);
  const selector = parseGroupSelector(options.target);
  const timeoutMs = Math.min(180000, Math.max(15000, Math.ceil(options.urls.length / 5) * 6000 + 10000));
  const res = await sendSocketRpc<GroupMutationResult>(
    bridge.socketPath,
    {
      action: "groups.add",
      timeoutMs,
      params: {
        ...selector,
        urls: options.urls,
        color: options.color,
        collapsed: options.collapsed,
        discard: Boolean(options.discard),
        createIfMissing: options.createIfMissing !== false && Boolean(selector.title),
        allowDuplicates: Boolean(options.allowDuplicates),
      },
    },
    timeoutMs + 2000,
  );
  if (!res.ok || !res.data) {
    throw new Error(res.error || "Failed to add pages to tab group");
  }
  return res.data;
}

export async function updateTabGroup(
  ctx: TargetContext,
  options: {
    target: string;
    newTitle?: string;
    color?: TabGroupColor;
    collapsed?: boolean;
  },
): Promise<TabGroupInfo> {
  const bridge = requireLiveBridge(ctx);
  const selector = parseGroupSelector(options.target);
  const res = await sendSocketRpc<TabGroupInfo>(
    bridge.socketPath,
    {
      action: "groups.update",
      params: {
        ...selector,
        newTitle: options.newTitle,
        color: options.color,
        collapsed: options.collapsed,
      },
    },
    10000,
  );
  if (!res.ok || !res.data) {
    throw new Error(res.error || "Failed to update tab group");
  }
  return res.data;
}

export async function removeTabGroup(
  ctx: TargetContext,
  target: string,
  closeTabs = false,
): Promise<GroupRemoveResult> {
  const bridge = requireLiveBridge(ctx);
  const selector = parseGroupSelector(target);
  const res = await sendSocketRpc<GroupRemoveResult>(
    bridge.socketPath,
    {
      action: "groups.remove",
      params: { ...selector, closeTabs },
    },
    10000,
  );
  if (!res.ok || !res.data) {
    throw new Error(res.error || "Failed to remove tab group");
  }
  return res.data;
}
