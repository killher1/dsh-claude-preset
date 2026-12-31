# dsh-claude-preset

> **中文** | [English](#english)

为 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 打造的 **Claude Code 智能体预设插件**。  
将 Claude Code 的行为系统提示词、11 项核心工具描述（其中 `pwsh`/`bash` 采用原生描述 + 追加合并，保留沙箱与提权规则；`glob`/`grep` 保持原生以保留溢出写盘）、Plan Mode 规划结构与 9 段式上下文压缩无缝接入 DSH，同时保留 DSH 原生的沙箱策略、扩展工具与运行时上下文。

---

## 实测对比（DeepSeek V4.1 1017）

在同一模型、同一提示词任务（制作“鹈鹕骑自行车”交互网页）下的实测结果：

| 指标 | 标准模式 | 插件模式 (`dsh-claude-preset`) | 提升幅度 |
| --- | --- | --- | --- |
| **任务总耗时** | 11 分 26 秒 (686s) | **6 分 23 秒 (383s)** | **快 44.2%** |
| **Token 总用量** | 5,370,913 tok | **2,292,784 tok** | **省 57.3%** |
| **输出 Token** | 83,010 tok | **56,574 tok** | **省 31.8%** |

---

## 下载与安装使用

### 方式一：在 DSH 官方插件界面直接添加（推荐）

打开 DeepSeek Harness → 左侧 **「插件」** → 右上角 **「+ 添加插件」**，在输入框中填写 `dsh-claude-preset`，点击 **「安装」** 即可（也可以直接填写本仓库地址）：

### 方式二：从 GitHub 克隆后本地安装

```bash
git clone https://github.com/killher1/dsh-claude-preset.git
dsh plugin --profile web add ./dsh-claude-preset
```

Windows PowerShell 可直接传入本地绝对路径：

```powershell
dsh plugin --profile web add D:\path\to\dsh-claude-preset
```

### 方式三：通过 CLI 从 npm 安装

```bash
dsh plugin --profile web add dsh-claude-preset
```

> 若只用于命令行环境，可将 `--profile web` 替换为目标 profile 或省略。

### 启用插件

1. 安装完成后，**重启 `dsh web`**（或重启 DSH 服务），让 Host 与浏览器客户端加载新插件。
2. 新建会话时，在智能体预设（Preset）下拉列表中选择 **「Claude Code 预设」** 即可生效。
3. 插件以 bundle layer 形式挂载到目标 profile，**不会修改 DSH 本体安装目录**，其他预设保持完全独立。

> **注意**：
> - `dsh plugin` 底层调用 `pnpm`，若未安装请先执行 `npm install -g pnpm`。
> - 若使用 **DSH 桌面端（Electron）**，`dsh plugin --profile desktop` 会提示由桌面端独立管理，请在桌面端界面内的插件管理 / 插件市场中安装。
> - 如需在本地自行打补丁且避免随 npm 自动更新被覆盖，请锁定版本安装：`dsh plugin add dsh-claude-preset@1.1.0`。
> - 兼容 **DeepSeek Harness 0.4.0**（已在 0.4.0-rc.1 验证）：预设不再静态写死 DSH 内部插件列表，而是启动时从宿主当前生效的 `standard` 预设实时派生，DSH 增删内部插件（如 0.4.0 移除的 `workflow` / `ralph`）后无需再跟着改 `cordis.patch.yml`。

---

## 关闭 / 切换上下文压缩（兼容 `dsh-compaction-weave` / `billion-context`）

如果同时安装了 `dsh-compaction-weave`、`billion-context` 等上下文压缩/管理插件，可以自由切换或关闭本预设内置的上下文压缩：

- **方式一：配置文件（推荐，桌面端 / Web 通用，无需环境变量）**
  在 `~/.dsh/claude-code-preset.json`（推荐，DSH 0.3.0+ 不会像 `settings.yaml` 一样被迁移改名）中写入配置，然后**重启 DSH**：
  ```json
  {
    "compaction": "weave"
  }
  ```
  也兼容在 `~/.dsh/settings.yaml`（或 `$DSH_HOME/settings.yaml`）中增加 `claude-code-preset` 块：
  ```yaml
  claude-code-preset:
    compaction: weave   # 可选值：claude（默认）| weave | basic | off
  ```
  四个模式说明：
  - `claude` / `true`（默认）：启用 Claude Code 9 段式结构化压缩。
  - `weave`：将压缩与 `/compact` 扩展命令直接交由 `dsh-compaction-weave` 接管（适合同时启用了 `dsh-compaction-weave` 的用户）。
  - `basic`：使用 DSH 原生基础压缩（`BasicCompactionEngine`）。
  - `off` / `false`：彻底关闭预设内的压缩分组（包含 `tool-result-pruner` 与 `/compact` 引擎，适合与 `billion-context` 等独立压缩代理搭配使用）。
- **方式二：环境变量**
  - 启动 DSH 前设置 `DSH_CLAUDE_PRESET_COMPACTION=weave`（或 `basic` / `off` / `claude`），或设置 `DSH_CLAUDE_PRESET_DISABLE_COMPACTION=1` 直接关闭压缩分组。
- **方式三：插件配置**
  - 在 `compaction-basic` 的 `config` 中设置 `mode`（`'weave' | 'basic' | 'off' | 'claude'`）、`enabled: false`（关闭挂载）或 `auto: false`（仅关闭自动触发，保留 `/compact`）。

---

## 核心改动

0. **动态预设装配（`register.js` + `cordis.patch.yml`）**
   - `cordis.patch.yml` 只保留一条 `dsh-claude-preset/register` 声明；`register.js` 在启动时读取宿主实时的 `standard` 预设，克隆后做 4 处容错增量改动（找不到目标就告警跳过），并继承其 `baseUrl`：
     - `persona` → `claude-code-prompt`（本插件）；`plan-mode` 换上 Claude Code 规划模板；`compaction-basic` 换成 `dsh-claude-preset/compaction`（压缩分组保留 `off`/环境变量开关）；`tool-fs` 设 `applyPatch: false`。
   - 注册带三层兜底：Tier 1 完整定制 → Tier 2 降级为官方 DSH 原生压缩 → Tier 3 纯 `standard` 克隆；另含启动竞态等待、结算后自检降级与运行中配置热重载时重新派生。
1. **行为系统提示词（`index.js` + `prompt-text.js`）**
   - 置空默认 `harness:identity`，并在 `deployment:persona-prefix` 中注入完整的 Claude Code 行为规范（任务处理、代码风格、谨慎执行、完整交付、沟通汇报与安全边界）。
   - 通过独立系统提示词小节（`claude-code:search-guidance`）注入 `glob` / `grep` 的搜索规范。
2. **作用域级工具描述覆盖（`index.js` + `tool-descriptions.js`）**
   - 仅在 `claude-code` 子作用域内覆盖 11 个工具的 `description`：`read`、`write`、`edit`、`bash`、`pwsh`、`todo_write`、`ask_user_question`、`subagent`、`subagent_fork`、`web_fetch`、`web_search`。
   - 对 `pwsh` 与 `bash` 采用「DSH 原生描述 + Claude Code 补充说明」追加合并，完整保留 Windows 沙箱（`ConstrainedLanguage`、`only core types`、`stdio: 'pipe'` `EPERM`）与 `sandbox_permissions` 提权规范。
   - 保留 `glob` 与 `grep` 的原生工具定义对象，使 `dsh-tool-fs-search` 的超限溢出写盘（spill file）机制继续正常工作；同时保留 `apply_patch`、`read_image`、`jobs`、`schedule`、`goal`、`workflow` 等 DSH 独有能力，并自动探测挂载宿主已安装的 `tool-cordis`、`tool-office`（DSH 0.2.2-rc.5）或 `tool-document`（DSH 0.2.3+ / 0.3.0），同时不影响旧版（如 0.2.2-rc.1）加载。
3. **Plan Mode 规划增强（`register.js`）**
   - 将 `plan-mode` 的引导模板对齐 Claude Code 的计划结构（`Context` → 单一推荐方案 → 关键文件 → 复用工具 → `Verification` 验证闭环）。
4. **9 段式上下文压缩（`compaction.js`，由 `register.js` 挂载）**
   - 在隔离的 `compaction` 分组内继承 `BasicCompactionEngine`，保留 DSH 压缩阈值与检查点锁，将压缩指令替换为 Claude Code 9 段式结构化摘要，自动剥离 `<analysis>...</analysis>` 过程草稿，并在无法加载基类时输出告警并安全降级。

---

<a id="english"></a>

## English

A **Claude Code agent preset plugin** for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).  
It ports Claude Code's behavioral system prompt, 11 core tool descriptions (merging `pwsh`/`bash` additively onto DSH's native descriptions and keeping `glob`/`grep` native for spill-file support), Plan Mode structure, and 9-section context compaction into DSH while keeping DSH's native sandbox policies, extended tools, and runtime context intact.

