import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  writeFileSync,
} from "fs";
import { isAbsolute, join } from "path";
import { BRIDGE_EXT_ID, getHeliumConfigDir, UBLOCK_EXT_ID } from "./constants";
import type { ExtensionInfo, ProfileInfo } from "./types";

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function getHeliumRunningPid(configDir = getHeliumConfigDir()): number | null {
  const lockPath = join(configDir, "SingletonLock");
  try {
    const target = readlinkSync(lockPath);
    const match = target.match(/-(\d+)$/);
    if (!match) return null;
    const pid = Number.parseInt(match[1]!, 10);
    return isProcessAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function isHeliumRunning(configDir = getHeliumConfigDir()): boolean {
  return getHeliumRunningPid(configDir) !== null;
}

export function listProfiles(configDir = getHeliumConfigDir()): ProfileInfo[] {
  const profiles = new Map<string, ProfileInfo>();

  const localStatePath = join(configDir, "Local State");
  if (existsSync(localStatePath)) {
    try {
      const state = JSON.parse(readFileSync(localStatePath, "utf8"));
      const cache = state?.profile?.info_cache;
      if (cache && typeof cache === "object") {
        for (const [dir, info] of Object.entries(cache as Record<string, Record<string, unknown>>)) {
          if (!existsSync(join(configDir, dir, "Preferences"))) continue;
          profiles.set(dir, {
            dir,
            name: typeof info.name === "string" && info.name.trim() ? info.name.trim() : dir,
            activeTime: typeof info.active_time === "number" ? info.active_time : 0,
          });
        }
      }
    } catch {
      // Fall back to filesystem scan
    }
  }

  if (existsSync(configDir)) {
    try {
      for (const entry of readdirSync(configDir)) {
        if (entry !== "Default" && !entry.startsWith("Profile ")) continue;
        if (profiles.has(entry)) continue;
        if (existsSync(join(configDir, entry, "Preferences"))) {
          profiles.set(entry, { dir: entry, name: entry, activeTime: 0 });
        }
      }
    } catch {
      // Ignore unreadable configDir
    }
  }

  return Array.from(profiles.values()).sort((a, b) => {
    if (b.activeTime !== a.activeTime) return b.activeTime - a.activeTime;
    if (a.dir === "Default") return -1;
    if (b.dir === "Default") return 1;
    return a.dir.localeCompare(b.dir);
  });
}

export function resolveProfile(
  query: string | undefined,
  configDir = getHeliumConfigDir(),
): ProfileInfo | null {
  const profiles = listProfiles(configDir);
  if (profiles.length === 0) return null;
  if (!query) {
    return profiles.find((p) => p.dir === "Default") || profiles[0]!;
  }
  const q = query.trim().toLowerCase();
  const exact = profiles.find(
    (p) => p.dir.toLowerCase() === q || p.name.toLowerCase() === q,
  );
  if (exact) return exact;

  const partial = profiles.filter(
    (p) => p.dir.toLowerCase().includes(q) || p.name.toLowerCase().includes(q),
  );
  if (partial.length === 1) return partial[0]!;
  return null;
}

function resolveLocalizedString(raw: string, extDir: string | null): string {
  const match = raw.match(/^__MSG_(.+)__$/);
  if (!match || !extDir) return raw;
  const key = match[1]!;
  const localeCandidates = ["en", "en_US", "en_GB"];
  for (const locale of localeCandidates) {
    const messagesPath = join(extDir, "_locales", locale, "messages.json");
    if (!existsSync(messagesPath)) continue;
    try {
      const messages = JSON.parse(readFileSync(messagesPath, "utf8")) as Record<
        string,
        { message?: string }
      >;
      const direct = messages[key]?.message;
      if (direct) return direct;
      const lower = key.toLowerCase();
      for (const [k, v] of Object.entries(messages)) {
        if (k.toLowerCase() === lower && v?.message) return v.message;
      }
    } catch {
      // Try next locale
    }
  }
  return raw;
}

function resolveExtensionPath(configDir: string, profileDir: string, rawPath: unknown): string | null {
  if (typeof rawPath !== "string" || !rawPath) return null;
  if (isAbsolute(rawPath)) return rawPath;
  return join(configDir, profileDir, "Extensions", rawPath);
}

function readDiskManifest(extDir: string | null): Record<string, unknown> | null {
  if (!extDir) return null;
  const manifestPath = join(extDir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return null;
  }
}

function mapInstallType(location: unknown): string {
  switch (location) {
    case 1:
      return "normal";
    case 4:
    case 8:
      return "development";
    case 5:
    case 10:
      return "other";
    case 9:
      return "admin";
    default:
      return "other";
  }
}

export function readOfflineExtensions(
  profileDir: string,
  configDir = getHeliumConfigDir(),
): ExtensionInfo[] {
  const prefPath = join(configDir, profileDir, "Preferences");
  if (!existsSync(prefPath)) return [];

  const prefs = JSON.parse(readFileSync(prefPath, "utf8"));
  const settings = prefs?.extensions?.settings;
  if (!settings || typeof settings !== "object") return [];

  const results: ExtensionInfo[] = [];

  for (const [id, rawInfo] of Object.entries(settings as Record<string, Record<string, unknown>>)) {
    if (!rawInfo || typeof rawInfo !== "object" || Object.keys(rawInfo).length === 0) {
      continue;
    }

    const location = rawInfo.location;
    const isComponent = location === 5 || location === 10;
    // Skip internal hidden Helium components (e.g. PDF viewer, extstore-fixups)
    if (isComponent && id !== UBLOCK_EXT_ID) {
      continue;
    }

    const extDir = resolveExtensionPath(configDir, profileDir, rawInfo.path);
    const prefManifest = (rawInfo.manifest as Record<string, unknown> | undefined) || null;
    const diskManifest = readDiskManifest(extDir);
    const manifest = diskManifest || prefManifest || {};

    const rawName =
      (typeof manifest.name === "string" && manifest.name) ||
      (typeof prefManifest?.name === "string" && prefManifest.name) ||
      id;
    const name = resolveLocalizedString(rawName, extDir);

    const rawShort =
      (typeof manifest.short_name === "string" && manifest.short_name) ||
      (typeof prefManifest?.short_name === "string" && prefManifest.short_name) ||
      name;
    const shortName = resolveLocalizedString(rawShort, extDir);

    const rawDesc =
      (typeof manifest.description === "string" && manifest.description) ||
      (typeof prefManifest?.description === "string" && prefManifest.description) ||
      "";
    const description = resolveLocalizedString(rawDesc, extDir);

    const version =
      (typeof manifest.version === "string" && manifest.version) ||
      (typeof prefManifest?.version === "string" && prefManifest.version) ||
      "";

    const disableReasons = Array.isArray(rawInfo.disable_reasons)
      ? rawInfo.disable_reasons
      : [];
    const enabled = rawInfo.state !== 0 && disableReasons.length === 0;

    results.push({
      id,
      name,
      shortName,
      description,
      version,
      enabled,
      mayDisable: location !== 9,
      type: "extension",
      installType: mapInstallType(location),
      isSelf: id === BRIDGE_EXT_ID,
      isComponent,
    });
  }

  return results;
}

export function setOfflineExtensionEnabled(
  profileDir: string,
  extId: string,
  enabled: boolean,
  configDir = getHeliumConfigDir(),
): ExtensionInfo {
  const prefPath = join(configDir, profileDir, "Preferences");
  if (!existsSync(prefPath)) {
    throw new Error(`Preferences file not found for profile ${profileDir}`);
  }

  const raw = readFileSync(prefPath, "utf8");
  const prefs = JSON.parse(raw);
  const settings = prefs?.extensions?.settings;
  const entry = settings?.[extId];
  if (!entry || typeof entry !== "object" || Object.keys(entry).length === 0) {
    throw new Error(`Extension ${extId} not found in profile ${profileDir}`);
  }

  if (enabled) {
    entry.state = 1;
    entry.disable_reasons = [];
  } else {
    entry.state = 0;
    entry.disable_reasons = [1];
  }

  const mode = statSync(prefPath).mode & 0o777;
  const tmpPath = `${prefPath}.helium-ext.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(prefs), { mode });
  renameSync(tmpPath, prefPath);

  const updated = readOfflineExtensions(profileDir, configDir).find((e) => e.id === extId);
  if (!updated) {
    throw new Error(`Failed to reload extension ${extId} after update`);
  }
  return updated;
}

export function identifyProfileForBridge(
  selfId: string,
  profileToken: string | null,
  extensionIds: string[],
  configDir = getHeliumConfigDir(),
): ProfileInfo | null {
  const profiles = listProfiles(configDir);
  if (profiles.length === 0) return null;
  if (profiles.length === 1) return profiles[0]!;

  // 1. Primary deterministic match: look for profileToken in Local Extension Settings/<selfId>
  if (profileToken) {
    const tokenBytes = Buffer.from(profileToken, "utf8");
    for (const prof of profiles) {
      const levelDbDir = join(configDir, prof.dir, "Local Extension Settings", selfId);
      if (!existsSync(levelDbDir)) continue;
      try {
        for (const file of readdirSync(levelDbDir)) {
          if (!file.endsWith(".log") && !file.endsWith(".ldb")) continue;
          const content = readFileSync(join(levelDbDir, file));
          if (content.includes(tokenBytes)) {
            return prof;
          }
        }
      } catch {
        // Ignore transient LevelDB reads
      }
    }
  }

  // 2. Fallback: compare installed extension IDs against each profile's Preferences
  const liveSet = new Set(extensionIds.filter((id) => id !== selfId && id !== UBLOCK_EXT_ID));
  let best: ProfileInfo | null = null;
  let bestScore = -1;
  let tied = false;

  for (const prof of profiles) {
    const offlineExts = readOfflineExtensions(prof.dir, configDir);
    const profSet = new Set(
      offlineExts
        .map((e) => e.id)
        .filter((id) => id !== selfId && id !== UBLOCK_EXT_ID),
    );
    let overlap = 0;
    for (const id of liveSet) {
      if (profSet.has(id)) overlap += 1;
    }
    const union = new Set([...liveSet, ...profSet]).size;
    const score = union === 0 ? 0 : overlap / union;
    if (score > bestScore) {
      bestScore = score;
      best = prof;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }

  if (best && !tied && bestScore > 0) {
    return best;
  }
  return profiles[0]!;
}
