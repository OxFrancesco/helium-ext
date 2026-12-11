---
name: helium-ext
description: Turn Helium browser extensions on and off and manage Helium tab groups from the terminal with the `hext` (helium-ext) CLI. Use when asked to enable, disable, toggle or list Helium extensions, to open a list of links in Helium, to create a tab group, add pages to one, rename, recolor, collapse or remove it, or when `hext` reports that the bridge is not connected.
---

# helium-ext

`helium-ext` (alias `hext`) controls the Helium browser on Linux. It lives in `~/.local/bin`. Source and README are at https://github.com/OxFrancesco/helium-ext.

Run `hext --help` for the full command list. Add `--json` to any read command when you need to parse the output.

## Check the connection first

```bash
hext profiles
```

Each profile shows `live` or `offline/unbridged`.

- `live` means a small bridge extension inside Helium is connected. Every command works without a restart.
- `offline/unbridged` with Helium closed is fine for extension toggles. The CLI edits the profile's `Preferences` file and the change applies at the next launch. Tab group commands need Helium running.
- `offline/unbridged` while Helium runs means Helium started before the bridge was installed, or that profile has no open window. Opening a window for that profile connects it.

If `hext` is missing or `hext doctor` reports a failed check, build and install from the repo:

```bash
cd ~/repos/helium-ext && bun install && bun run build
install -m 755 dist/helium-ext ~/.local/bin/helium-ext && ln -sf helium-ext ~/.local/bin/hext
hext setup
```

`hext setup` writes `--load-extension=...` into `~/.config/helium-browser-flags.conf`, so the bridge loads in every profile the next time Helium starts through `helium-browser`.

## Restarting Helium

A restart closes the user's tabs. Do it only when the user asked for a result that needs the bridge and there's no other way. Close Helium with SIGTERM so it saves the session, then relaunch with session restore:

```bash
pid=$(pgrep -o -x helium)
kill -TERM "$pid"
while kill -0 "$pid" 2>/dev/null; do sleep 0.5; done
setsid -f uwsm-app -- helium-browser --restore-last-session >/dev/null 2>&1
```

Without `--restore-last-session` Helium opens a new tab page and the old tabs are gone. Tell the user that you restarted it.

## Extensions

```bash
hext list                      # Personal (Default) profile
hext list -p "Profile 1"       # any profile, by display name or directory
hext off dark                  # fuzzy match on name or ID
hext on bitwarden vendi        # several at once
hext toggle dark
```

Helium's built-in uBlock Origin shows as `built-in`. Chromium blocks changing it while Helium runs, so `hext` changes it only when Helium is closed. The bridge extension hides itself from lists unless you pass `-a`.

## Tab groups

```bash
hext groups --tabs
hext group create "Reading" https://a.example https://b.example --color blue
hext group add "Reading" --file links.txt --collapsed     # creates the group if missing
printf '%s\n' "$url1" "$url2" | hext group add "Reading" --stdin
hext group update "Reading" --title "Later" --color cyan
hext group collapse "Reading"
hext group open "Reading"
hext group remove "Reading"            # ungroups, tabs stay open
hext group remove "Reading" --close    # closes the tabs
```

- `group add` skips URLs already in the group. Pass `--allow-duplicates` to keep them.
- With 10 or more URLs, `hext` opens tabs 5 at a time and puts each one to sleep after its URL loads, so a large import doesn't fill RAM. `--no-discard` keeps them loaded, `--discard` sleeps smaller batches too.
- URL files take one URL per line. Lines starting with `#` are ignored.
- Colors are grey, blue, red, yellow, green, pink, purple, cyan and orange.

When links come from another tool (Telegram, a web page, a file), write them to a temp file and pass `--file`. Don't paste them into the shell command, because URLs can contain characters the shell expands.

## When something fails

- "the live bridge is not connected" means Helium is running without the bridge. See "Restarting Helium" above, or ask the user to load `~/.local/share/helium-ext/extension` unpacked from `chrome://extensions`.
- `hext doctor` checks every installed piece and prints the fix for each failed one.
- Live sockets live in `$XDG_RUNTIME_DIR/helium-ext/`, one per connected profile.
