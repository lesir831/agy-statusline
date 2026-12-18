# agy-statusline

[English](./README.md) | **简体中文**

专为 **Antigravity CLI (`agy`)** 打造的**纯原生、零依赖、自适应换行**状态栏 —— 基于现代 Node.js ESM (`>= 18`) 实现，内置实时 `tok/s` 与 `TTFT` 采集、`agy` 原生额度展示，以及从桌面宽屏到手机 SSH 竖屏都能严丝合缝贴边对齐的优雅排版。

## 效果预览

彻底告别繁杂的竖线 `│` 分隔；采用**静动分层 + 左右双翼垂直对齐算法**，稳定信息居上、实时指标居下，每行保持最左端与最右端贴边对齐、中间留白清爽，并在 2 行 / 3 行下自动微调文案密度与翼内间距，让左右两侧边缘呈现规整的垂直观感：

```text
# 桌面宽屏 (120 列 -> 2 行静动分层，左右双翼贴边且垂直对齐)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)                               ● Opus 76% 3h25m  ● Gemini 94% 4h5m
󱔐 Context 412.9k/512k 79%      󰚩 Tokens 73.9M                                       󱐋 Speed 159 tok/s      󰔟 TTFT 6.1s

# 分屏 / 平板 (90 列 -> 3 行静动分层：静态 -> 额度 -> 实时动态)
󰉋 agy-statusline   main +42 -7                                      ✦ Gemini 4 Neon(XH)
● Opus 5h 76% 3h25m                                                 ● Gemini 5h 94% 4h5m
󱔐 Ctx 412.9k/512k 79%   󰚩 73.9M                                     󱐋 159 tok/s   󰔟 6.1s

# 手机竖屏 SSH (62 列 -> 3 行紧凑双翼贴边)
󰉋 agy-statusline   main +42 -7          ✦ Gemini 4 Neon(XH)
● Opus 5h 76% 3h25m                     ● Gemini 5h 94% 4h5m
󱔐 Ctx 412.9k/512k 79%  󰚩 73.9M           󱐋 159 tok/s  󰔟 6.1s

# 极窄终端 (48 列 -> 4 行自适应)
󰉋 agy-statusline                  main +42 -7
✦ Gemini 4 Neon(XH)
● Opus 5h 76% 3h25m       ● Gemini 5h 94% 4h5m
󱔐 412.9k/512k 79% 󰚩 73.9M   󱐋 159 tok/s 󰔟 6.1s
```

## 核心特性

- **零依赖、免配置开箱即用**：仅依赖 Node.js 内置模块（`node:*`），内置即最佳默认样式，无需额外配置文件，不发起外部网络请求。
- **实时用量、`tok/s` 与 `TTFT` 采集**：直读本地会话 SQLite WAL 元数据并辅以 `transcript.jsonl` / `cli.log` 兜底，实时采集累计 Token、当前 Context 占用、纯解码速率（`tok/s`）与精确首字响应时间（`TTFT`）。
- **静动分层 + 左右双翼垂直对齐**：运行中不常变动的目录、分支、模型与额度固定在上层，高频跳动的 Context / Token / `tok/s` / `TTFT` 置于底层；每行严格保持最左端与最右端贴边对齐、中间一片干净留白，并在 2 行 / 3 行下通过文案变体与安全翼内间距自动拉齐左右双翼的垂直边界。
- **精确终端视觉列宽**：完整剥离 CSI/OSC/DCS/ESC 转义序列，基于 `Intl.Segmenter` 按字素簇计算列宽，准确处理 Nerd Font（含 Supplementary PUA 代理对）、中日韩全角字符与 Emoji/VS16 组合。
- **纯原生 `agy` 额度展示**：直接消费 `agy` 通过 `stdin` 传入的实时 `quota` 字段（优先 `Opus 5h` / `Gemini 5h`，缺失时自动回退周额度，并附轻量本地缓存兜底），使用形状+颜色双编码状态点（`●` / `◐` / `○`）兼顾色盲友好。
- **实时 Git 与 Worktree 追踪**：非 Git 目录自动隐藏分支段，兼容刚 `git init` 无提交空仓库与 detached HEAD，按近期引用优先追踪活跃 worktree，实时统计已暂存、未暂存与新建未跟踪文本文件的 `+新增 -删除` 行数（含 `main...HEAD` / `master...HEAD` 回退）。
- **精致 256 色暗色层次**：默认无竖线留白韵律、暗底胶囊特殊模式徽章（`PLAN` / `YOLO` / `EDITS`），并优雅兼容 16 色、Unicode 与纯 ASCII 终端。

## 一键安装与更新（macOS & Linux 全发行版）

兼容 **macOS**、**Ubuntu / Debian**、**Fedora / RHEL / CentOS / Rocky / Alma**、**Arch / Manjaro**、**openSUSE**、**Alpine Linux**、**Void**、**NixOS** 与 **WSL2**（需要 Node.js `>= 18`；POSIX `/bin/sh` 编写，无 bash 依赖）。

