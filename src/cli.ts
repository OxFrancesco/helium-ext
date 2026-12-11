#!/usr/bin/env bun
import { readFileSync } from "fs";
import {
  addPagesToGroup,
  createTabGroup,
  discoverBridges,
  getExtensions,
  listTabGroups,
  matchExtension,
  normalizePageUrl,
  removeTabGroup,
  resolveTargetContext,
  setExtensionState,
  updateTabGroup,
} from "./client";
import { APP_NAME, APP_VERSION, getHeliumConfigDir, getRuntimeDir } from "./constants";
import { runInteractive } from "./interactive";
import { runNativeHost } from "./native-host";
import { listProfiles } from "./profiles";
import { runDoctor, runSetup } from "./setup";
import type { ExtensionInfo, TabGroupColor, TabGroupInfo } from "./types";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";

const GROUP_COLORS: Record<string, string> = {
  grey: "\x1b[90m",
  blue: "\x1b[34m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  pink: "\x1b[95m",
  purple: "\x1b[35m",
  cyan: "\x1b[36m",
  orange: "\x1b[33m",
};

interface ParsedArgs {
  command: string;
  positionals: string[];
  profile?: string;
  all: boolean;
  json: boolean;
  onlyOn: boolean;
  onlyOff: boolean;
  force: boolean;
  noFlags: boolean;
  help: boolean;
  version: boolean;
  nativeHost: boolean;
  // Group flags
  color?: TabGroupColor;
  title?: string;
  file?: string;
  stdin: boolean;
  collapsed?: boolean;
  discard?: boolean;
  allowDuplicates: boolean;
  showTabs: boolean;
  closeTabs: boolean;
  existingOnly: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    command: "",
    positionals: [],
    all: false,
    json: false,
    onlyOn: false,
    onlyOff: false,
    force: false,
    noFlags: false,
    help: false,
    version: false,
    nativeHost: false,
    stdin: false,
    allowDuplicates: false,
    showTabs: false,
    closeTabs: false,
    existingOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--native-host") {
      result.nativeHost = true;
    } else if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-v" || arg === "--version") {
      result.version = true;
    } else if (arg === "-a" || arg === "--all") {
      result.all = true;
    } else if (arg === "--json") {
      result.json = true;
    } else if (arg === "--on") {
      result.onlyOn = true;
    } else if (arg === "--off") {
      result.onlyOff = true;
    } else if (arg === "--force") {
      result.force = true;
    } else if (arg === "--no-flags") {
      result.noFlags = true;
    } else if (arg === "--tabs") {
      result.showTabs = true;
    } else if (arg === "--close") {
      result.closeTabs = true;
    } else if (arg === "--collapsed") {
      result.collapsed = true;
    } else if (arg === "--expanded") {
      result.collapsed = false;
    } else if (arg === "--discard") {
      result.discard = true;
    } else if (arg === "--no-discard") {
      result.discard = false;
    } else if (arg === "--allow-duplicates") {
      result.allowDuplicates = true;
    } else if (arg === "--existing-only") {
      result.existingOnly = true;
    } else if (arg === "--stdin") {
      result.stdin = true;
    } else if (arg === "-p" || arg === "--profile") {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      result.profile = next;
    } else if (arg.startsWith("--profile=")) {
      result.profile = arg.slice("--profile=".length);
    } else if (arg === "-c" || arg === "--color") {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      result.color = next as TabGroupColor;
    } else if (arg.startsWith("--color=")) {
      result.color = arg.slice("--color=".length) as TabGroupColor;
    } else if (arg === "--title") {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      result.title = next;
    } else if (arg.startsWith("--title=")) {
      result.title = arg.slice("--title=".length);
    } else if (arg === "-f" || arg === "--file" || arg === "--from-file") {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      result.file = next;
    } else if (arg.startsWith("--file=")) {
      result.file = arg.slice("--file=".length);
    } else if (arg.startsWith("--from-file=")) {
      result.file = arg.slice("--from-file=".length);
    } else if (arg === "-i" || arg === "--interactive") {
      result.command = "ui";
    } else if (arg === "-") {
      result.stdin = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!result.command) {
      result.command = arg;
    } else {
      result.positionals.push(arg);
    }
  }

  return result;
}

