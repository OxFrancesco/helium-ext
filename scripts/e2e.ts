import assert from "assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");
const BIN = join(ROOT, "dist", "helium-ext");

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: Record<string, string>): RunResult {
  const proc = Bun.spawnSync([BIN, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(150);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  assert(existsSync(BIN), `Compiled binary missing at ${BIN}. Run "bun run build" first.`);

  const tmp = mkdtempSync("/tmp/helium-ext-e2e-");
  let heliumProc: Bun.Subprocess | null = null;

  try {
    const configDir = join(tmp, "config");
    const dataDir = join(tmp, "data");
    const runtimeDir = join(tmp, "runtime");
    const flagsConf = join(tmp, "helium-browser-flags.conf");
    const alphaDir = join(tmp, "alpha-ext");
    const betaDir = join(tmp, "beta-ext");

    mkdirSync(configDir, { recursive: true });
    mkdirSync(alphaDir, { recursive: true });
    mkdirSync(betaDir, { recursive: true });

    writeFileSync(
      join(alphaDir, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "Alpha Tool", version: "1.2.0" }, null, 2),
    );
    writeFileSync(
      join(betaDir, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "Beta Helper", version: "2.0.1" }, null, 2),
    );

    const env = {
      HELIUM_CONFIG_DIR: configDir,
      HELIUM_EXT_DATA_DIR: dataDir,
      HELIUM_EXT_RUNTIME_DIR: runtimeDir,
      HELIUM_FLAGS_CONF: flagsConf,
    };

    // 1. Setup
    console.log("1. Testing setup...");
    const setupRes = runCli(["setup", "--json"], env);
    assert.strictEqual(setupRes.exitCode, 0, `setup failed: ${setupRes.stderr}`);
    const setupJson = JSON.parse(setupRes.stdout);
    assert(existsSync(join(setupJson.extensionDir, "manifest.json")));
    assert(existsSync(join(setupJson.extensionDir, "background.js")));
    assert(existsSync(setupJson.nativeHostWrapper));
    assert(existsSync(setupJson.nativeMessagingManifest));
    assert(readFileSync(flagsConf, "utf8").includes(`--load-extension=${setupJson.extensionDir}`));

    // Re-running setup should be idempotent
    const setupRes2 = runCli(["setup", "--json"], env);
    assert.strictEqual(setupRes2.exitCode, 0);
    assert.strictEqual(JSON.parse(setupRes2.stdout).flagsUpdated, false);

    // 2. Launch isolated Helium with bridge + Alpha + Beta
    console.log("2. Launching isolated Helium instance...");
    const startHelium = (loadExts: string[]) =>
      Bun.spawn(
        [
          "/opt/helium-browser-bin/helium",
          `--user-data-dir=${configDir}`,
          `--load-extension=${loadExts.join(",")}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--headless=new",
          "about:blank",
        ],
        {
          env: { ...process.env, ...env },
          stdout: "ignore",
          stderr: "pipe",
        },
      );

    heliumProc = startHelium([setupJson.extensionDir, alphaDir, betaDir]);

    await waitFor(() => {
      if (!existsSync(runtimeDir)) return false;
      const socks = readdirSync(runtimeDir).filter((f) => f.endsWith(".sock"));
      if (socks.length === 0) return false;
      const listRes = runCli(["list", "--json"], env);
      if (listRes.exitCode !== 0) return false;
      try {
        const parsed = JSON.parse(listRes.stdout);
        return parsed.mode === "live" && parsed.extensions.some((e: { name: string }) => e.name === "Alpha Tool");
      } catch {
        return false;
      }
    }, 15000);

    // 3. Test live list & profiles
    console.log("3. Testing live list, profiles, and doctor...");
    const profRes = runCli(["profiles", "--json"], env);
    assert.strictEqual(profRes.exitCode, 0, profRes.stderr);
    const profiles = JSON.parse(profRes.stdout);
    assert(profiles.some((p: { dir: string; bridgeConnected: boolean }) => p.dir === "Default" && p.bridgeConnected));

    const listRes = runCli(["list", "--json"], env);
    assert.strictEqual(listRes.exitCode, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout);
    assert.strictEqual(listJson.mode, "live");
    assert(listJson.extensions.some((e: { name: string; enabled: boolean }) => e.name === "Alpha Tool" && e.enabled));
    assert(listJson.extensions.some((e: { name: string; enabled: boolean }) => e.name === "Beta Helper" && e.enabled));
    assert(!listJson.extensions.some((e: { name: string }) => e.name === "Helium Ext Bridge"));

    // 4. Live off, filter --off, toggle multiple, live on
    console.log("4. Testing live off / toggle / on...");
    const offRes = runCli(["off", "alpha", "--json"], env);
    assert.strictEqual(offRes.exitCode, 0, offRes.stderr);
    assert.strictEqual(JSON.parse(offRes.stdout).results[0].extension.enabled, false);

    const onlyOffRes = runCli(["list", "--off", "--json"], env);
    assert.strictEqual(onlyOffRes.exitCode, 0);
    const onlyOffNames = JSON.parse(onlyOffRes.stdout).extensions.map((e: { name: string }) => e.name);
    assert.deepStrictEqual(onlyOffNames, ["Alpha Tool"]);

    const toggleRes = runCli(["toggle", "alpha", "beta", "--json"], env);
    assert.strictEqual(toggleRes.exitCode, 0, toggleRes.stderr);
    const toggleJson = JSON.parse(toggleRes.stdout);
    assert.strictEqual(toggleJson.results[0].extension.name, "Alpha Tool");
    assert.strictEqual(toggleJson.results[0].extension.enabled, true);
    assert.strictEqual(toggleJson.results[1].extension.name, "Beta Helper");
    assert.strictEqual(toggleJson.results[1].extension.enabled, false);

    const onRes = runCli(["on", "beta", "--json"], env);
    assert.strictEqual(onRes.exitCode, 0, onRes.stderr);
    assert.strictEqual(JSON.parse(onRes.stdout).results[0].extension.enabled, true);

    // 5. Built-in uBlock live error message check
    console.log("5. Testing built-in component guard while running...");
    const ubLiveRes = runCli(["off", "ublock"], env);
    assert.strictEqual(ubLiveRes.exitCode, 1);
    assert(ubLiveRes.stderr.includes("built-in Helium component extension"));

    // 5b. Tab groups create, list, add (with dedupe), file import + discard, update, remove
    console.log("5b. Testing tab group create, add, file import, discard, update, remove...");
    const grpCreate = runCli(
      [
        "group",
        "create",
        "Reading",
        "https://example.com/a",
        "https://example.com/b",
        "--color",
        "blue",
        "--collapsed",
        "--json",
      ],
      env,
    );
    assert.strictEqual(grpCreate.exitCode, 0, grpCreate.stderr);
    const grpCreateJson = JSON.parse(grpCreate.stdout);
    assert.strictEqual(grpCreateJson.group.title, "Reading");
    assert.strictEqual(grpCreateJson.group.color, "blue");
    assert.strictEqual(grpCreateJson.group.collapsed, true);
    assert.strictEqual(grpCreateJson.added, 2);

    const grpAdd = runCli(
      [
        "group",
        "add",
        "Reading",
        "https://example.com/b",
        "https://example.com/c",
        "--json",
      ],
      env,
    );
    assert.strictEqual(grpAdd.exitCode, 0, grpAdd.stderr);
    const grpAddJson = JSON.parse(grpAdd.stdout);
    assert.strictEqual(grpAddJson.created, false);
    assert.strictEqual(grpAddJson.added, 1);
    assert.strictEqual(grpAddJson.skipped, 1);
    assert.strictEqual(grpAddJson.group.tabs.length, 3);

    const urlsFile = join(tmp, "urls.txt");
    writeFileSync(
      urlsFile,
      [
        "# Sample links",
        "https://example.com/one",
        "https://example.com/two",
        "https://example.com/one",
      ].join("\n") + "\n",
    );
    const grpFromFile = runCli(
      [
        "group",
        "add",
        "BulkX",
        "--file",
        urlsFile,
        "--color",
        "cyan",
        "--collapsed",
        "--discard",
        "--json",
      ],
      env,
    );
    assert.strictEqual(grpFromFile.exitCode, 0, grpFromFile.stderr);
    const grpFromFileJson = JSON.parse(grpFromFile.stdout);
    assert.strictEqual(grpFromFileJson.created, true);
    assert.strictEqual(grpFromFileJson.added, 2);
    assert.strictEqual(grpFromFileJson.skipped, 1);
    assert(grpFromFileJson.group.tabs.every((t: { url: string }) => t.url.startsWith("https://example.com/")));

    const grpList = runCli(["groups", "--tabs", "--json"], env);
    assert.strictEqual(grpList.exitCode, 0, grpList.stderr);
    const grpListJson = JSON.parse(grpList.stdout);
    assert.strictEqual(grpListJson.groups.length, 2);

    const grpUpdate = runCli(
      ["group", "update", "Reading", "--title", "Refs", "--color", "green", "--expanded", "--json"],
      env,
    );
    assert.strictEqual(grpUpdate.exitCode, 0, grpUpdate.stderr);
    const grpUpdateJson = JSON.parse(grpUpdate.stdout);
    assert.strictEqual(grpUpdateJson.title, "Refs");
    assert.strictEqual(grpUpdateJson.color, "green");
    assert.strictEqual(grpUpdateJson.collapsed, false);

    const grpRemove = runCli(["group", "remove", "Refs", "--close", "--json"], env);
    assert.strictEqual(grpRemove.exitCode, 0, grpRemove.stderr);
    assert.strictEqual(JSON.parse(grpRemove.stdout).closed, true);

    const grpListAfter = JSON.parse(runCli(["groups", "--json"], env).stdout);
    assert.strictEqual(grpListAfter.groups.length, 1);
    assert.strictEqual(grpListAfter.groups[0].title, "BulkX");

    // 6. Shut down Helium and verify clean socket cleanup
    console.log("6. Shutting down Helium and testing offline toggle (including uBlock)...");
    heliumProc.kill("SIGTERM");
    await heliumProc.exited;
    heliumProc = null;

    await waitFor(() => {
      const socks = existsSync(runtimeDir)
        ? readdirSync(runtimeDir).filter((f) => f.endsWith(".sock"))
        : [];
      return socks.length === 0;
    }, 5000);

    const offlineList = runCli(["list", "--json"], env);
    assert.strictEqual(offlineList.exitCode, 0, offlineList.stderr);
    assert.strictEqual(JSON.parse(offlineList.stdout).mode, "offline");

    const ubOffRes = runCli(["off", "ublock", "--json"], env);
    assert.strictEqual(ubOffRes.exitCode, 0, ubOffRes.stderr);
    assert.strictEqual(JSON.parse(ubOffRes.stdout).results[0].extension.enabled, false);

    // 7. Relaunch Helium and confirm offline disable actually took effect inside Helium!
    console.log("7. Relaunching Helium to verify offline change persisted...");
    heliumProc = startHelium([setupJson.extensionDir, alphaDir, betaDir]);
    await waitFor(() => {
      const r = runCli(["list", "--json"], env);
      if (r.exitCode !== 0) return false;
      try {
        const j = JSON.parse(r.stdout);
        return j.mode === "live";
      } catch {
        return false;
      }
    }, 15000);

    const postRestart = JSON.parse(runCli(["list", "--json"], env).stdout);
    const ubAfter = postRestart.extensions.find((e: { name: string }) => e.name === "uBlock Origin");
    assert(ubAfter, "uBlock Origin missing after restart");
    assert.strictEqual(ubAfter.enabled, false, "Expected uBlock Origin to remain disabled after restart");

    console.log("ALL E2E CHECKS PASSED!");
  } finally {
    if (heliumProc) {
      heliumProc.kill("SIGTERM");
      await heliumProc.exited;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