### Benchmark (DeepSeek V4.1 1017)

Same model, same prompt ("Pelican on a Bicycle" interactive webpage):

| Metric | Standard Mode | Plugin Mode (`dsh-claude-preset`) | Improvement |
| --- | --- | --- | --- |
| **Total Time** | 11m 26s (686s) | **6m 23s (383s)** | **44.2% faster** |
| **Total Tokens** | 5,370,913 tok | **2,292,784 tok** | **57.3% fewer** |
| **Output Tokens** | 83,010 tok | **56,574 tok** | **31.8% fewer** |

### Installation & Usage

#### Option 1: Install in DSH Plugin UI (Recommended)

Open DeepSeek Harness → **Plugins** → **+ Add Plugin**, enter `dsh-claude-preset`, and click **Install** (you can also enter the GitHub repository URL or a local directory path):


#### Option 2: Install from GitHub Clone

```bash
git clone https://github.com/killher1/dsh-claude-preset.git
dsh plugin --profile web add ./dsh-claude-preset
```

On Windows PowerShell, pass the local checkout path:

```powershell
dsh plugin --profile web add D:\path\to\dsh-claude-preset
```

#### Option 3: Install via CLI from npm

```bash
dsh plugin --profile web add dsh-claude-preset
```

#### Enable the Preset