function printHelp(): void {
  console.log(`${APP_NAME} ${APP_VERSION} - Manage Helium extensions and tab groups from the terminal

Extensions:
  ${APP_NAME}                          Interactive extension toggle picker (or list when piped)
  ${APP_NAME} list [options]           List extensions and their state
  ${APP_NAME} on <name|id>...          Enable one or more extensions
  ${APP_NAME} off <name|id>...         Disable one or more extensions
  ${APP_NAME} toggle <name|id>...      Toggle one or more extensions

Tab groups:
  ${APP_NAME} groups [--tabs]          List tab groups (alias: group list)
  ${APP_NAME} group create <name> [url...] [--file <path>] [--color <c>] [--collapsed]
  ${APP_NAME} group add <name|id> [url...] [--file <path>] [--color <c>] [--collapsed]
  ${APP_NAME} group open <name|id>     Expand a collapsed tab group
  ${APP_NAME} group collapse <name|id> Collapse a tab group
  ${APP_NAME} group update <name|id> [--title <new>] [--color <c>] [--collapsed|--expanded]
  ${APP_NAME} group remove <name|id> [--close]

System:
  ${APP_NAME} profiles                 List Helium profiles and bridge status
  ${APP_NAME} setup [--no-flags]       Install bridge extension and native host
  ${APP_NAME} doctor                   Check bridge connection and setup health

Aliases:
  ls = list, enable = on, disable = off, t = toggle, ui = interactive, g = group

Options:
  -p, --profile <name|dir>    Target a specific Helium profile (e.g. "Personal", "Profile 1")
  -c, --color <color>         Tab group color (grey, blue, red, yellow, green, pink, purple, cyan, orange)
  -f, --file <path>           Read URLs from a file (one per line, # comments ignored)
  --stdin / -                 Read URLs from stdin (one per line)
  --collapsed / --expanded    Set tab group collapsed state
  --discard / --no-discard    Sleep added tabs to save RAM (automatic for 10+ URLs)
  --allow-duplicates          Do not skip URLs already in the group
  --tabs                      Show tab URLs under each group in \`groups\`
  --close                     Close tabs when removing a group (default: ungroup only)
  -a, --all                   Include Helium Ext Bridge itself
  --on / --off                Filter extension list output by state
  --json                      Output machine-readable JSON
  -h, --help                  Show this help
  -v, --version               Show version`);
}

function formatExtensionLine(ext: ExtensionInfo, nameWidth: number): string {
  const pill = ext.enabled ? `${GREEN}ON ${RESET}` : `${DIM}OFF${RESET}`;
  const padded = ext.name.padEnd(nameWidth);
  const meta = ext.isComponent ? `${DIM}built-in${RESET}` : `${DIM}${ext.id.slice(0, 12)}${RESET}`;
  return `  [${pill}] ${padded}  ${meta}`;
}

async function cmdList(args: ParsedArgs): Promise<void> {
  const ctx = await resolveTargetContext(args.profile);
  let exts = await getExtensions(ctx, { includeAll: args.all });

  if (args.onlyOn) exts = exts.filter((e) => e.enabled);
  if (args.onlyOff) exts = exts.filter((e) => !e.enabled);

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          mode: ctx.mode,
          profile: { dir: ctx.profile.dir, name: ctx.profile.name },
          extensions: exts,
        },
        null,
        2,
      ),
    );
    return;
  }

  const modeLabel =
    ctx.mode === "live"
      ? `${GREEN}live${RESET}`
      : ctx.mode === "offline"
        ? `${CYAN}offline${RESET}`
        : `${YELLOW}bridge not connected${RESET}`;

  console.log(`${BOLD}${ctx.profile.name}${RESET} ${DIM}(${ctx.profile.dir})${RESET} [${modeLabel}]`);
  if (exts.length === 0) {
    console.log(`  ${DIM}No extensions found.${RESET}`);
    return;
  }

  const width = Math.min(42, Math.max(...exts.map((e) => e.name.length)));
  for (const ext of exts) {
    console.log(formatExtensionLine(ext, width));
  }

  if (ctx.mode === "live-unbridged") {
    console.log(
      `\n${YELLOW}Note:${RESET} Helium is running without the live bridge in this profile. Run ${BOLD}${APP_NAME} setup${RESET} and restart Helium (or load the unpacked bridge once) to toggle live.`,
    );
  }
}

