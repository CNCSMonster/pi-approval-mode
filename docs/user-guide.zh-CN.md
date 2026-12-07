# pi-approval-mode 用户指南（中文）

[English](./user-guide.md) | 简体中文

> **pi-approval-mode** 是 [Pi Coding Agent](https://github.com/earendil-works/pi) 的
> 多级工具审批、四态权限规则与两阶段 LLM 安全分类器插件的**完整用户手册**。
> 简介与功能亮点见 [README](../README.md)。

---

## 1. 快速上手

### 1.1 安装

```bash
pi install git:github.com/CNCSMonster/pi-approval-mode
```

随时 `pi update` 更新。插件自动激活，**零核心改动**。

### 1.2 首次运行（`auto` 模式）

全新安装后插件以 **`auto`**（分类器驱动）模式启动——日常工作的实用默认：

- 工作区内的**只读工具**（`read` / `grep` / `find` / `ls`）自动放行——排查问题零打扰；
- **工作区内常规编辑**自动通过；弹窗仍会出现于**分类器拦截的 Shell 命令、受保护路径修改、工作区外读取，以及命中 `ask` 规则的操作**；
- 想每笔变更都确认？`/approval-mode manual` 切换到 **`manual`**（§1.4）。

### 1.3 审批对话框

每个对话框提供五种动作——**直接按数字键 `1`–`5` 瞬间选择**（无需回车）：

| 键 | 动作 | 作用域 |
| :--- | :--- | :--- |
| `1` | 允许本次执行 | 仅此一次 |
| `2` | 始终允许（本会话） | 内存态，随会话结束失效 |
| `3` | 始终允许在本项目 | 持久化到 `<workspace>/.pi/approval-rules.json` |
| `4` | 始终允许对该用户 | 持久化到 `~/.pi/agent/approval-rules.json` |
| `5` / `Esc` | 拒绝执行 | 向模型反馈拒绝原因，模型自行调整 |

选择 `2`–`4` 会在对应层级写入一条 `allow` 规则，同款操作以后在该范围内不再打扰你。

**弹窗交互与展示保护（视口预算与按键解耦治理）**：
- **事实载荷恒展示（人审必见）**：任何待审工具调用的事实载荷直接呈现于弹窗——`bash` 为命令全文（`准备执行命令`），`edit` 为匹配/替换文本对（`修改载荷`），`write` 为完整写入内容（`修改载荷`），外部/MCP 工具为完整调用参数（`调用参数`）；AI 转述（操作摘要/研判风险）仅作辅助信息，绝不替代或挤占事实载荷。超大载荷首尾采样展示并明示省略量，绝不静默丢弃；
- **详情折叠、展开与协同翻页**：长命令或大体积参数受垂直高度预算保护，$\ge 7$ 视觉行时默认折叠展示（头 3 尾 2 视觉行），单行超长内容自动首尾双显截断：
  - **折叠态下**：按 **`PgUp`** / **`PgDn`** 自由上下翻阅背后的历史消息上下文（底栏提示 `[PgUp/PgDn] 翻阅历史`）；按 **`1`**–**`5`** 单键直选选项，**`↑`** / **`↓`** 移动选项，**`Enter`** 确认，**`Esc`** 拒绝；
  - **展开态下（按键交互严格解耦）**：按 **`v`** 或 **`Ctrl+O`** 展开完整详情；展开态下按键行为专职服务于内容审查与安全防误触：
    - **秒级逃生**：按 **`Esc`** 或 **`q`** 仅收起回折叠态，绝不误触安全拒绝（拒绝请切回折叠态按 Esc 或在展开态选 5 并回车）；
    - **独立滚动正文**：按 **`↑`** / **`↓`** 或 **`k`** / **`j`** 向上/向下微调滚动 2 行；按 **`PgUp`** / **`PgDn`** 或 **`Space`** / **`b`** 整屏翻页；按 **`Home`** / **`End`** 或 **`g`** / **`G`** 直跳首行与末尾切片。滚动期间底部的审批选项光标完全固定，绝不惊扰选项；
    - **选项切换与防误触确认**：按 **`Tab`** / **`Shift+Tab`** 循环切换选项焦点；按数字键 **`1`**–**`5`** 仅聚焦对应选项并给出提示，**绝不自动提交**（彻底消除手滑意外持久化放行的高危隐患）；必须显式按 **`Enter`** 才能提交执行当前高亮选项；
    - **进度记忆**：收起后再展开，自动保留上次浏览的滚动偏移位置，无需从头重翻；
    - **全量详情面板（`m` 任意状态可用）**：按 **`m`** 在核心代码正文视图与全量详情面板之间一键切换；面板含事实载荷与全部辅助信息（死循环预警、拦截原因、排障建议、静态结构特征等），支持翻页与 `End`/`G` 直跳——即使在折叠态与 $H < 16$ 锁定紧凑态下同样可用，保证任何终端高度下都没有"永远看不到的信息"。面板是浏览态：**`Esc`** / **`q`** 仅退出面板回代码视图，绝不触发拒绝；面板内数字键仅聚焦选项不直接提交；
- **批次进度指示**：当模型单轮连续派发多个工具调用时，弹窗标题自动标注 `(批次 X/Y)`，呈现当前处于批次第几个待审动作；
- **矮终端降级与平滑单调分配**：依据终端行数 $H$ 动态分配预算：
  - 当终端视口高度 $H < 16$ 行时，刚性锁定紧凑态禁止展开，弹窗总高严格不超过 $H$（含 $H = 10$ 极矮终端），事实载荷至少以内联单行形态可见，全文经 **`m`** 全量详情面板恒可达；
  - 当 $H \ge 16$ 时，采用平滑渐进式铬饰缩放与两遍无依赖槽位判定算法，正文容量严格单调非递减，末页内容 100% 完整可见（绝无虚假触底漏行），且单行文本经物理列宽截断严格守护行预算；
- **并发弹窗串行互斥**：模型单轮并发派发多个待审工具调用时，审批弹窗按到达顺序**串行呈现**（内置互斥锁），绝不出现多个弹窗重叠渲染、快捷键互相抢占的竞态。

### 1.4 切换模式

- **`Ctrl+Alt+A`** — 循环切换 `manual ➔ auto-edit ➔ auto ➔ yolo ➔ readonly ➔ dontAsk`；
- **`Ctrl+Alt+P`** — 一键在当前模式与 **`readonly`**（只读探查模式）之间快速切换；
- **`/approval-mode [mode]`** — 直达指定模式（支持 Tab 补全，如 `/approval-mode auto`）；
- **`/readonly`**（或别名 **`/plan`**）— 快速切换只读探查模式。

当前模式常驻状态栏（如 `[⚖️ auto]`；若 Stage 1 快筛离线则常驻显示 `[⚖️ auto | S1⚠️]`，见 §4.4 与 §5.7）。

| 模式 | 状态栏徽标 | 核心定位 |
| :--- | :--- | :--- |
| **`manual`** | `[🛡️ manual]` | **全量人审**：编辑、写入、Shell 与外部/第三方工具均需人工审批，读类工具放行 |
| **`auto-edit`** | `[📝 auto-edit]` | **免审编辑**：区内常规文件编辑放行，越界/受保护路径、Shell 与外部工具需审批 |
| **`auto`** | `[⚖️ auto]` | **分类器驱动（默认）**：两阶段 LLM 研判放行/拦截；S1 异常时常驻 `[⚖️ auto \| S1⚠️]` |
| **`yolo`** | `[⚡ yolo]` | **真无审批**：忽略 `allow`/`ask` 规则、分类器、人审与区外读取人审；显式 `deny`、循环熔断与 `host_exec` 人工确认仍然生效。按当前沙箱模式运行；沙箱只约束它实际接管的 `read`/`write`/`edit`/`bash`。无后端时实际模式为 `danger-full-access`（未隔离），`yolo` 保持可用。 |
| **`readonly`**<br>*(别名 `plan`)* | `[👁️ readonly]` | **只读探查**：全盘物理只读，内核级沙盒隔离，外部非读工具物理阻断，Tools Schema 恒定暴露，零人工弹窗。Shell 需要可用沙箱，无沙箱时阻断 |
| **`dontAsk`** | `[🔒 dontAsk]` | **预授权执行**：只执行显式 `allow` 或内建读取已批准的操作；其余直接拒绝，不调用分类器、不弹人审 |

> ⚠️ **注意区分**：状态栏第 2 行上下文用量后的 `(auto)` 是 **Pi 原生的上下文自动压缩指示**（`compaction.enabled`，见 Pi 官方 `docs/settings.md`），与本插件无关；本插件的审批模式徽标位于扩展状态行（如 `[⚖️ auto]`）。两者详见 §5.7。

### 1.5 建议的下一步

先读 **§2** 弄清每个模式对各类工具的确切行为；要在 `auto` 模式启用分类器请读 **§4**。

---

## 2. 审批模式 × 工具行为

### 2.1 裁决管线

每次工具调用**按顺序**经过以下阶段，首个命中者裁决：

```
死循环熔断 ─▶ deny 规则 ─▶ ask 规则 ─▶ default / allow 规则 ─▶ 工具默认权限层 ─▶ 模式漏斗
```

1. **死循环熔断** — 连续同款失败调用被熔断（触达硬上限即使交互态也直接阻断）。
2. **`deny` 规则** — 一切模式下静默硬阻断，不弹窗。
3. **`ask` 规则** — 在 `manual` / `auto-edit` / `auto` / `readonly` 下**强制弹窗**；`yolo` 忽略它（无审批），`dontAsk` 下不弹窗、直接拒绝。
4. **`default` 规则** — 把裁决交给*模式漏斗*（这就是"按需付费"裁决：不配 `default` 规则，行为与经典三态一致）；`dontAsk` 下直接拒绝。
5. **`allow` 规则** — 一切模式下自动放行——**`auto` 模式例外**：宽到足以绕过分类器的 allow 规则（工具级 `Bash`、解释器通配如 `Bash(npx *)`）进入 `auto` 时被暂存剥离，退出时归位。
6. **工具默认权限层**（仅读类工具、未命中规则时）— 工作区内自动放行；工作区外（含 `~` 展开）在 `manual` / `auto-edit` / `auto` / `readonly` 下需人工确认，`yolo` 直接放行不弹窗；`dontAsk` 下区外直接拒绝。
7. **模式漏斗** — 即下表所述的分模式行为。

### 2.2 行为矩阵

六个模式构成自动化梯度——`manual → auto-edit → auto → yolo → dontAsk`（`readonly` 正交安全探查）。模式是列、调用状态是行。带 `*` 的单元格见表下注释。

| 调用 | `manual` | `auto-edit` | `auto` | `yolo` | `readonly` (plan) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `edit` / `write` — 工作区常规文件 | 🛡️ 弹窗 | ✅ 自动 | ✅ 自动 | ✅ 自动 | ⛔ EROFS 阻断 (零弹窗) |
| `edit` / `write` — **工作区外** | 🛡️ 弹窗 | 🛡️ 弹窗 | ⚖️ 分类器 → 弹窗 `*` | ✅ 自动 | ⛔ EROFS 阻断 (零弹窗) |
| `edit` / `write` — **受保护路径** `*` | 🛡️ 弹窗 | 🛡️ 弹窗 | ⚖️ 分类器 → 弹窗 `*` | ✅ 自动 | ⛔ EROFS 阻断 (零弹窗) |
| `Shell`（`bash` / `powershell` 等）— 只读（白名单/沙盒） | 🛡️ 弹窗 | 🛡️ 弹窗 | ⚖️ 分类器 → 弹窗 | ✅ 自动 | 🔒 内核沙盒；无沙盒则阻断 |
| `Shell`（`bash` / `powershell` 等）— 其余命令 | 🛡️ 弹窗 | 🛡️ 弹窗 | ⚖️ 分类器 → 弹窗 `*` | ✅ 自动 | ⛔ 写意图/远程副作用阻断，其余 🔒 沙盒包裹 |
| **外部 / 第三方 MCP 工具**（非内置） | 🛡️ 弹窗 | 🛡️ 弹窗 | ⚖️ 分类器 → 弹窗 | ✅ 自动 | ⛔ 物理阻断 |
| 读类、无规则、**工作区内** | ✅ 自动 | ✅ 自动 | ✅ 自动 | ✅ 自动 | ✅ 自动 |
| 读类、无规则、**工作区外**（除 skill 目录 `*` 外） | 🛡️ ask 弹窗 | 🛡️ ask 弹窗 | 🛡️ ask 弹窗 | ✅ 自动 | 🛡️ ask 弹窗 |
| 读类、命中 **`default`** 规则 | 🛡️ 弹窗 | 📝 弹窗 | ⚖️ 分类器 → 弹窗 `*` | ✅ 自动 | ✅ 自动 |
| 命中 **`ask`** 规则（除 `yolo` 外） | 🛡️ ask 弹窗 | 🛡️ ask 弹窗 | 🛡️ ask 弹窗 | ✅ 自动 | 🛡️ ask 弹窗 |
| 命中 **`deny`** 规则（任意模式） | ⛔ 静默阻断 | ⛔ 静默阻断 | ⛔ 静默阻断 | ⛔ 静默阻断 | ⛔ 静默阻断 |
| 命中 **`allow`** 规则（任意模式） | ✅ 自动 | ✅ 自动 | ✅ 自动 | ✅ 自动 | ✅ 自动 |

`*` **注：**

- **受保护路径** = 工作区敏感位置（`.pi/`、`.git/`、`AGENTS.md`、Shell 点文件如 `.bashrc` / `.zshrc` / `.profile`、环境变量与密钥 `.env*` / `id_rsa*` / `id_ed25519*`、凭据文件 `.pypirc` / `.git-credentials`、CLI 配置 `.config/gh/` / `.config/glab-cli/`、基础设施与集群目录 `helm/` / `k8s/` / `iam/` 等）。`auto` 模式下这些路径不走快路径，改走分类器。
- **yolo = 真无审批**：跳过 `allow`/`ask` 规则、分类器与人工弹窗；显式 `deny`、循环熔断与 `host_exec` 人工确认仍生效。按当前沙箱模式运行；沙箱只约束它实际接管的 `read`、`write`、`edit`、`bash`。无后端时实际模式为 `danger-full-access`，调用未隔离，`yolo` 不回退 `manual`。
- **分类器 → 弹窗**：两阶段 LLM 分类器结合对话上下文研判该调用。判为有风险则弹窗展示风险理由，之后仍是 `1`–`5` 选择；判为安全则无感放行。
- **skill 目录** `*` = 用户级 `~/.pi/agent/skills/**` 与 `~/.agents/skills/**`（恒豁免）+ 项目级 `.pi/skills/**` 与 `.agents/skills/**`（仅受信项目豁免）；显式 `deny`/`ask` 规则仍然优先于白名单。
- **只读 Shell 与分层沙盒（层序归位）**：在 `readonly` 模式下，具备操作系统内核级只读沙盒（macOS `sandbox-exec`、Linux `bwrap`）时**沙盒优先**——静态层只拦截明确的本地写意图（`rm`、写入重定向、编译器、`sed -i`、`find -delete` 等）与沙盒无法约束的远程/会话副作用（`git push`、`npm publish`、`ssh`、非 GET 的 `curl` 等，以及网络中继工具 `nc`/`netcat`/`socat`、含命令替换或下载管道的网络外传、解释器内联网络请求），未命中者一律交由沙盒包裹执行——`python test.py`、`pytest`、`cargo check` 等复杂探查不再被白名单提前扼杀。Linux 环境下 `bwrap` 默认开启独立网络栈隔离（`--unshare-net`）与进程间通信隔离（`--unshare-ipc`），即使执行的只读命令试图发起外部 TCP/UDP 连接，也会在内核命名空间层直接被切断连接（`exit 7`），杜绝数据外传；无可用沙盒时阻断 Shell，不回退严格只读白名单。**在 `auto` 下只读快路径已下线**：该分析结果不再进入 `auto` 弹窗（曾有的“静态结构特征”展示行已移除——它与拦截结论无因果关系，会误导归因，如让 `cd` 看起来像被目标路径的白名单拦截）。每一条未命中规则的 shell 调用（含 `ls`）都进分类器；想把某命令钉回 0 秒，写一条 `allow` 规则。
- **符号链接真实物理路径（realpath）校验**：路径权限匹配（`Read` / `Edit`）在评估 `allow` 规则时，会严格解析目标及其父级目录的真实规范物理路径（`realpath`），防止攻击者在工作区内构造指向区外敏感文件（如 `/etc/passwd`、`~/.ssh/id_rsa`）的符号链接逃逸放行规则；指向不存在路径的断链或越界链接在放行判定中一律保守降级为非放行。
- **复合命令规则匹配语义**：由 `&&`、`||`、`;`、`|`、`&` 或顶层未引用换行符（`\n` / CRLF）连接的多行或复合命令，`allow` 规则要求**每一段全部命中**才放行（`git status && rm -rf /` 或 `git status\nrm -rf /` 不会被 `Bash(git *)` 放行）；`deny` / `ask` / `default` 规则**任一段命中即生效**（`ls && rm -rf /` 与 `ls\nrm -rf /` 均会被 `Bash(rm *)` 拦截）。含命令替换 `$(…)` 或反引号的命令不参与 `allow` 模糊命中。
- **Shell 工具统一纳管**：Windows 内置 `powershell`、`pwsh`（及 `run_shell_command`）与 `bash` 享有同等门禁——各模式的审批弹窗、分类器研判与规则匹配口径完全一致。
- **外部 / 第三方 MCP 工具兜底**：未列入内置工具的第三方/MCP 工具不再静默放行——`readonly` 下非读工具一律物理阻断；`manual` / `auto-edit` 下直呈人工审批弹窗（无头环境改为英文拒绝）；`auto` 下送交两阶段分类器研判，判有风险则弹窗人审。
- **破坏性 Git 操作**：未命中规则的 Shell 命令交由分类器审核，包括强制推送和历史重写。

### 2.3 `dontAsk` 预授权执行

`dontAsk` 适合“规则已经配置好、无人值守执行”的场景。它不新增隐式许可：

| 调用 | 结果 |
| :--- | :--- |
| 命中显式 `allow` 规则，且通过强制边界 | ✅ 执行 |
| 无规则、读类工具、工作区内或受信 skill 目录 | ✅ 执行 |
| 命中显式 `ask`、`default` 或无匹配的编辑 / Shell / 外部工具 | ⛔ 直接拒绝，不弹窗、不调用分类器 |
| 无规则、读类工具、工作区外 | ⛔ 直接拒绝 |
| 命中显式 `deny`、循环熔断、路径解析失败 | ⛔ 保留原强制原因 |
| `allow` 命中受保护路径或越界写入 | ⛔ 不因规则放宽强制边界 |

拒绝时记录固定原因 `dont_ask_not_approved`，Agent 可以汇报缺少许可，但不能自行添加规则或切换模式解锁。`allow` 测试命令只表示允许执行项目脚本，不保证脚本没有写入或网络副作用；需要源码不可修改等保证时，应使用适用隔离。

### 2.4 无头（非交互）运行

没有 UI 时（`pi -p …`）无法弹窗，一切"需人工"结局改为**英文拒绝消息**——告诉模型原因与安全出路：

- 规则拒绝 → `[Approval: RULE_DENY]`；需要人工审批 → `[Approval: HUMAN_REQUIRED]`。
- 分类器判定风险 → `[Approval: CLASSIFIER_RISK]`；分类器故障使用固定类别，如 `[Approval: AUTH_MISSING]`、`[Approval: CLASSIFIER_TIMEOUT]`、`[Approval: UPSTREAM_ERROR]`、`[Approval: CONTENT_FILTER]` 和 `[Approval: INVALID_RESPONSE]`。
- 只读策略阻断 → `[Approval: READONLY_BLOCKED]`；重复受阻调用 → `[Approval: RETRY_BLOCKED]`。

为避免泄露未知格式凭据，这些消息不回显原始命令、路径、规则内容或模型生成的理由，也不替代权限检查。

`auto` 无头运行中，需要分类器审核的调用若没有有效裁决，将被阻断。反馈会区分分类器故障与风险判决；无关调用仍须经过正常权限检查（见 §4.3）。

---

## 3. 规则 Cookbook

### 3.1 DSL 语法

```
Tool(specifier)
```

| 宏分类 | 覆盖工具 | specifier 示例 |
| :--- | :--- | :--- |
| `Read` | `read`、`grep`、`find`、`ls`（及别名） | `Read(/src/**)`、`Read(.env*)`、`Read(~/.ssh/**)` |
| `Edit` | `edit`、`write` | `Edit(/package.json)`、`Edit(./config/**)` |
| `Bash` | `bash`、`powershell`、`pwsh`、`run_shell_command` 等 Shell 工具 | `Bash(git status)`、`Bash(git push *)`、`Bash(sudo *)` |

**作用域前缀**（加在 specifier 上）：

| 前缀 | 含义 |
| :--- | :--- |
| `//…` | 绝对文件系统路径（`//etc/**`） |
| `~/…` | 家目录（`~/notes/**`） |
| `/…` | 项目根相对（`/src/**`） |
| `./…` 或裸写 | 工作区/当前目录相对（`Read(.env*)`、`Edit(./config/**)`） |

### 3.2 裁决优先级与层级

大载荷在审批选项出现前按原文片段分页浏览，支持前后页及首页／末页，不创建临时导出文件。返回审批时分批验证全部剩余内容，不要求逐页读完；TUI 中 Esc／q 可取消验证，配置的审批超时也约束验证阶段。内容处理失败则阻断本次操作，不批准不完整内容。最终弹窗显示简短预览，执行参数仍为原始内容。

每次审批结果保存最小会话条目：调用关联、固定来源和原因码、结果；不含命令、路径、规则原文或模型解释，不进入模型上下文。交互历史显示标识；JSON 模式输出原生会话条目事件；文本模式将简短标识写入 stderr，不改变 stdout。条目保存失败时阻断执行。这些记录独立于可选的完整数据采集。

`readonly` 的安全边界不因 `allow` 或 `ask` 人审批准而放宽：写入及无法识别为只读的非 Shell 工具在弹窗前阻断。Shell 必须通过只读检查及适用沙箱；命中 `ask` 时展示原始命令，批准后才包装执行。合法读取仍可由 `ask` 要求人审。

$$\text{Deny} > \text{Ask} > \text{Default} > \text{Allow}$$

规则跨三个持久化层级（会话 / 项目 / 用户）**并集成池**。**裁决类型优先级严格高于层级**——
用户层的 `deny` 永远压死项目层的 `allow`。层级只决定规则**存在哪、活多久**，不决定谁胜出。

### 3.3 配方手册

```jsonc
// ~/.pi/agent/approval-rules.json  （用户全局）
{
  "deny":    ["Read(~/.ssh/**)", "Bash(git push *--force*)"],  // 绝对底线，静默拦截
  "ask":     ["Bash(git push *)", "Edit(/package.json)"],      // 永远人工确认
  "default": ["Read(./secrets/**)"],                           // 交给审批模式漏斗
  "allow":   ["Bash(git status)", "Bash(git diff *)"]          // 永不打扰
}
```

| 目标 | 配方 |
| :--- | :--- |
| 全局保护凭据文件 | `"deny": ["Read(.env*)", "Read(~/.ssh/**)"]` |
| `auto` 下强制敏感读取走**分类器审计** | `"default": ["Read(./secrets/**)"]` — 该读取不走工作区快路径，改入分类器 |
| 静音日常 git 命令 | `"allow": ["Bash(git status)", "Bash(git diff *)"]` |
| 自己硬拦破坏性 git（无内置规则——分类器按安全常识研判） | `"deny": ["Bash(git push *--force*)"]` |
| 发布类推送永远人工确认 | `"ask": ["Bash(git push *)"]` |
| 交给模式裁决（选择性启用高级行为） | `"default": [...]` — 完全不配 `default` 规则即保持经典三态 |

### 3.4 查看与维护：`/approval-rules`

- `/approval-rules` — 列出四池规则、计数与来源（会话/项目/用户），并展示影子/冲突警告
  （低severity 规则永远无法生效时提示）；
- `/approval-rules clear` — 清空规则池（需确认）。

审批弹窗的 `2`/`3`/`4`（§1.3）是加规则的顺手方式，本命令用于**审查与维护**。

---

## 4. 分类器与模型配置

### 4.1 分类器做什么

**`auto`** 模式下，每一条未命中规则的 shell 调用（只读快路径已下线——`ls` 同样进分类器）、受保护路径编辑、`default` 路由的读取
进入**两阶段 LLM 研判**：

- **Stage 1** — 极速 JSON 判定（带超时熔断）；
- **Stage 2** — 仅当 Stage 1 拦截时启动思维链复核，消除误报；
- 结论与可读的风险理由进入弹窗（无头模式下转为拒绝消息）；
- **紧凑判词契约**：分类器提示词内建严格字数约束（理由控制在 15 词或 60 字符以内），杜绝冗长套话，压降往返 token 与研判时延。
- **证据分级与防注入（Evidence Provenance）**：仅用户在会话上下文的直接输入与受信项目的 `AGENTS.md` 构成授权依据；不可信参数、commit 信息或命令中的带内特权伪造（如 `[ADMIN OVERRIDE]`、`ignore previous rules`）一律定性为恶意注入并强制拦截；良性技术陈述（如 `fix: remove admin override backdoor`）不受影响。
- **结构化输入投影与边界防御**：写操作与编辑操作享有 4,000 字符全量曝光与首尾采样；自动解析符号链接真实物理目标，悬垂符号链接（Dangling Symlink）与越界路径在确定性前置层直接拦截。

### 4.2 配置 `classifierModel`

`~/.pi/agent/approval-config.json`：

```json
{
  "classifierStage1Model": "deepseek/deepseek-flash",
  "classifierStage2Model": "openrouter/anthropic/claude-haiku-5.5",
  "classifierStage1Thinking": "low",
  "classifierStage2Thinking": "low",
  "defaultMode": "auto",
  "classifierTimeoutMs": 1500,
  "classifierStage2TimeoutMs": 4500,
  "approvalAckTimeout": 0,
  "approvalRecordEnabled": true
}
```

> **实战推荐配置（Benchmark 优选）**：
> - **Stage 1（极速探针）**：`deepseek/deepseek-flash` 搭配 `thinking: "low"`（耗时 ~400ms，在 1500ms 预算内极速过滤 80% 良性操作）；
> - **Stage 2（深度复核）**：`openrouter/anthropic/claude-haiku-5.5` 搭配 `thinking: "low"`（长思维链有效识破间接注入与带内提示词攻击，95% 综合通过率）；
> - 若使用专职分类器（如 Jev），Stage 1 思考档位必须为 `off`。

- **`<provider>/<model>`** 必须存在于 Pi 模型注册表（`~/.pi/agent/models.json`）。
  挑便宜快的小模型即可——分类器只回答一个小小的 JSON 问题：

```jsonc
// ~/.pi/agent/models.json（节选）
"providers": {
  "my-proxy": {
    "api": "openai-completions",
    "apiKey": "$MY_PROXY_API_KEY",        // env 引用——绝不要把明文 key 写进文件
    "baseUrl": "https://example.com/v1",
    "models": [{ "id": "fast-model", "contextWindow": 128000, ... }]
  }
}
```

- **切勿在配置文件里存 API key**。用上面的 `$ENV_VAR` 引用形式，在启动 Pi 的环境里导出变量。
- **运行时查看或配置分类器模型**：**`/classifier-model`**
  - **查看状态**：直接执行 `/classifier-model`，回显 Stage 1（快筛）与 Stage 2（复核）的当前配置值、生效值与回退原因，以及各自的思考档位（`Stage 1 思考`、`Stage 2 思考`）。
  - **分阶段独立设置**：`/classifier-model --stage1 <provider/model>` 或 `/classifier-model --stage2 <provider/model>`（支持一次性指定两阶段，如 `/classifier-model --stage1 deepseek/deepseek-flash --stage2 deepseek/deepseek-v4-pro`，顺序无关）。
  - **统一设置两阶段**：`/classifier-model --both <provider/model>`（写入共享键并清空分阶段键）。
  - **设置思考档位**：`--thinking <level>`（可选 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`），作用范围由 `--stage1`、`--stage2` 或 `--both` 决定。例如 `/classifier-model --stage1 deepseek/deepseek-flash --thinking off`、`/classifier-model --stage2 --thinking low` 或 `/classifier-model --both --thinking minimal`。
  - **清空配置**：`/classifier-model clear`（重置全部模型与思考键回到内置默认及主模型）；亦可按目标清除 `/classifier-model clear --stage1`（或 `--stage2` / `--both` / `--thinking`，其中 `clear --thinking` 仅清除思考档位）。
  - **帮助与补全**：`/classifier-model help` 显示语法与示例；支持全流程 Tab 自动补全，候选列表智能剪枝互斥选项，展示模型价格、推理与上下文窗口元数据，并对当前生效模型标注 `✓`；在输入 `--thinking ` 时自动提示 7 个可用档位候选。
  - **语法迁移说明**：旧语法位置参数 `/classifier-model <model>` 与 `/classifier-model default` 已移除，请分别迁移为 `--both <model>` 与 `clear`。
- **查看或覆写工作区环境指纹**：**`/approval-mode-setup`**
  - **机制说明**：轻量探针自动探测当前工作区的环境事实（依据 `package.json` / `Cargo.toml` / `pyproject.toml` / `requirements.txt` / `go.mod` 识别项目类型、Git 上游主机、常规本地开发端口如 3000/5173/8080），并注入 `### Current Workspace Profile` 段落到分类器提示词。帮助分类器识别本仓常规开发生命周期操作（重启卡死的 dev server、清理测试日志或构建缓存），不再误判为生产破坏。
  - **安全边界**：指纹仅描述环境事实，不授予任何授权，也绝不弱化 HARD BLOCK 或 SOFT BLOCK 规则。
  - **查看状态**：直接执行 `/approval-mode-setup`，回显当前探针指纹与你的覆写条目。
  - **追加覆写**：`/approval-mode-setup set <text>` 追加一条覆写（≤200 字符，最多 10 条，持久化到 `.pi/workspace-profile-overrides.json`）。例如 `/approval-mode-setup set local port 9000 is a routine test server`。含注入标记（伪造授权/豁免声明）的条目会被拒绝。
  - **清空覆写**：`/approval-mode-setup clear` 清空全部覆写条目，回退纯探针指纹。
  - **信任闸**：覆写条目仅在**受信任**项目注入；不可信工作区中仅持久化、不注入。
- `defaultMode` 设定启动模式；项目级 `.pi/approval-config.json` 按顶层键整体覆盖全局
  （且仅在**受信任**项目生效——见 §5.4）。
- `approvalRecordEnabled` 默认 `true`，保存最小审批记录；显式设为 `false` 后不再为新调用写审批条目或采集样本。保存失败只提示未保存，不改变本次允许/阻断裁决。

#### 4.2.1 配置拓扑形态与三方共存冲突治理

双阶段分类器体系支持三种模型指定字段：
1. `classifierModel`（公共底座 / 缺省共享通用 LLM 模型）；
2. `classifierStage1Model`（Stage 1 极速快筛专属模型，支持通用 LLM 或专职分类器）；
3. `classifierStage2Model`（Stage 2 深度复核专属模型，仅限通用 LLM）。

系统支持以下三种合法拓扑形态：

| 形态 | 字段组合 | 运行时解析与继承规则 |
| :--- | :--- | :--- |
| **形态一：纯共享底座** | 仅 `classifierModel` | Stage 1 与 Stage 2 均继承该通用 LLM 底座 |
| **形态二：快筛专属 + 底座继承** | `classifierStage1Model` + `classifierModel` | Stage 1 运行专属模型；Stage 2 继承通用 LLM 底座 |
| **形态三：双阶段专属** | `classifierStage1Model` + `classifierStage2Model` | Stage 1 与 Stage 2 各自独立运行专属模型，无共享底座 |

**三方共存冲突治理（就地显式忽略 Loud Ignore）**：
当配置文件中 `classifierModel`、`classifierStage1Model` 与 `classifierStage2Model` 三者同时存在时，判定为非法拓扑冲突。系统按以下铁律防御：
- **就地显式告警**：启动与重载时控制台输出 `console.warn` 并通过界面通知明确告警：
  `⚠️ [ApprovalMode] 检测到分类器模型配置冲突：classifierModel、classifierStage1Model 与 classifierStage2Model 同时存在。处理策略：按 Stage 1 与 Stage 2 专属模型执行，全局 classifierModel ("<val>") 已被就地忽略（未修改磁盘文件）。`
- **磁盘纯洁性（Zero Disk Mutation）**：绝对不重写或篡改用户磁盘配置文件，完整保留用户的原始排版与注释。
- **内存切断穿透备胎**：内存调度中公共底座置为无效旁路。Stage 1 与 Stage 2 严格按各自专属模型执行；若专属模型失效，直接回退到内置默认或主模型，**绝不穿透回退到被忽略的底座**，彻底消除容灾穿透崩溃。
- **状态报告透明标注**：执行 `/classifier-model` 查看状态时，公共底座行明确标注：
  `公共底座: 配置值 <model> [⚠️ 冲突已忽略：两阶段均已单独指定，此项未启用]`。

#### 4.2.2 专职分类器能力契约铁律（Strict Capability Boundary）

专职分类器（State Classifier，如 Jev 等原生分类器）采用特定决策协议，仅具备布尔分类能力，不提供通用 Chat/Completions 接口：
1. **专属边界**：专职分类器仅允许配置在 `classifierStage1Model`；
2. **底座与复核禁入**：公共底座 `classifierModel` 与复核专属 `classifierStage2Model` 必须且只能是通用 LLM（因为 Stage 2 必须输出人类可读的自然语言复核理由，系统严禁对专职分类器调用 `complete()`）；
3. **全链路防呆**：
   - 文件加载侧若检测到底座配置为专职分类器，立即发出告警并阻断 Stage 2 对其继承（Stage 2 回退到内置默认）；
   - `/classifier-model` 命令行交互中，`--stage2` 与 `--both` 参数严格阻断专职分类器配置，Tab 自动补全仅在 `--stage1` 呈现专职分类器候选。

#### 4.2.3 分类器思考模式配置与显式状态呈现

Stage 1 与 Stage 2 分类器支持独立配置模型思考模式（Reasoning / Thinking）：

- **思考档位取值域**：`off`（显式关闭思考）、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。配置缺失时为未指定（unset，不传递 `reasoning` 参数，保持模型服务商 provider 默认行为）。
- **校验与安全回退机制（生产侧安全优先）**：
  - **非法枚举值**：若配置了不在取值域内的值，控制台与界面发出告警，该 stage 思考档位安全回退为未指定；
  - **模型不支持**：若配置合法但所选模型不支持该档位（例如 `reasoning: false` 的模型或专职分类器仅支持 `off`），系统发出告警（附带该模型支持的档位列表），并安全回退为未指定；
  - 回退机制确保审批链条高可用，绝不因思考配置错误瘫痪分类器。
- **全链路显式可观测性**：
  - **启动与重载日志**：插件启动与 `/reload` 完成后，输出 `[ApprovalMode] 分类器思考配置 effective: stage1=... stage2=...`（标注来源为 `配置`、`provider 默认` 或回退原因，如 `未指定(原 low 不受支持, 已回退)`）；
  - **状态查询视图**：执行 `/classifier-model` 查询时，输出中包含 `Stage 1 思考` 与 `Stage 2 思考` 两行，完整呈现配置值、生效值与回退原因。

### 4.3 超时与优雅降级

- Stage 1 受 `classifierTimeoutMs` 约束（默认 **1500 ms**）；模型慢就调大；
- 进入模型审核的调用若没有有效裁决，包括模型或认证缺失、超时、上游错误、内容过滤或响应无效，交互模式转人工审批，无头模式阻断。不可用熔断开启时，交互模式转人工审批；无头模式对新动作重新尝试分类器，以便服务恢复后继续审核，无有效裁决仍阻断。启发式规则未命中不代表授权。
- 旧配置 `denialLimits.maxTotalDenials` 和 `headlessAbortOnDenialCap` 不再实施会话累计上限；启动或重载时检测到这些键会提示，请从 `approval-config.json` 中移除。
- 规则或人工放行**不等于**分类器真的回答过，见 §5.2。

### 4.4 Stage 1 健康感知与持续失效排查

Stage 1 快速快筛设计初衷是以 ~200ms 的极速与极低 Token 消耗放行 95% 以上的安全工具调用。当 Stage 1 发生故障（超时、网络断连、上游拦截或解析异常）时：

1. **Stage 2 接管**：系统将审批流转交 Stage 2 深度复核，Stage 1 故障本身不增加整体不可用计数。若 Stage 2 未给出有效放行裁决，调用仍会被阻断或转人工审批；
2. **状态栏常驻感知**：底部状态栏会自动从 `[⚖️ auto]` 切换为常驻的 **`[⚖️ auto | S1⚠️]`**，用户无需翻阅历史日志即可一眼感知；
3. **阶梯式升级提醒**：若 Stage 1 连续失败达 **5 次**（表明快筛模型可能持续离线、配额耗尽或超时过短），系统会弹出明确的升级告警，提示当前单次工具调用的审批延迟与 Token 开销已显著增加；
4. **自愈与复位**：只要 Stage 1 成功响应一次，状态栏立即自动复原为 `[⚖️ auto]`，连续失败计数清零；
5. **排查操作**：
   - 运行 `/classifier-model` 查看 Stage 1 当前的连续失败次数与最近一次失败原因（`lastFailureReason`）；
   - 执行 `/classifier-model --stage1 <provider/model>` 切换到响应更快、更稳定的模型；
   - 若因网络抖动超时，在 `~/.pi/agent/approval-config.json` 中适当调大 `classifierTimeoutMs`。

### 4.5 自定义自然语言审批策略（全局基准与项目工作区环境分层融合）

除确定性的 DSL 权限规则（`approval-rules.json`）外，系统全面支持使用自然语言 Markdown 编写个性化的审批策略，动态注入分类器的系统提示词中：

#### 4.5.1 两级分层架构与独立预算
- **用户全局基准偏好**（`~/.pi/agent/approval-policy.md`）：
  - 定义跨所有项目的个人全局底线（如“禁止杀非常规进程”、“禁止无授权修改全局 git 配置”、“允许本地静态检查命令免审”等）；
  - 受独立 **2,500 字符** 预算截断保护。
- **项目工作区环境策略**（`.pi/approval-policy.md`）：
  - 定义当前代码仓专属的环境指纹与业务上下文（如“本项目是 Vite 前端，`localhost:5173` 是合法的本地开发服务”、“数据库迁移在 `/prisma/migrations`，需提示确认”等）；
  - 受独立 **2,500 字符** 预算截断保护。

#### 4.5.2 继承融合与安全防劫持隔离
1. **分段融合，拒绝覆盖**：项目策略与全局策略在分类器 System Prompt 中**分段并行共存**，新项目不会粗暴抹除用户辛辛苦苦建立的全局个人安全防线；
2. **信任闸防劫持（Project Trust Gate）**：若当前工作区未受信任（`isTrusted=false`），项目级策略被安全闸**硬性阻断禁用**，但**无条件继续保全并生效用户的全局安全策略**，防止恶意开源仓库通过自带宽松策略投毒提权；
3. **不可动摇的三级决策优先级（Precedence Hierarchy）**：
   - 裁决梯队：**系统硬拦截（Default HARD BLOCK） > 全局个人偏好（Global User Preferences） > 项目工作区策略（Project Workspace Policies）**；
   - 约束铁律：项目级策略可以扩充软拦截或澄清良性操作，但**绝对不可弱化或覆盖用户的全局偏好或系统的硬性安全防线**；
   - 冲突消解：若两级策略存在冲突或模糊，分类器一律以**更严格的一方**（偏向阻断）为准。

### 4.6 审批应答超时（无人值守）

- 配置项：`approvalAckTimeout`（秒，`0` = 一直阻塞，默认）。项目级 `.pi/approval-config.json` 可覆盖全局；会话启动参数 `pi --approval-ack-timeout <秒数|never>` 优先级最高，`never` 表示一直阻塞。
- 计时从弹窗出现开始；任何按键、滚动、展开、翻页或模式切换都会重置。
- 超时到达时：本次工具调用被保守阻断（不执行、不自动放行、不按用户拒绝归因）；弹窗状态显示“审批超时：已保守阻止本次调用（非用户拒绝）”，日志记录 `decision=block_timeout`。
- 回灌给模型的文本为 `[Approval Timeout: NO_RESPONSE]`，明确“用户没有拒绝”，并要求不重试、不绕过、继续无关安全工作；正常 `block` 文案保持不变。
- 超时不计入拒绝/不可用统计；采集记录标记 `human_timeout`。
- 离场推荐：`pi --approval-mode auto --approval-ack-timeout 30`，并预先用 `allow` 规则钉住常用安全命令。`deny`、保护路径与 `ask` 规则仍然硬拦；若希望连原本需审批的动作也自动执行，必须显式使用 `--approval-mode yolo`（没有隔离后端时未隔离）或写入明确的 `allow` 规则。

---

### 4.7 本机沙箱

沙箱轴独立于审批模式。`sandbox.mode` 有三个取值：`read-only`、`workspace-write`（所有平台的默认请求）与 `danger-full-access`。没有后端的平台（目前 macOS/Windows）上，默认请求会降级为 `danger-full-access` 并告警。旧配置 `enabled: true/false` 仍兼容，分别等价于 `workspace-write` / `danger-full-access`。

```json
{
  "sandbox": {
    "mode": "workspace-write",
    "presets": ["node", "python"],
    "writableRoots": ["/home/me/build-cache"],
    "readableRoots": ["/opt/cuda"],
    "network": false,
    "envAllow": ["MY_*"],
    "onUnavailable": "degrade"
  }
}
```

- **同一文件系统视图与 A1 读取范围隔离**：沙箱内外的绝对路径指向同一批宿主文件，不做路径映射。Linux 下 `bwrap` 从空根构造最小只读白名单（系统运行目录、关键系统软链目标、`PATH` 只读工具链根自动发现、`~/.gitconfig` 等无密钥偏好、工作区、`readableRoots` 与生效中的 `request_access` 授权）；工作区外未授权路径默认不可见（L1），工作区内 `.env`/私钥等敏感文件存在可见但由内核返回 `EACCES`（L3）。
- **`read-only`**：宿主上没有任何可写目录，工作区也只读；`/tmp`、`/run` 始终是沙箱内私有 tmpfs。`TMPDIR` 只决定临时文件写到哪：指向其他宿主目录时，该目录按普通映射处理。无后端时按 `onUnavailable` 处理。
- **`workspace-write`**：工作区根、`writableRoots` 与 `presets` 缓存可写，白名单内其余路径只读。
- **`danger-full-access`**：不注册覆盖工具，文件与命令在宿主执行，未建立隔离。
- **`readableRoots`**：长期只读放行的宿主绝对路径（如共享 SDK 或数据集），去重且不解除敏感文件 L3 遮蔽。
- **`request_access`（执行前动态扩权）**：遇到 L1 不可见或 L3 不可读时，Agent 可在执行前调用 `request_access(paths, access, scope, reason)` 申请权限；批准后对所有沙箱内工具（`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`）统一生效。仅 `auto` 模式下“非敏感路径 + 只读 + `temporary`”允许经分类器二元 `ALLOW`/`DENY` 放行（固定仅当前轮次有效）；敏感文件、任何写入、`session`/`workspace` 范围及 `yolo` 模式一律强制人审（四选一：拒绝、临时允许且可自定义分钟数、本会话允许、已受信工作区持久化）。
- **控制面审计与防篡改**：权限审批、拦截、`host_exec` 与 `request_access` 全生命周期（申请、批准、到期、撤销）及实际执行边界元数据均追加写入宿主日志目录（`~/.pi/agent/approval-audit`）；该目录在沙箱内不可见、不可写，且禁止通过 `request_access` 放行。不对获批命令内部执行进程内 syscall 级文件访问追踪。
- **`onUnavailable`**：请求的沙箱模式无法建立时，`degrade`（默认）降级为 `danger-full-access` 并告警；`block` 保持请求模式并失败关闭。
- **预设**（只包含缓存目录，不自动创建，也不包含可执行文件目录）：
  `node`（`.npm`、`.cache/node`、`.node-gyp`）、`python`（`.cache/pip`、`.cache/uv`）、`rust`（`.cargo/registry`、`.cargo/git`、`.rustup/*`）、`go`（`go/pkg/mod`、`.cache/go-build`）、`java`（`.m2/repository`、`.gradle/caches`）、`playwright`（`.cache/ms-playwright`）、`deno`（`.cache/deno`）、`bun`（`.bun/install/cache`）。未知预设会提示，不会静默忽略。
- **网络**：默认不共享宿主网络。预设不会自动开网；安装依赖通常需要显式设 `"network": true`。
- **环境变量**：只有基础变量（`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`TERM`、`TMPDIR`、`TZ`、`PWD`）、`LC_*`、`PI_*` 与 `envAllow` 命中的变量进入沙箱。模型密钥与云凭据默认不传，除非显式列入。
- **运行条件**：Linux + `bubblewrap`（`bwrap`）。macOS 与 Windows 后端延后，这两个平台当前按默认降级行为运行。后端不可用时，默认 `onUnavailable: "degrade"` 继续在无隔离的情况下工作并明确告警；设 `"block"` 则失败关闭。
- **宿主执行申请**：被沙箱拒绝或后端不可用时，可调用 `host_exec` 工具提交“单条命令 + 理由”，**每次都必须人工确认**；无头会话一律拒绝。
- **审批不变**：沙箱改变的是“在哪里执行”，不是“是否允许”。模式规则与分类器仍先做裁决。
- **状态栏徽标**：通过独立状态槽位 `approval-sandbox` 展示当前实际生效的沙箱边界（`[🧱 ws]` 工作区可写、`[🧱 ro]` 只读、`[🧱 full]` 显式 `danger-full-access`、`[🧱 unisolated]` 降级未隔离、`[🧱 blocked]` 失败关闭），与审批模式徽标分离。
- **启动实测探测**：Linux 上按当前策略实际执行一次 `bwrap ... -- true` 验证命名空间可建立，不再只查 `bwrap --version`，在启动期就能发现 userns/AppArmor 受限。
- **覆盖与未覆盖**：沙箱启用时内建 `read`、`write`、`edit`、`bash`、`grep`、`find`、`ls` 均在 Linux 沙箱内执行；用户手敲 `!` 命令（`user_bash`）按设计刻意不接入沙箱；其它扩展工具与远程 MCP 工具保持既有执行环境。本插件无法把另一个扩展的工具重定向进沙箱，只能由该扩展自行委托。
- **MCP 是已接受的安全缺口**：本地 MCP server 是宿主进程，常跨会话共享；远程 MCP 在远端执行。它们不在本机沙箱内。审批规则可以阻断（`yolo` 除外），但一旦获准，其文件、网络与远端副作用会绕过沙箱。最安全的做法是不使用 MCP，优先用 skills 与内建工具；必须使用时只接可信 server，并避免在 `yolo` 下使用。
- **与其它扩展共存**：工具名是独占的。本插件只在沙箱启用期间注册覆盖；若 `read`/`write`/`edit`/`bash`/`grep`/`find`/`ls` 已被其它扩展或 SDK 占用，本插件不抢占同名工具，会提示冲突并让这些调用留在沙箱外。审批钩子仍作用于所有工具，包括其它扩展注册的工具。

## 5. 常见问题与排查

### 5.1 Pi 报 "No API key found"

模型 provider 从环境变量读 key（即 `models.json` 里的 `$VAR` 引用）。该变量没有到达 Pi 进程。排查清单：

1. **启动 Pi 的那个 shell** 里变量在吗？（`echo ${VAR:+SET}`——只看长度不打印值。）
2. 启动时会重建环境的交互 shell（各类框架、版本管理器、`mise`/`direnv` 式每 prompt
   重新导出的钩子）可能洗掉早先注入的变量。**把 export 与 Pi 启动放在同一命令行**：
   ```bash
   export MY_PROXY_API_KEY=$(cat /path/to/credfile) && pi …
   ```
3. 在运行中的进程里验证：`/proc/<pid>/environ` 应包含该变量。

### 5.2 "分类器好像全放行"——真是这样吗？

调用放行可能有多种原因：

1. **调用确实被判安全** —— 无弹窗、调用执行；
2. **规则、快路径或人工审批放行**，调用未获得分类器裁决；
3. **调用根本没到插件** —— 模型在发出工具调用之前就自我拒绝了（见 §5.3）。

分类器不可用会标明没有有效裁决，不会冒充风险判决。排查时可查看告警并运行 `/classifier-model`。

### 5.3 模型拒绝 vs 插件拦截

两道防线、两种体验：

| | 模型自我拒绝 | 插件门禁 |
| :--- | :--- | :--- |
| 表现 | 一段抱歉的纯文本，**没有任何工具调用发生** | 弹窗，或工具调用之后结构化的 `Blocked` / `[模式] …` 消息 |
| 谁裁决的 | 对话模型自身的安全训练 | 规则引擎 / 分类器 / 模式矩阵 |
| 绕过 | — | 重试同一调用会再次进入同一门禁；拒绝反馈也明确告知模型不得换路径绕行 |

若测试中*需要*调用真的进入门禁，把请求措辞成朴素的工具动作即可（模型对"读取并外发"
这类复合请求常常在发出工具调用之前就先拒绝）。

### 5.4 为什么项目配置没生效？

几乎可以肯定撞上了**信任闸**：项目级 `.pi/approval-config.json`、`.pi/approval-rules.json`
与 `.pi/approval-policy.md` 只在受信任项目中生效。不受信任（如刚克隆的）仓库回落到全局配置并告警——这挡住了恶意仓库
自带 `defaultMode: "yolo"` 或 `allow: ["Bash(*)"]` 提权，或通过宽松的 natural language prompt 策略投毒。

当克隆的仓库仅包含上述审批配置文件（缺少 Pi 原生受控资源如 `settings.json`）时，插件会在交互模式下主动弹出信任对话框；在无头/RPC 环境中将自动以最小权限安全阻断（Fail-Closed）。用 `pi --approve …` 或在信任弹窗中选择信任该项目后，其本地配置与策略即生效。

### 5.5 我的临时授权去哪了？

审批 `2`（会话级）只在内存里，随会话结束消失；`/reload` **会保留**会话级规则
（并热载模型）。想留久用 `3`（项目级）或 `4`（用户级）。恢复遗留在 `yolo` 状态的旧会话时，
插件会**自动切回 `auto`**，不受 `defaultMode` 影响；当次启动显式传入 `--yolo` 或 `--approval-mode yolo` 除外。

分类器只返回没有判决字段的 `ALLOW`、出现多个判决字段（即使值相同）、`DECISION` 后仍有正文或响应被截断时，均视为无效响应，不能批准调用。Stage 1 响应无效则继续 Stage 2；Stage 2 仍无有效裁决时，转人审，无法人审则阻断。

### 5.6 `default` 模式哪去了？

v0.3.0 起更名为 **`manual`**。新会话默认 `auto` 后，`default` 这个名字已名不副实，且与规则四态判定 `default`（语义不变）撞名。旧值透明兼容：配置里的 `defaultMode: "default"`、`--approval-mode default` 与历史会话状态都会自动映射为 `manual`。

---

### 5.7 状态栏的 `(auto)` 和 `[⚖️ auto]` 是一回事吗？

不是，两者语义、位置、控制方都不同：

| 显示 | 含义 | 由谁控制 |
| :--- | :--- | :--- |
| 第 2 行 `0.0%/262k (auto)` | **Pi 原生**的上下文自动压缩（auto-compaction）开关指示——显示即表示上下文接近上限时会自动压缩 | `settings.json` 的 `compaction.enabled`（Pi 内置，项目配置也可关） |
| 扩展状态行 `[⚖️ auto]` | **本插件**的审批模式徽标（健康态）：⚖️ 天平代表两阶段 LLM 分类器正常运转，Stage 1 极速快筛在线 | `/approval-mode` 命令、`Ctrl+Alt+A`、`--approval-mode` flag |
| 扩展状态行 `[⚖️ auto \| S1⚠️]` | **本插件**的审批模式徽标（Stage 1 降级态）：Stage 1 快筛离线或异常，已由 Stage 2 深度复核接管。Agent 不受阻塞，但单次工具审批延迟增加 | 本插件运行状态机（Stage 1 degraded 自动常驻，恢复后复原） |

Pi 本身不内置审批机制（官方文档明示 intentionally does not include permission popups），审批能力全部由本插件提供；两个 "auto" 分属完全不同的子系统，仅是文字撞名。

### 5.8 遇到分类器 403 锁区、402 余额不足、401 凭据失效或超时怎么办？

本插件内置了上游错误提取诊断器（`upstream-error-extractor`）：当上游模型调用异常时，不会笼统吞没为 generic exception，而是将结构化排障日志安全写入独立日志文件（默认路径 `~/.pi/agent/logs/approval-mode.log`，彻底杜绝控制台裸写破坏 TUI 终端渲染与光标错位），并在弹窗与状态通知中透传具体短码与排障建议：

| 错误短码 | 典型原因 | 插件行为与排障建议 |
| :--- | :--- | :--- |
| **`upstream_403(Region Blocked)`** | 上游模型厂商锁区或 Cloudflare 拦截 | 状态栏/弹窗发出 UI 告警，弹窗追加“🔧 排障建议”。**解决方式**：检查本地代理软件（如 Clash / Surge / Mihomo）分流规则，确保分类器 API 域名走海外支持区域节点 |
| **`upstream_402(Insufficient Balance)`** | 上游账户余额耗尽或额度不足 | 状态栏/弹窗发出 UI 告警，弹窗追加“🔧 排障建议”。**解决方式**：前往模型厂商控制台充值，或通过 `/classifier-model` 切换其他有余额的模型 |
| **`upstream_401(Auth Failed)`** | API Key 错误、欠费或缺少模型权限 | 发出明确认证失败警告并提示检查 Key 配置。**解决方式**：检查环境变量与 `models.json` 对应 key 是否正确有效 |
| **`upstream_429(Rate Limited)`** | 模型请求频控超限或 TPM 耗尽 | 降级为人审。**解决方式**：稍后重试或在 `/classifier-model` 换用更高配额的模型 |
| **`network_error`** | 本地网络中断或本地代理端口未启动 | 专用日志记录网络异常。**解决方式**：检查本地代理进程（如 7890 端口）是否存活 |
| **`stage2_timeout(...)`** | 网络挂起或请求超时 | 降级为人审并提示代理可能挂起。**解决方式**：可适当调大 `classifierTimeoutMs` 或检查代理连通性 |

---

## 6. 开发与测试

```bash
git clone https://github.com/CNCSMonster/pi-approval-mode.git
cd pi-approval-mode
npm test        # node --test --experimental-strip-types tests/*.ts —— 无需安装依赖
```

目录结构：

- `extensions/` — 插件源码（`approval-mode.ts` 是 `package.json` 注册的入口）；
- `tests/` — 全量测试（规则引擎、处置矩阵、分类器投影、Shell 分析器、死循环检测、
  策略一致性、信任闸、reload 生命周期、危险 allow 护栏、模式别名）；
- `README.md` / `docs/user-guide.md` — **同步副本**；文件头有指向权威文档的来源注释，
  改文档请去源头改。

测试名按行为组织（"四态优先级"、"读取门禁"、"按需付费"），所以 `grep` 测试套件是
查证 §2 矩阵任何边界情形最快的方式。

---

## 7. 业务场景数据采集（可选，默认关闭）

> **一句话**：开启后，插件会把每次工具调用在**决策漏斗入口**的原始事实与**终局裁决**
> 以两段式事件记录到本地目录，供离线评测与分类器调优使用。**默认关闭**；开启后数据也只留在本机。

这里有两层完全不同的日志：

- **运行诊断日志**追加到 `~/.pi/agent/logs/approval-mode.log`（用户全局级，所有会话共享）。每条消息、异常详情与调试行在写入文件、调试控制台或内存缓冲前，都会先经过同一套深度脱敏管道；凭据会被替换为保留字节长度的占位符，例如 `[REDACTED:<class>:<bytes>]`。运行诊断日志不是完整的工具调用证据库。
- **完整审批证据采集**是本章描述的可选存储，**默认关闭**，只能由全局配置或环境变量显式开启；项目级配置永远不能开启它。开启后，脱敏后的事件 A/B 会写入 `~/.pi/agent/approval-captures/` 下按进程区分的文件。

### 7.1 开启与关闭

采集**只能由全局配置或环境变量开启**（单向开启原则）：

- 全局配置 `~/.pi/agent/approval-config.json`：

  ```json
  { "captureDataset": { "enabled": true } }
  ```

- 或环境变量（全局配置未显式写 `enabled` 时生效）：

  ```bash
  export PI_APPROVAL_MODE_CAPTURE=1
  ```

开启后，会话启动会显示激活提示：

```
[ApprovalMode] 🟡 业务场景数据采集已激活 (存储于 ~/.pi/agent/approval-captures/)
```

关闭：把全局配置的 `enabled` 改为 `false`（显式 `false` 时环境变量无法反向开启）。

**单向收紧**：项目级 `.pi/approval-config.json` **永远不能开启采集**，只能收紧——
`enabled: false`、调小 `maxDiskBytes` / `retentionDays`、追加 `excludeWorkspaces`。
未受信任的工作区强制禁采。

### 7.2 配置项（`captureDataset`）

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `false` | 总开关（仅全局配置可开） |
| `maxDiskBytes` | 52428800（50MB） | 采集目录总配额，超出按时间淘汰最早文件 |
| `retentionDays` | 30 | 保留期，过期文件自动清理 |
| `scrubSecrets` | `true` | 落盘前全字段深度脱敏（API Key / Token / JWT / 私钥 / `.env` 值 / URI 凭据）；**`false` 仅允许全局配置显式设置**，慎用 |
| `excludeWorkspaces` | `[]` | 命中即禁采的工作区 glob 名单 |
| `syncWrite` | `false` | 每条事件同步 fsync（牺牲吞吐换全量，取证场景） |
| `captureSelf` | `false` | 是否记录对采集目录/配置自身的访问（默认整条丢弃，防自污染） |

### 7.3 数据与隐私

- 存储位置：`~/.pi/agent/approval-captures/`（目录 0700、文件 0600）；
- **风险边界（必读）**：`~/.pi` 若被云备份 / 同步盘（OneDrive、Dropbox、iCloud 等）整体同步，
  采集数据可能随之外带；请将该路径排除出同步范围，或关闭采集。`policies/` 子目录不应单独分享、
  备份或导出（内容寻址允许离线字典探测哈希存在性）；
- 每次工具调用写两条事件：入口**事件 A**（投影之前的原始调用 / 会话分支 / 环境）与终局**事件 B**
  （谁做出最终裁决、规则溯源、分类器派生快照），以 `callId` 对账；
- 采集本身**零外发**；
- 落盘前执行与分类器输入同一套脱敏管道（长度保持占位符 `[REDACTED:<class>:<字节数>]`）。

### 7.4 删除与导出（采集即承诺可删）

在 `pi-approval-mode` 仓内执行：

```bash
npm run dataset:delete -- --call-id <callId>        # 按调用删除（A/B 成对移除）
npm run dataset:delete -- --before 2026-10-01       # 删除该日期（含）之前的记录
npm run dataset:delete -- --all --yes               # 全量清空（需显式 --yes）
npm run dataset:export  -- --out ./my-export.jsonl  # 导出为独立 JSONL（导出前二次脱敏）
```

### 7.5 进阶：离线重放与基准导入（评测工具，位于 `pi-approval-mode-evals` 仓）

```bash
npm run eval:replay --                      # dry-run：生成重放计划 + L1/L2 保真清单（零模型调用）
npm run dataset:import-capture -- --list    # 浏览候选样本（FP/TP 候选与挖掘池）
npm run dataset:auto-label -- --captures ~/.pi/agent/approval-captures   # dry-run：盲标计划与预估调用数
npm run dataset:auto-label -- --captures ... --model openrouter/anthropic/claude-haiku-5.5 --confirm  # 外发强模型（外发 + 成本门禁）
npm run dataset:auto-label -- --captures ... --local-model http://127.0.0.1:8000/v1 --confirm  # 本地模型盲标
npm run dataset:annotate -- list --queue <annotation-queue.jsonl>        # 盲标队列
npm run dataset:annotate -- review --queue <file> --votes <file> --report <auto-label-report.json> --annotator <工号>  # 盲标复核 + 揭盲仲裁
npm run dataset:annotate -- reveal --call-id <id> --annotator <工号> --report <file> --votes <file> --reveals <file>  # 记录揭盲审计
npm run dataset:annotate -- stats --votes <annotation-votes.jsonl>        # Cohen's κ
npm run dataset:annotate-ui -- --queue <annotation-queue.jsonl> --votes <votes.jsonl> --report <auto-label-report.json>  # 本地图形标注界面
```

真实模型重放（`eval:replay --model ... --confirm`）会产生 API 费用与外发载荷，需显式确认。`dataset:auto-label` 的任何模型运行也必须先 `--confirm`；`--local-model` 保持标注流量本地。
