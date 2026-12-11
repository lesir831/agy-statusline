# agy-statusline

[English](./README.md) | **简体中文**

专为 **Antigravity CLI (`agy`)** 打造的**纯原生、零依赖、自适应换行**状态栏 —— 基于现代 Node.js ESM (`>= 18`) 实现，内置实时 `tok/s` 与 `TTFT` 采集、`agy` 原生额度展示，以及从桌面宽屏到手机 SSH 竖屏都能严丝合缝贴边对齐的优雅排版。

## 效果预览

彻底告别繁杂的竖线 `│` 分隔；采用类 Knuth-Plass 动态规划均衡分行与左右贴边对齐，消除任意宽度下的尾行孤项与右侧大面积留白：

```text
# 桌面宽屏 (165 列 -> 单行两端对齐)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)   AUTO      󰚩 135.2k  󱔐 120.4k/1M 12%  󱐋 115 tok/s  󰔟 TTFT 2.4s  ● Opus 5h 76% 3h25m  ● Gemini 5h 94% 4h5m

# 笔记本 / 分屏 (120 列 -> 均衡两行两端对齐)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)   AUTO                                   󰚩 135.2k  󱔐 120.4k/1M 12%
󱐋 115 tok/s  󰔟 TTFT 2.4s                                                    ● Opus 5h 76% 3h25m  ● Gemini 5h 94% 4h5m

# 手机横屏 / 平板 (90 列 -> 均衡两行两端对齐)
󰉋 agy-statusline   main +42 -7  ✦ Gemini 4 Neon(XH)   AUTO     󰚩 135.2k  󱔐 120.4k/1M 12%
󱐋 115 tok/s  󰔟 TTFT 2.4s                      ● Opus 5h 76% 3h25m  ● Gemini 5h 94% 4h5m

# 手机竖屏 SSH (62 列 -> 均衡三行两端对齐)
󰉋 agy-statusline   main +42 -7    ✦ Gemini 4 Neon(XH)   AUTO
󰚩 135.2k  󱔐 120.4k/1M 12%            󱐋 115 tok/s  󰔟 TTFT 2.4s
● Opus 5h 76% 3h25m                      ● Gemini 5h 94% 4h5m

# 极窄终端 (48 列 -> 均衡四行两端对齐)
󰉋 agy-statusline                  main +42 -7
✦ Gemini 4 Neon(XH)   AUTO            󰚩 135.2k
󱔐 120.4k/1M 12%       󱐋 115 tok/s  󰔟 TTFT 2.4s
● Opus 5h 76% 3h25m       ● Gemini 5h 94% 4h5m
```

## 核心特性

- **零依赖、免配置开箱即用**：仅依赖 Node.js 内置模块（`node:*`），默认即最佳视觉与功能配置，无需额外配置文件；不读取 OAuth/Keychain、不发起外部网络请求、不做后台版本更新检查。
- **真实 `tok/s` 与 `TTFT` 遥测**：融合实时 `agent_state` 状态机、`cli.log` 尾部零拷贝 SSE 首包微秒时间戳与 `transcript.jsonl` 冷启动兜底，精确展示纯解码速率（`tok/s`）与首字响应延迟（`TTFT`）。
- **均衡自动换行 + 两端贴边对齐**：根据 `agy` 实时传入的 `terminal_width`，先用动态规划求最少行数与最小留白方差，再将多条目行按身份/指标边界锚定到左右两端，手机 SSH 窄屏同样精致规整。
- **精确终端视觉列宽**：完整剥离 CSI/OSC/DCS/ESC 转义序列，基于 `Intl.Segmenter` 按字素簇计算列宽，准确处理 Nerd Font（含 Supplementary PUA 代理对）、中日韩全角字符与 Emoji/VS16 组合。
- **纯原生 `agy` 额度展示**：直接消费 `agy` 通过 `stdin` 传入的实时 `quota` 字段（优先 `Opus 5h` / `Gemini 5h`，缺失时自动回退周额度，并附轻量本地缓存兜底），使用形状+颜色双编码状态点（`●` / `◐` / `○`）兼顾色盲友好。
- **智能 Git 与 Worktree 追踪**：非 Git 目录自动隐藏分支段，兼容刚 `git init` 无提交空仓库与 detached HEAD，按 `transcript.jsonl` 引用频次自动追踪活跃 worktree，支持 `diff --numstat` 及 `main...HEAD` / `master...HEAD` 回退统计。
- **精致 256 色暗色层次**：默认无竖线留白韵律、暗底胶囊模式徽章（`AUTO` / `PLAN` / `YOLO` / `EDITS`），并优雅兼容 16 色、Unicode 与纯 ASCII 终端。

## 一键安装与更新（macOS & Linux 全发行版）

兼容 **macOS**、**Ubuntu / Debian**、**Fedora / RHEL / CentOS / Rocky / Alma**、**Arch / Manjaro**、**openSUSE**、**Alpine Linux**、**Void**、**NixOS** 与 **WSL2**（需要 Node.js `>= 18`；POSIX `/bin/sh` 编写，无 bash 依赖）。

### 远程一键安装 / 更新

```sh
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/install.sh | sh
```

或使用 `wget`：

```sh
wget -qO- https://raw.githubusercontent.com/lesir831/agy-statusline/main/install.sh | sh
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
curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/install.sh | sh -s -- --dir ~/tools/agy-statusline --ref main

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
| `singleLine` | `true` | 宽屏单行、窄屏自动均衡换行；设为 `false` 固定按「身份 / 指标」两层排布 |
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
| `showMode` | `true` | 显示暗底胶囊模式徽章（`AUTO` / `PLAN` / `YOLO` / `EDITS`） |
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