async function cmdMutate(mode: "on" | "off" | "toggle", args: ParsedArgs): Promise<void> {
  if (args.positionals.length === 0) {
    throw new Error(`Missing extension name or ID. Example: ${APP_NAME} ${mode} dark`);
  }

  const ctx = await resolveTargetContext(args.profile);
  const all = await getExtensions(ctx, { includeAll: true });
  const results: Array<{ query: string; extension?: ExtensionInfo; error?: string }> = [];
  let hadError = false;

  for (const query of args.positionals) {
    const searchable = args.all || args.force ? all : all.filter((e) => !e.isSelf);
    const { match, candidates } = matchExtension(searchable, query);

    if (!match) {
      hadError = true;
      const err =
        candidates.length > 1
          ? `Ambiguous query "${query}" matched: ${candidates.map((c) => c.name).join(", ")}`
          : `No extension matching "${query}" in profile "${ctx.profile.name}"`;
      results.push({ query, error: err });
      if (!args.json) {
        console.error(`${RED}Error:${RESET} ${err}`);
      }
      continue;
    }

    const desired = mode === "on" ? true : mode === "off" ? false : !match.enabled;
    try {
      const updated = await setExtensionState(ctx, match, desired, { force: args.force });
      results.push({ query, extension: updated });
      if (!args.json) {
        const pill = updated.enabled ? `${GREEN}ON${RESET}` : `${DIM}OFF${RESET}`;
        const changed = match.enabled !== updated.enabled;
        const note = changed ? "" : ` ${DIM}(already ${updated.enabled ? "on" : "off"})${RESET}`;
        console.log(`${updated.name}: ${pill}${note}`);
      }
    } catch (err) {
      hadError = true;
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ query, error: msg });
      if (!args.json) {
        console.error(`${RED}Error:${RESET} ${msg}`);
      }
    }
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          mode: ctx.mode,
          profile: { dir: ctx.profile.dir, name: ctx.profile.name },
          results,
        },
        null,
        2,
      ),
    );
  }

  if (hadError) {
    process.exitCode = 1;
  }
}

function parseUrlLines(text: string): string[] {
  const urls: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    urls.push(normalizePageUrl(line));
  }
  return urls;
}

async function collectUrls(positionalUrls: string[], args: ParsedArgs): Promise<string[]> {
  const urls: string[] = [];

  for (const u of positionalUrls) {
    const normalized = normalizePageUrl(u);
    if (normalized) urls.push(normalized);
  }

  if (args.file) {
    const content = readFileSync(args.file, "utf8");
    urls.push(...parseUrlLines(content));
  }

  if (args.stdin || (!process.stdin.isTTY && urls.length === 0 && !args.file)) {
    const stdinText = await new Response(Bun.stdin.stream()).text();
    urls.push(...parseUrlLines(stdinText));
  }

  return urls;
}

function formatGroupHeader(group: TabGroupInfo): string {
  const colorCode = GROUP_COLORS[group.color] || "";
  const title = group.title || "(untitled)";
  const state = group.collapsed ? "collapsed" : "open";
  const count = `${group.tabs.length} ${group.tabs.length === 1 ? "page" : "pages"}`;
  return `  ${colorCode}●${RESET} ${BOLD}${title}${RESET}  ${DIM}${count} · ${state} · id ${group.id}${RESET}`;
}

async function cmdGroupList(args: ParsedArgs): Promise<void> {
  const ctx = await resolveTargetContext(args.profile);
  const groups = await listTabGroups(ctx);

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          profile: { dir: ctx.profile.dir, name: ctx.profile.name },
          groups,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`${BOLD}${ctx.profile.name}${RESET} ${DIM}(${ctx.profile.dir})${RESET} tab groups`);
  if (groups.length === 0) {
    console.log(`  ${DIM}No tab groups.${RESET}`);
    return;
  }

  for (const group of groups) {
    console.log(formatGroupHeader(group));
    if (args.showTabs) {
      for (const tab of group.tabs) {
        const suffix = tab.discarded ? ` ${DIM}(sleeping)${RESET}` : "";
        console.log(`      ${DIM}-${RESET} ${tab.url || tab.title}${suffix}`);
      }
    }
  }
}

