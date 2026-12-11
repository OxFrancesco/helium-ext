import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import manifestText from "../extension/manifest.json" with { type: "text" };
import backgroundText from "../extension/background.js" with { type: "text" };
import { discoverBridges } from "./client";
import {
  BRIDGE_EXT_ID,
  getDataDir,
  getExtensionDir,
  getHeliumConfigDir,
  getHeliumFlagsPath,
  getNativeHostWrapperPath,
  getNativeMessagingManifestPath,
  getRuntimeDir,
  HOST_NAME,
} from "./constants";
import { getHeliumRunningPid, listProfiles } from "./profiles";

export interface SetupOptions {
  binaryPath: string;
  configDir?: string;
  flagsPath?: string;
  updateFlagsConf?: boolean;
}

export interface SetupResult {
  extensionDir: string;
  nativeHostWrapper: string;
  nativeMessagingManifest: string;
  flagsConfPath: string;
  flagsUpdated: boolean;
  heliumRunningPid: number | null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function updateHeliumFlagsConf(flagsPath: string, extensionDir: string): boolean {
  mkdirSync(dirname(flagsPath), { recursive: true });
  const existing = existsSync(flagsPath) ? readFileSync(flagsPath, "utf8") : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  let updated = false;
  let foundFlag = false;

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("--load-extension=")) return line;
    foundFlag = true;
    const rawList = trimmed.slice("--load-extension=".length).replace(/^["']|["']$/g, "");
    const paths = rawList
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (paths.includes(extensionDir)) {
      return line;
    }
    paths.push(extensionDir);
    updated = true;
    return `--load-extension=${paths.join(",")}`;
  });

  if (!foundFlag) {
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
      nextLines.pop();
    }
    nextLines.push(`--load-extension=${extensionDir}`);
    updated = true;
  }

  if (updated || !existsSync(flagsPath)) {
    writeFileSync(flagsPath, nextLines.join("\n") + "\n", "utf8");
    return true;
  }
  return false;
}

export function runSetup(options: SetupOptions): SetupResult {
  const configDir = options.configDir || getHeliumConfigDir();
  const flagsPath = options.flagsPath || getHeliumFlagsPath();
  const dataDir = getDataDir();
  const extensionDir = getExtensionDir();
  const wrapperPath = getNativeHostWrapperPath();
  const nmhPath = getNativeMessagingManifestPath(configDir);
  const binaryPath = resolve(options.binaryPath);

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(join(extensionDir, "manifest.json"), manifestText, "utf8");
  writeFileSync(join(extensionDir, "background.js"), backgroundText, "utf8");

  const wrapperContent = [
    "#!/usr/bin/env bash",
    `exec ${shellQuote(binaryPath)} --native-host "$@"`,
    "",
  ].join("\n");
  writeFileSync(wrapperPath, wrapperContent, { mode: 0o755 });
  chmodSync(wrapperPath, 0o755);

  mkdirSync(dirname(nmhPath), { recursive: true });
  const nmhManifest = {
    name: HOST_NAME,
    description: "Native messaging bridge for helium-ext CLI",
    path: wrapperPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${BRIDGE_EXT_ID}/`],
  };
  writeFileSync(nmhPath, JSON.stringify(nmhManifest, null, 2) + "\n", "utf8");

  let flagsUpdated = false;
  if (options.updateFlagsConf !== false) {
    flagsUpdated = updateHeliumFlagsConf(flagsPath, extensionDir);
  }

  return {
    extensionDir,
    nativeHostWrapper: wrapperPath,
    nativeMessagingManifest: nmhPath,
    flagsConfPath: flagsPath,
    flagsUpdated,
    heliumRunningPid: getHeliumRunningPid(configDir),
  };
}

export async function runDoctor(): Promise<void> {
  const configDir = getHeliumConfigDir();
  const flagsPath = getHeliumFlagsPath();
  const extensionDir = getExtensionDir();
  const wrapperPath = getNativeHostWrapperPath();
  const nmhPath = getNativeMessagingManifestPath(configDir);
  const runtimeDir = getRuntimeDir();

  const pid = getHeliumRunningPid(configDir);
  const profiles = listProfiles(configDir);
  const bridges = await discoverBridges(runtimeDir);

  const check = (ok: boolean, label: string, detail: string) => {
    const mark = ok ? "\x1b[32mOK\x1b[0m" : "\x1b[33mMISSING\x1b[0m";
    console.log(`  [${mark}] ${label}: ${detail}`);
  };

  console.log("helium-ext doctor\n");
  check(existsSync(join(extensionDir, "manifest.json")), "Bridge extension", extensionDir);
  check(existsSync(wrapperPath), "Native host wrapper", wrapperPath);
  check(existsSync(nmhPath), "Native messaging manifest", nmhPath);

  const flagsOk =
    existsSync(flagsPath) && readFileSync(flagsPath, "utf8").includes(extensionDir);
  check(flagsOk, "Helium flags auto-load", flagsOk ? flagsPath : `not in ${flagsPath}`);

  console.log(`\nHelium process: ${pid ? `running (pid ${pid})` : "not running (offline mode available)"}`);
  console.log(`Profiles (${profiles.length}):`);
  for (const prof of profiles) {
    const bridge = bridges.find((b) => b.profileDir === prof.dir);
    const status = bridge
      ? `\x1b[32mlive bridge connected\x1b[0m (host pid ${bridge.pid})`
      : pid
        ? "\x1b[33mnot connected\x1b[0m"
        : "\x1b[2moffline\x1b[0m";
    console.log(`  - ${prof.name} (${prof.dir}): ${status}`);
  }

  if (pid && bridges.length === 0) {
    console.log("\nTo activate live toggling in the running Helium session:");
    console.log("  1. Restart Helium so helium-browser-flags.conf loads the bridge in every profile, OR");
    console.log(`  2. Open chrome://extensions, enable Developer mode, and click Load unpacked -> ${extensionDir}`);
  }
}
