# agy-statusline

**English** | [简体中文](./README.zh-CN.md)

A pure-native, zero-dependency, responsive statusline for **Antigravity CLI (`agy`)** — built with modern Node.js ESM (`>= 18`), live `tok/s` & `TTFT` telemetry, native `agy` quota display, and balanced full-width auto-wrapping from ultrawide monitors down to mobile SSH terminals.

## Visual Showcase

Zero vertical pipe (`│`) clutter. Balanced Knuth-Plass-style multi-row wrapping with left–right edge alignment eliminates ragged trailing whitespace on every screen width:

```text
# Desktop wide (165 cols -> 1 full-width line)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)   AUTO      󰚩 135.2k  󱔐 120.4k/1M 12%  󱐋 115 tok/s  󰔟 TTFT 2.4s  ● Opus 5h 76% 3h25m  ● Gemini 5h 94% 4h5m

# Split pane / laptop (120 cols -> 2 balanced full-width lines)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)   AUTO                                   󰚩 135.2k  󱔐 120.4k/1M 12%
󱐋 115 tok/s  󰔟 TTFT 2.4s                                                    ● Opus 5h 76% 3h25m  ● Gemini 5h 94% 4h5m

# Phone landscape / tablet (90 cols -> 2 balanced full-width lines)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)   AUTO     󰚩 135.2k  󱔐 120.4k/1M 12%
󱐋 115 tok/s  󰔟 TTFT 2.4s                      ● Opus 5h 76% 3h25m  ● Gemini 5h 94% 4h5m

# Phone portrait SSH (62 cols -> 3 balanced full-width lines)
󰉋 agy-statusline   main +42 -7    ✦ Gemini 4 Neon(XH)   AUTO
󰚩 135.2k  󱔐 120.4k/1M 12%            󱐋 115 tok/s  󰔟 TTFT 2.4s
● Opus 5h 76% 3h25m                      ● Gemini 5h 94% 4h5m

# Ultra-narrow SSH (48 cols -> 4 balanced full-width lines)
󰉋 agy-statusline                  main +42 -7
✦ Gemini 4 Neon(XH)   AUTO            󰚩 135.2k
󱔐 120.4k/1M 12%       󱐋 115 tok/s  󰔟 TTFT 2.4s
● Opus 5h 76% 3h25m       ● Gemini 5h 94% 4h5m
```

## Features

- **Zero Dependencies & Zero Config**: Pure Node.js built-ins only (`node:*`). Out-of-the-box defaults require no config file, no OAuth/Keychain access, no external network calls, and no update-check pings.
- **Live `tok/s` & `TTFT` Telemetry**: Combines a real-time `agent_state` state machine, sub-millisecond tail parsing of `cli.log` SSE first-chunk timestamps, and `transcript.jsonl` cold-start fallback for accurate decode throughput (`tok/s`) and Time-To-First-Token (`TTFT`).
- **Balanced Auto-Wrap & Edge Justification**: Dynamic-programming line breaking minimizes row count and avoids lonely trailing orphan items; every multi-item row aligns flush from left edge to right edge based on `agy`'s live `terminal_width`.
- **Accurate Terminal Width Engine**: Strips CSI/OSC/DCS/ESC ANSI sequences and measures grapheme clusters via `Intl.Segmenter` — accurately handling Nerd Font BMP & Supplementary PUA surrogate pairs, CJK/fullwidth characters, and Emoji/VS16 sequences.
- **Native `agy` Quota Display**: Reads `agy`'s native `stdin.quota` buckets (`3p-5h`, `gemini-5h`, with weekly fallback and lightweight local snapshot cache) and renders dual-encoded status dots (`●` / `◐` / `○`) for colorblind-friendly glanceability.
- **Smart Git & Worktree Awareness**: Cleanly hides branch segments outside Git repositories, supports fresh `git init` empty repos and detached HEADs, tracks the active linked worktree from `transcript.jsonl`, and computes `diff --numstat` (with `main...HEAD` / `master...HEAD` fallback).
- **Refined 256-Color Dark Palette**: Clean typographic hierarchy without vertical bars, dark-tinted mode pills (`AUTO`, `PLAN`, `YOLO`, `EDITS`), and graceful 16-color / Unicode / ASCII fallbacks.

## Quick Install / Update (macOS & Linux)

Works out of the box on **macOS**, **Ubuntu / Debian**, **Fedora / RHEL / CentOS / Rocky / Alma**, **Arch / Manjaro**, **openSUSE**, **Alpine Linux**, **Void**, **NixOS**, and **WSL2** (requires Node.js `>= 18`).

