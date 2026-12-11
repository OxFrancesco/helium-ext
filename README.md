# helium-ext

A CLI for the [Helium](https://helium.computer) browser on Linux. It turns extensions on and off and manages tab groups from the terminal, with no browser restart.

```bash
hext                      # interactive picker: arrows or j/k, space to toggle, / to filter, p for profile
hext off dark             # disable Dark Reader
hext on bitwarden vendi
hext group add "Reading" --file links.txt --color blue --collapsed
```

## How it works

`hext setup` installs a small MV3 extension, Helium Ext Bridge, and registers the `helium-ext` binary as its native messaging host. When Helium starts, the bridge launches the host, and the host opens a Unix socket for that profile in `$XDG_RUNTIME_DIR/helium-ext/`. CLI commands go through the socket to `chrome.management` and `chrome.tabGroups`. Nothing keeps running after Helium exits.

When Helium is closed, extension toggles edit the profile's `Preferences` file instead. That is also the only way to turn off Helium's built-in uBlock Origin, which Chromium protects from `chrome.management` while the browser runs.

Setup also adds `--load-extension=...` to `~/.config/helium-browser-flags.conf`, which the `helium-browser` launcher reads, so the bridge loads in every profile.

## Install

Needs [Bun](https://bun.sh) and Helium installed at `/opt/helium-browser-bin` (the Arch `helium-browser-bin` package).

```bash
git clone https://github.com/OxFrancesco/helium-ext.git
cd helium-ext
bun install
bun run build
install -m 755 dist/helium-ext ~/.local/bin/helium-ext
ln -sf helium-ext ~/.local/bin/hext
hext setup
```

Restart Helium once afterwards. To skip the restart, open `chrome://extensions`, turn on Developer mode and load `~/.local/share/helium-ext/extension` unpacked.

`hext doctor` checks each installed piece and prints a fix for anything missing.

## Commands

```
hext list [-p <profile>] [--on|--off]   List extensions
hext on|off|toggle <name|id>...         Fuzzy match on name or ID
hext profiles                           Profiles and bridge status

hext groups [--tabs]
hext group create <name> [url...] [--file <path>] [--stdin] [--color <c>] [--collapsed]
hext group add <name|id> [url...]       Same options; creates the group if missing, skips duplicates
hext group open|collapse <name|id>
hext group update <name|id> [--title <new>] [--color <c>]
hext group remove <name|id> [--close]

hext setup | doctor
```

`-p` takes a profile's display name or directory (`"Personal"`, `"Profile 1"`). Read commands take `--json`. With 10 or more URLs, `group add` opens tabs 5 at a time and puts each to sleep once its URL loads; `--no-discard` turns that off.

Run `hext --help` for every flag.

## Agent skill

[`skills/helium-ext/SKILL.md`](skills/helium-ext/SKILL.md) teaches coding agents (Claude Code, Codex, Devin, Pi) to use the CLI. Link it into your global skills folder:

```bash
ln -s "$PWD/skills/helium-ext" ~/.agents/skills/helium-ext
```

## Test

```bash
bun run build && bun run test:e2e
```

The test starts an isolated headless Helium with a temporary profile and runs every command against it, live and offline. Your real profiles are not touched.

## License

MIT
