import { emitKeypressEvents, type Key } from "readline";
import { getExtensions, resolveTargetContext, setExtensionState, type TargetContext } from "./client";
import { getHeliumConfigDir, getRuntimeDir } from "./constants";
import { listProfiles } from "./profiles";
import type { ExtensionInfo } from "./types";

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const GREEN = `${ESC}32m`;
const RED = `${ESC}31m`;
const YELLOW = `${ESC}33m`;
const CYAN = `${ESC}36m`;
const INVERSE = `${ESC}7m`;

export async function runInteractive(initialProfile?: string, includeAllInitial = false): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive mode requires a terminal (TTY). Use `helium-ext list` instead.");
  }

  const configDir = getHeliumConfigDir();
  const runtimeDir = getRuntimeDir();
  const profiles = listProfiles(configDir);
  let ctx: TargetContext = await resolveTargetContext(initialProfile, configDir, runtimeDir);
  let profileIdx = Math.max(
    0,
    profiles.findIndex((p) => p.dir === ctx.profile.dir),
  );
  let includeAll = includeAllInitial;
  let extensions: ExtensionInfo[] = await getExtensions(ctx, { includeAll, configDir });
  let selected = 0;
  let filter = "";
  let filtering = false;
  let statusLine = "";
  let statusIsError = false;
  let busy = false;

  const visible = (): ExtensionInfo[] => {
    if (!filter) return extensions;
    const q = filter.toLowerCase();
    return extensions.filter(
      (e) => e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q),
    );
  };

  const clampCursor = () => {
    const list = visible();
    if (list.length === 0) {
      selected = 0;
    } else if (selected >= list.length) {
      selected = list.length - 1;
    } else if (selected < 0) {
      selected = 0;
    }
  };

  const render = () => {
    clampCursor();
    const list = visible();
    const modeTag =
      ctx.mode === "live"
        ? `${GREEN}live${RESET}`
        : ctx.mode === "offline"
          ? `${CYAN}offline${RESET}`
          : `${YELLOW}bridge not connected${RESET}`;

    const lines: string[] = [];
    lines.push(
      `${BOLD}helium-ext${RESET}  ${ctx.profile.name} ${DIM}(${ctx.profile.dir})${RESET}  [${modeTag}]`,
    );

    if (filtering || filter) {
      lines.push(
        `${DIM}filter:${RESET} ${filter}${filtering ? `${INVERSE} ${RESET}` : ""}`,
      );
    } else {
      lines.push("");
    }

    if (list.length === 0) {
      lines.push(`  ${DIM}No matching extensions${RESET}`);
    } else {
      const termRows = Math.max(10, (process.stdout.rows || 24) - 6);
      const half = Math.floor(termRows / 2);
      const start = Math.max(0, Math.min(selected - half, Math.max(0, list.length - termRows)));
      const end = Math.min(list.length, start + termRows);

      for (let i = start; i < end; i++) {
        const ext = list[i]!;
        const isSel = i === selected;
        const pointer = isSel ? `${CYAN}>${RESET}` : " ";
        const pill = ext.enabled ? `${GREEN}ON ${RESET}` : `${DIM}OFF${RESET}`;
        const nameStr = isSel ? `${BOLD}${ext.name}${RESET}` : ext.name;
        const suffix = ext.isComponent ? ` ${DIM}(built-in)${RESET}` : "";
        const ver = ext.version ? ` ${DIM}v${ext.version}${RESET}` : "";
        lines.push(`${pointer} [${pill}] ${nameStr}${ver}${suffix}`);
      }
    }

    lines.push("");
    if (statusLine) {
      lines.push(statusIsError ? `${RED}${statusLine}${RESET}` : `${DIM}${statusLine}${RESET}`);
    } else {
      lines.push("");
    }
    const profileHint = profiles.length > 1 ? "  p profile" : "";
    lines.push(
      `${DIM}up/down move  space/enter toggle  / filter${profileHint}  r refresh  q quit${RESET}`,
    );

    process.stdout.write(`${ESC}2J${ESC}H` + lines.join("\n") + "\n");
  };

  const refresh = async (nextProfileDir?: string) => {
    busy = true;
    try {
      ctx = await resolveTargetContext(nextProfileDir || ctx.profile.dir, configDir, runtimeDir);
      extensions = await getExtensions(ctx, { includeAll, configDir });
      statusLine = "";
      statusIsError = false;
    } catch (err) {
      statusLine = err instanceof Error ? err.message : String(err);
      statusIsError = true;
    } finally {
      busy = false;
      render();
    }
  };

  const toggleSelected = async () => {
    const list = visible();
    const ext = list[selected];
    if (!ext || busy) return;

    busy = true;
    statusLine = `${ext.enabled ? "Disabling" : "Enabling"} ${ext.name}...`;
    statusIsError = false;
    render();

    try {
      const updated = await setExtensionState(ctx, ext, !ext.enabled, { configDir });
      extensions = extensions.map((e) => (e.id === updated.id ? updated : e));
      statusLine = `${updated.name}: ${updated.enabled ? "ON" : "OFF"}`;
      statusIsError = false;
    } catch (err) {
      statusLine = err instanceof Error ? err.message : String(err);
      statusIsError = true;
    } finally {
      busy = false;
      render();
    }
  };

  await new Promise<void>((resolve) => {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write(`${ESC}?1049h${ESC}?25l`);

    const finish = () => {
      process.stdin.off("keypress", onKeypress);
      process.stdout.off("resize", render);
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore
      }
      process.stdin.pause();
      process.stdout.write(`${ESC}?25h${ESC}?1049l`);
      resolve();
    };

    const onKeypress = (str: string, key: Key) => {
      if (key?.ctrl && key.name === "c") {
        finish();
        return;
      }

      if (filtering) {
        if (key?.name === "escape") {
          filtering = false;
          filter = "";
          selected = 0;
          render();
          return;
        }
        if (key?.name === "return") {
          filtering = false;
          render();
          return;
        }
        if (key?.name === "backspace") {
          filter = filter.slice(0, -1);
          selected = 0;
          render();
          return;
        }
        if (str && !key?.ctrl && !key?.meta && str.length === 1 && str >= " ") {
          filter += str;
          selected = 0;
          render();
        }
        return;
      }

      if (str === "q" || key?.name === "escape") {
        if (filter) {
          filter = "";
          selected = 0;
          render();
          return;
        }
        finish();
        return;
      }

      if (key?.name === "up" || str === "k") {
        selected = Math.max(0, selected - 1);
        render();
        return;
      }

      if (key?.name === "down" || str === "j") {
        selected = Math.min(Math.max(0, visible().length - 1), selected + 1);
        render();
        return;
      }

      if (str === " " || key?.name === "return") {
        void toggleSelected();
        return;
      }

      if (str === "/") {
        filtering = true;
        render();
        return;
      }

      if (str === "r") {
        void refresh();
        return;
      }

      if (str === "a") {
        includeAll = !includeAll;
        void refresh();
        return;
      }

      if (str === "p" && profiles.length > 1) {
        profileIdx = (profileIdx + 1) % profiles.length;
        selected = 0;
        filter = "";
        void refresh(profiles[profileIdx]!.dir);
      }
    };

    process.stdin.on("keypress", onKeypress);
    process.stdout.on("resize", render);
    render();
  });
}