### One-command install or update

```sh
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/install.sh | sh
```

Or with `wget`:

```sh
wget -qO- https://raw.githubusercontent.com/lesir831/agy-statusline/main/install.sh | sh
```

> Re-running the same command updates an existing installation in place (`~/.local/share/agy-statusline` by default). Falls back automatically to tarball download when `git` is not installed.

### Install from a local clone

```sh
git clone https://github.com/lesir831/agy-statusline.git
cd agy-statusline
./install.sh
```

### Installer options

```sh
# Custom install directory or branch/tag
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/install.sh | sh -s -- --dir ~/tools/agy-statusline --ref main

# Also generate an optional user override config file
./install.sh --init-config
```

### Reload an active `agy` session immediately

New `agy` sessions pick up `~/.gemini/antigravity-cli/settings.json` automatically. To apply immediately in an already-running session, run the short `/statusline` command printed by the installer (e.g. for default remote install):

```text
/statusline ~/.local/share/agy-statusline/run
```

## Visual Preview

Preview layouts and colors across widths anytime without modifying local caches:

```sh
# Default breakpoint suite: 165, 120, 90, 62, 48
~/.local/share/agy-statusline/run --preview

# Single custom width (e.g., 62 columns)
~/.local/share/agy-statusline/run --preview 62
```

## Configuration (Optional)

`agy-statusline` works **zero-config** by default. If you want to customize any field, create an optional override file:

```sh
~/.local/share/agy-statusline/run --init-config
~/.local/share/agy-statusline/run --config-path
```

Configuration merges in priority order: `config.default.json` → `~/.gemini/antigravity-cli/agy-statusline.json` → `<cwd>/agy-statusline.json`.

Key `display` options:

| Key | Default | Description |
| --- | --- | --- |
| `singleLine` | `true` | Keep 1 line on wide terminals and auto-wrap when narrow; `false` always splits identity & metrics rows |
| `autoWrap` | `true` | Dynamically wrap rows using `agy`'s live `terminal_width` |
| `justify` | `true` | Anchor multi-item rows flush left-to-right (eliminates dead right whitespace) |
| `separator` | `"space"` | Segment separator style: `"space"` (default, no pipes), `"dot"` (`·`), or `"pipe"` (`│`) |
| `wrapMargin` | `2` | Horizontal right-edge safety margin in columns |
| `colorDepth` | `256` | Terminal color depth: `256` or `16` |
| `unicode` | `true` | Use Unicode symbols (`✦`, `●`, `◐`, `○`, `━`) |
| `useNerdFonts` | `true` | Use Nerd Font glyphs (falls back to Unicode/ASCII when `false`) |
| `showCurrentDir` | `true` | Show workspace directory name |
| `showGitBranch` | `true` | Show Git branch and `+added -deleted` line counts (hidden outside Git repos) |
| `showModel` | `true` | Show simplified model name (e.g. `Gemini 4 Neon(XH)`) |
| `showMode` | `true` | Show tinted mode pill (`AUTO` / `PLAN` / `YOLO` / `EDITS`) |
| `showSubagents` | `true` | Show count of currently running subagents |
| `showPlan` | `false` | Show subscription plan tier |
| `showUsername` | `false` | Show account/system username |
| `showTokenBar` | `true` | Show total session tokens |
| `showContext` | `true` | Show context window usage and percentage |
| `showProgressBars` | `false` | Show slim 5-cell progress bars (`━─`) next to context and quotas |
| `showSpeed` | `true` | Show live/persisted output throughput (`tok/s`) |
| `showTtft` | `true` | Show Time-To-First-Token (`TTFT`) |
| `showQuota` | `true` | Show native `agy` quota windows |
| `showCost` | `false` | Show estimated session USD cost |
| `quotaWindows` | `["3p-5h", "gemini-5h"]` | Ordered quota buckets (automatically falls back to weekly if 5h is absent) |

`thresholds` controls warning/critical colors (`warning: 0.7`, `critical: 0.9`).

## Uninstall

```sh
# Remove statusLine from settings.json
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/uninstall.sh | sh

# Remove statusLine + installed directory + local cache
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/uninstall.sh | sh -s -- --purge
```

Inside an active `agy` session, run `/statusline delete` to revert immediately.

## Development & Testing

```sh
npm test
npm run preview
```

## License

[MIT](./LICENSE)