async function cmdGroup(args: ParsedArgs): Promise<void> {
  const sub = args.positionals[0] || "list";
  const rest = args.positionals.slice(1);

  if (sub === "list" || sub === "ls") {
    await cmdGroupList(args);
    return;
  }

  const ctx = await resolveTargetContext(args.profile);

  if (sub === "create" || sub === "new") {
    const title = rest[0];
    if (!title) {
      throw new Error(`Missing group name. Example: ${APP_NAME} group create "X" https://x.com/...`);
    }
    const urls = await collectUrls(rest.slice(1), args);
    const discard = args.discard !== undefined ? args.discard : urls.length >= 10;
    const res = await createTabGroup(ctx, {
      title,
      urls,
      color: args.color,
      collapsed: args.collapsed,
      discard,
      allowDuplicates: args.allowDuplicates,
    });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const parts = [`Created group "${res.group.title}" (id ${res.group.id})`];
    if (res.added > 0) parts.push(`added ${res.added} ${res.added === 1 ? "page" : "pages"}`);
    if (res.discarded > 0) parts.push(`${res.discarded} sleeping`);
    if (res.skipped > 0) parts.push(`skipped ${res.skipped} duplicate`);
    console.log(parts.join(" · "));
    return;
  }

  if (sub === "add") {
    const target = rest[0];
    if (!target) {
      throw new Error(`Missing group name or ID. Example: ${APP_NAME} group add "X" https://x.com/...`);
    }
    const urls = await collectUrls(rest.slice(1), args);
    if (urls.length === 0) {
      throw new Error("No URLs provided. Pass URLs as arguments, with --file <path>, or via stdin.");
    }
    const discard = args.discard !== undefined ? args.discard : urls.length >= 10;
    const res = await addPagesToGroup(ctx, {
      target,
      urls,
      color: args.color,
      collapsed: args.collapsed,
      discard,
      createIfMissing: !args.existingOnly,
      allowDuplicates: args.allowDuplicates,
    });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const verb = res.created ? "Created" : "Updated";
    const parts = [`${verb} group "${res.group.title}" (id ${res.group.id})`];
    parts.push(`added ${res.added} ${res.added === 1 ? "page" : "pages"}`);
    if (res.discarded > 0) parts.push(`${res.discarded} sleeping`);
    if (res.skipped > 0) parts.push(`skipped ${res.skipped} duplicate`);
    parts.push(`${res.group.tabs.length} total`);
    console.log(parts.join(" · "));
    return;
  }

  if (sub === "open" || sub === "expand" || sub === "collapse") {
    const target = rest[0];
    if (!target) {
      throw new Error(`Missing group name or ID. Example: ${APP_NAME} group ${sub} "X"`);
    }
    const collapsed = sub === "collapse";
    const group = await updateTabGroup(ctx, { target, collapsed });
    if (args.json) {
      console.log(JSON.stringify(group, null, 2));
      return;
    }
    console.log(`Group "${group.title}" (id ${group.id}): ${group.collapsed ? "collapsed" : "open"}`);
    return;
  }

  if (sub === "update" || sub === "rename") {
    const target = rest[0];
    if (!target) {
      throw new Error(`Missing group name or ID. Example: ${APP_NAME} group update "X" --color blue`);
    }
    const newTitle = args.title ?? (sub === "rename" ? rest[1] : undefined);
    const group = await updateTabGroup(ctx, {
      target,
      newTitle,
      color: args.color,
      collapsed: args.collapsed,
    });
    if (args.json) {
      console.log(JSON.stringify(group, null, 2));
      return;
    }
    console.log(formatGroupHeader(group).trim());
    return;
  }

  if (sub === "remove" || sub === "rm" || sub === "ungroup" || sub === "delete") {
    const target = rest[0];
    if (!target) {
      throw new Error(`Missing group name or ID. Example: ${APP_NAME} group remove "X"`);
    }
    const res = await removeTabGroup(ctx, target, args.closeTabs);
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const action = res.closed ? "Closed" : "Ungrouped";
    console.log(`${action} ${res.tabCount} ${res.tabCount === 1 ? "page" : "pages"} from "${res.title}" (id ${res.groupId})`);
    return;
  }

  throw new Error(
    `Unknown group subcommand "${sub}". Use: list, create, add, open, collapse, update, remove.`,
  );
}

