import { homedir, tmpdir } from "os";
import { join } from "path";

export const APP_NAME = "helium-ext";
export const APP_VERSION = "0.2.0";
export const HOST_NAME = "com.helium_ext.host";
export const BRIDGE_EXT_ID = "cmddgilnbnhljgkilgenmppmfiapjedc";
export const UBLOCK_EXT_ID = "blockjmkbacgjkknlgpkjjiijinjdanf";

export function getHeliumConfigDir(): string {
  return process.env.HELIUM_CONFIG_DIR || join(homedir(), ".config", "net.imput.helium");
}

export function getHeliumFlagsPath(): string {
  return process.env.HELIUM_FLAGS_CONF || join(homedir(), ".config", "helium-browser-flags.conf");
}

export function getDataDir(): string {
  return process.env.HELIUM_EXT_DATA_DIR || join(homedir(), ".local", "share", "helium-ext");
}

export function getExtensionDir(): string {
  return join(getDataDir(), "extension");
}

export function getNativeHostWrapperPath(): string {
  return join(getDataDir(), "native-host");
}

export function getNativeMessagingManifestPath(configDir = getHeliumConfigDir()): string {
  return join(configDir, "NativeMessagingHosts", `${HOST_NAME}.json`);
}

export function getRuntimeDir(): string {
  if (process.env.HELIUM_EXT_RUNTIME_DIR) {
    return process.env.HELIUM_EXT_RUNTIME_DIR;
  }
  if (process.env.XDG_RUNTIME_DIR) {
    return join(process.env.XDG_RUNTIME_DIR, "helium-ext");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmpdir(), `helium-ext-${uid}`);
}