1. Restart `dsh web` (or your DSH host) so both the host and browser client load the plugin.
2. Start a new session and select **Claude Code** (`Claude Code 预设`) from the agent preset selector.
3. The plugin is layered onto the target profile as a bundle without modifying your DSH installation directory.
4. If you maintain local modifications and want to avoid automatic npm updates overwriting them, pin the version: `dsh plugin add dsh-claude-preset@1.1.0`.
5. Compatible with **DeepSeek Harness 0.4.0** (verified on 0.4.0-rc.1): the preset is no longer a static copy of DSH's internal plugin list. `register.js` derives it at startup from the host's live `standard` preset, so plugins added or removed by a DSH release (such as the `workflow` / `ralph` removal in 0.4.0) need no `cordis.patch.yml` update.

#### Disabling or Switching Compaction (`dsh-compaction-weave` / `billion-context`)

If you also use `dsh-compaction-weave`, `billion-context`, or another context-management plugin, you can switch or disable this preset's built-in compaction:

- **Option 1: Config file (recommended, works for both Desktop & Web without env vars)**
  Create `$DSH_HOME/claude-code-preset.json` (e.g. `~/.dsh/claude-code-preset.json`, which is unaffected by DSH 0.3.0's legacy `settings.yaml` migration) and **restart DSH**:
  ```json
  {
    "compaction": "weave"
  }
  ```
  Adding a `claude-code-preset` block to `~/.dsh/settings.yaml` (or `$DSH_HOME/settings.yaml`) is also supported:
  ```yaml
  claude-code-preset:
    compaction: weave   # claude (default) | weave | basic | off
  ```
  Modes:
  - `claude` / `true` (default): Claude Code 9-section structured compaction.
  - `weave`: delegates compaction and `/compact` subcommands directly to `dsh-compaction-weave`.
  - `basic`: uses DSH's native `BasicCompactionEngine`.
  - `off` / `false`: disables the entire isolated `compaction` group (for plugins such as `billion-context`).
- **Option 2: Environment variable**
  Set `DSH_CLAUDE_PRESET_COMPACTION=weave` (or `basic` / `off` / `claude`), or `DSH_CLAUDE_PRESET_DISABLE_COMPACTION=1` before starting DSH.
- **Option 3: Plugin config**
  Set `mode`, `enabled: false` (disables registration), or `auto: false` (keeps `/compact`) on `compaction-basic`.

### What It Changes

0. **Dynamic preset assembly (`register.js` + `cordis.patch.yml`)**:
   - `cordis.patch.yml` now only declares `dsh-claude-preset/register`. At startup `register.js` reads the host's live `standard` preset, clones it, applies 4 find-or-skip deltas (warn and continue when a target is absent), and inherits its `baseUrl`: `persona` becomes `claude-code-prompt`; `plan-mode` gets Claude Code's planning section; `compaction-basic` becomes `dsh-claude-preset/compaction` (preserving `off` / env switches on the compaction group); `tool-fs` gets `applyPatch: false`.
   - Registration degrades through three tiers: Tier 1 full custom, Tier 2 with official DSH compaction, Tier 3 a pure `standard` clone, plus startup-race waiting, a post-settlement audit and re-derivation on live config reloads.
1. **Behavioral system prompt (`index.js` + `prompt-text.js`)**:
   - Replaces `harness:identity` with empty text and injects the adapted Claude Code prompt into `deployment:persona-prefix`.
   - Adds a `claude-code:search-guidance` system prompt section carrying Claude Code's `glob` / `grep` search discipline.
2. **Scoped tool-description shadowing (`index.js` + `tool-descriptions.js`)**:
   - Shadows descriptions on each `claude-code` agent's child scope (`agent.ctx.tools.register`) for 11 tools: `read`, `write`, `edit`, `bash`, `pwsh`, `todo_write`, `ask_user_question`, `subagent`, `subagent_fork`, `web_fetch`, `web_search`.
   - `pwsh` and `bash` append Claude Code's guidance onto DSH's native descriptions so Windows sandbox constraints (`ConstrainedLanguage`, `only core types`, `stdio: 'pipe'` `EPERM`) and `sandbox_permissions` escalation rules remain intact.
   - `glob` and `grep` remain unshadowed so `dsh-tool-fs-search`'s overflow spill-file creation continues to work, while DSH-only tools (`apply_patch`, `read_image`, `jobs`, `schedule`, `goal`, `workflow`, etc.) stay untouched, and `tool-cordis` / `tool-office` (DSH 0.2.2-rc.5) / `tool-document` (DSH 0.2.3+ / 0.3.0) are auto-detected and mounted when shipped by the host DSH version without breaking older hosts (such as 0.2.2-rc.1).
3. **Plan mode (`register.js`)**:
   - Incorporates Claude Code's plan-writing structure (`Context`, single recommended approach, critical files, reused utilities, `Verification`) while preserving DSH's `exit_plan_mode` / `ask_user_question` / `todo_write` mechanics.
4. **Context compaction (`compaction.js`, mounted by `register.js`)**:
   - Subclasses `BasicCompactionEngine` inside the isolated `compaction` group (`isolate: { compaction: true, toolResultPruner: true }`) to swap in Claude Code's 9-section compaction prompt, stripping `<analysis>...</analysis>` and unwrapping `<summary>...</summary>`, with warning + graceful fallback if `@deepseek-ai/dsh-compaction-basic` cannot be loaded.

### Prompt Provenance

Adapted from Claude Code v2.1.329 (`claude-code-system-prompts`): template variables were resolved to literal text, tool names were mapped to DSH equivalents (`read`, `write`, `edit`, `glob`, `grep`, `bash`, `todo_write`, `subagent`, `subagent_fork`), `CLAUDE.md` became `AGENTS.md`, and Claude Code-specific capabilities not present in DSH (hooks, output styles, persistent memory, Chrome automation, etc.) were dropped.