### 远程一键安装 / 更新

```sh
curl -fsSL https://s.lesir.cc/agy-statusline | sh
```

或使用 `wget`：

```sh
wget -qO- https://s.lesir.cc/agy-statusline | sh
```

> 重复执行同一条命令即可原地拉取最新更新（默认安装到 `~/.local/share/agy-statusline`）。即使极简容器/服务器未安装 `git`，脚本也会自动回退为 `tar.gz` 压缩包下载安装。

### 从本地源码仓库安装

```sh
git clone https://github.com/lesir831/agy-statusline.git
cd agy-statusline
./install.sh
```

### 安装脚本可选参数

```sh
# 自定义安装目录或分支/标签
curl -fsSL https://s.lesir.cc/agy-statusline | sh -s -- --dir ~/tools/agy-statusline --ref main

# 同时生成可选用户覆盖配置文件
./install.sh --init-config
```

### 当前运行中的 `agy` 会话立即生效

新启动的 `agy` 会自动读取 `~/.gemini/antigravity-cli/settings.json`。若想让**正在运行**的会话立刻切换，在 `agy` 中执行安装脚本输出的一行短命令即可（例如默认远程安装路径）：

```text
/statusline ~/.local/share/agy-statusline/run
```

## 终端效果预览

随时在终端预览不同宽度下的真实渲染效果（不会污染本地缓存）：

```sh
# 预览默认宽度组：165 / 120 / 90 / 62 / 48
~/.local/share/agy-statusline/run --preview

# 预览指定宽度（例如 62 列）
~/.local/share/agy-statusline/run --preview 62
```

## 配置说明（默认免配置，按需覆盖）

默认无需任何外部配置文件即可达到最佳展示效果。如需微调个别开关，可生成可选覆盖配置：

```sh
~/.local/share/agy-statusline/run --init-config
~/.local/share/agy-statusline/run --config-path
```

配置按优先级深度合并：`config.default.json` → `~/.gemini/antigravity-cli/agy-statusline.json` → `<cwd>/agy-statusline.json`（项目级覆盖）。

常用 `display` 配置项：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `singleLine` | `false` | 默认静动分层左右双翼对齐排布；设为 `true` 切回经典单行自动换行模式 |
| `autoWrap` | `true` | 根据 `agy` 实时传入的 `terminal_width` 自动换行 |
| `justify` | `true` | 多条目行左右贴边对齐，消除右侧大面积留白 |
| `separator` | `"space"` | 段间分隔样式：`"space"`（默认无竖线）、`"dot"`（`·`）、`"pipe"`（`│`） |
| `wrapMargin` | `2` | 右侧安全留白列数 |
| `colorDepth` | `256` | 色深：`256` 或 `16` |
| `unicode` | `true` | 启用 Unicode 符号（`✦` / `●` / `◐` / `○` / `━`） |
| `useNerdFonts` | `true` | 启用 Nerd Font 图标（关闭后回退到 Unicode/ASCII 图标） |
| `showCurrentDir` | `true` | 显示当前目录名 |
| `showGitBranch` | `true` | 显示 Git 分支与 `+新增 -删除` 行数（非 Git 目录自动隐藏） |
| `showModel` | `true` | 显示精简模型名称（如 `Gemini 4 Neon(XH)`） |
| `showMode` | `true` | 仅在特殊模式下显示暗底胶囊徽章（`PLAN` / `YOLO` / `EDITS`） |
| `showSubagents` | `true` | 有运行中子智能体时显示数量 |
| `showPlan` | `false` | 显示订阅套餐层级 |
| `showUsername` | `false` | 显示用户名 |
| `showTokenBar` | `true` | 显示会话总 Token 数 |
| `showContext` | `true` | 显示上下文窗口用量与百分比 |
| `showProgressBars` | `false` | 在上下文与额度旁显示细进度条（`━─`） |
| `showSpeed` | `true` | 显示输出速率（`tok/s`） |
| `showTtft` | `true` | 显示首字响应时间（`TTFT`） |
| `showQuota` | `true` | 显示原生 `agy` 额度 |
| `showCost` | `false` | 显示会话预估费用（`$X.XX`） |
| `quotaWindows` | `["3p-5h", "gemini-5h"]` | 展示的额度窗口顺序（5h 缺失时自动回退到周额度） |

`thresholds` 控制预警/危急着色阈值，默认 `warning: 0.7`、`critical: 0.9`。

## 卸载

```sh
# 仅从 settings.json 移除 statusLine
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/uninstall.sh | sh

# 彻底卸载（同时删除安装目录与本地缓存）
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/uninstall.sh | sh -s -- --purge
```

在运行中的 `agy` 会话内可执行 `/statusline delete` 立即恢复默认状态栏。

## 本地开发与测试

```sh
npm test
npm run preview
```

## 开源协议

[MIT](./LICENSE)