async function cmdProfiles(args: ParsedArgs): Promise<void> {
  const configDir = getHeliumConfigDir();
  const runtimeDir = getRuntimeDir();
  const profiles = listProfiles(configDir);
  const bridges = await discoverBridges(runtimeDir);

  const items = profiles.map((p) => {
    const bridge = bridges.find((b) => b.profileDir === p.dir) || null;
    return {
      dir: p.dir,
      name: p.name,
      bridgeConnected: Boolean(bridge),
      bridgePid: bridge?.pid ?? null,
    };
  });

  if (args.json) {
    console.log(JSON.stringify(items, null, 2));
    return;
  }

  if (items.length === 0) {
    console.log(`No Helium profiles found in ${configDir}`);
    return;
  }

  for (const item of items) {
    const status = item.bridgeConnected
      ? `${GREEN}live${RESET}`
      : `${DIM}offline/unbridged${RESET}`;
    console.log(`  ${BOLD}${item.name}${RESET} ${DIM}(${item.dir})${RESET}  [${status}]`);
  }
}

function resolveSelfBinaryPath(): string {
  const execPath = process.execPath;
  if (!execPath.endsWith("/bun") && !execPath.endsWith("/bun.exe")) {
    return execPath;
  }
  return `${process.env.HOME}/.local/bin/${APP_NAME}`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.nativeHost) {
    await runNativeHost();
    return;
  }

  if (args.version) {
    console.log(`${APP_NAME} ${APP_VERSION}`);
    return;
  }

  if (args.help) {
    printHelp();
    return;
  }

  const cmd = args.command;

  if (!cmd) {
    if (process.stdin.isTTY && process.stdout.isTTY && !args.json) {
      await runInteractive(args.profile, args.all);
    } else {
      await cmdList(args);
    }
    return;
  }

  switch (cmd) {
    case "list":
    case "ls":
      await cmdList(args);
      return;
    case "on":
    case "enable":
      await cmdMutate("on", args);
      return;
    case "off":
    case "disable":
      await cmdMutate("off", args);
      return;
    case "toggle":
    case "t":
      await cmdMutate("toggle", args);
      return;
    case "ui":
    case "interactive":
      await runInteractive(args.profile, args.all);
      return;
    case "groups":
      await cmdGroupList(args);
      return;
    case "group":
    case "g":
      await cmdGroup(args);
      return;
    case "profiles":
      await cmdProfiles(args);
      return;
    case "setup": {
      const result = runSetup({
        binaryPath: resolveSelfBinaryPath(),
        updateFlagsConf: !args.noFlags,
      });
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Installed bridge extension: ${result.extensionDir}`);
      console.log(`Installed native host:      ${result.nativeHostWrapper}`);
      console.log(`Registered host manifest:   ${result.nativeMessagingManifest}`);
      if (!args.noFlags) {
        console.log(
          `Helium flags config:        ${result.flagsConfPath} (${result.flagsUpdated ? "updated" : "already configured"})`,
        );
      }
      if (result.heliumRunningPid) {
        console.log("\nHelium is currently running (pid " + result.heliumRunningPid + ").");
        console.log("To activate live toggling now, either:");
        console.log("  - Restart Helium (loads the bridge automatically in all profiles), OR");
        console.log(
          `  - Open chrome://extensions -> enable Developer mode -> Load unpacked -> ${result.extensionDir}`,
        );
      }
      return;
    }
    case "doctor":
      await runDoctor();
      return;
    case "help":
      printHelp();
      return;
    default:
      throw new Error(`Unknown command "${cmd}". Run "${APP_NAME} --help" for usage.`);
  }
}

main().catch((err) => {
  console.error(`${RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
