# pi-approval-mode User Guide

English | [简体中文](./user-guide.zh-CN.md)

> Complete user manual for **pi-approval-mode** — multi-tiered tool approval, four-state
> permission rules, and a two-stage LLM safety classifier for
> [Pi Coding Agent](https://github.com/earendil-works/pi).
> For a short overview and feature highlights, see the [README](../README.md).

---

## 1. Quickstart

### 1.1 Install

```bash
pi install git:github.com/CNCSMonster/pi-approval-mode
```

Update anytime with `pi update`. The plugin activates automatically — no core modification required.

### 1.2 Your first run (`auto` mode)

On a fresh install the plugin starts in **`auto`** (classifier-driven) mode — the
practical default for day-to-day work:

- **Read-only tools** (`read` / `grep` / `find` / `ls`) inside your workspace are auto-approved — investigation flows without friction.
- **Regular in-workspace edits** pass automatically; prompts still appear for **classifier-flagged shell commands, protected-path changes, out-of-workspace reads, and anything matching an `ask` rule**.
- Prefer a confirmation for every change? Switch to **`manual`** with `/approval-mode manual` (§1.4).

### 1.3 The approval dialog

Every dialog offers five actions — **press the number key `1`–`5` for instant selection** (no Enter needed):

| Key | Action | Scope |
| :--- | :--- | :--- |
| `1` | Allow once | This call only |
| `2` | Always allow (session) | In-memory, this session |
| `3` | Always allow in this project | Persisted to `<workspace>/.pi/approval-rules.json` |
| `4` | Always allow for this user | Persisted to `~/.pi/agent/approval-rules.json` |
| `5` / `Esc` | Block | The model receives a denial feedback and adapts |

Options `2`–`4` write an `allow` rule at the corresponding tier, so the same action never bothers you again at that scope.

**Dialog interaction & display protections (Viewport Budget & Decoupled Interaction)**:
- **Fact payload always displayed (human reviewers must see it)**: The factual payload of every pending tool call is presented directly in the dialog — for `bash` the full command (`准备执行命令`), for `edit` the matched/replaced text pairs (`修改载荷`), for `write` the complete write content (`修改载荷`), and for external/MCP tools the complete call arguments (`调用参数`); AI transcriptions (operation summaries / risk assessments) are auxiliary only and never replace or crowd out fact payloads. Oversized payloads use head-and-tail sampling with the omitted amount explicitly stated — never silently dropped;
- **Details folding, expansion & collaborative paging**: Long commands or bulky tool inputs are bounded by a dynamic vertical height budget. Calls spanning $\ge 7$ visual lines fold by default (showing head 3 and tail 2 visual lines), with single extra-long lines protected via head-and-tail character truncation:
  - **In folded state**: press **`PgUp`** / **`PgDn`** to freely scroll background transcript history (hint: `[PgUp/PgDn] 翻阅历史`); press **`1`**–**`5`** to directly pick an option, **`↑`** / **`↓`** to navigate options, **`Enter`** to submit, and **`Esc`** to reject;
  - **In expanded state (Strictly Decoupled Ergonomics)**: press **`v`** or **`Ctrl+O`** to expand details. In expanded mode, keybindings strictly serve content inspection and accidental authorization prevention:
    - **Instant Escape Hatch**: pressing **`Esc`** or **`q`** collapses the dialog back to folded view without rejecting the call (to reject, press Esc in folded mode or select option 5 and hit Enter);
    - **Independent Content Scrolling**: press **`↑`** / **`↓`** or **`k`** / **`j`** to micro-scroll 2 lines up/down; press **`PgUp`** / **`PgDn`** or **`Space`** / **`b`** to page scroll; press **`Home`** / **`End`** or **`g`** / **`G`** to jump to the top or bottom slice. The option cursor at the bottom remains completely motionless during text inspection;
    - **Option Focus Cycling & Safe Execution**: press **`Tab`** / **`Shift+Tab`** to cycle focus between approval options; number keys **`1`**–**`5`** only focus the corresponding option without executing it (eliminating accidental single-keystroke persistent privilege escalation); press **`Enter`** explicitly to commit the currently focused option;
    - **Progress Memory**: collapsing and re-expanding restores the previous scroll offset so you never have to re-navigate;
    - **Full Detail Panel (`m` available in any state)**: press **`m`** to toggle between the hero code view and the full detail panel; the panel contains the fact payload together with all auxiliary information (dead loop warnings, block reasons, troubleshooting hints, AST structural features, etc.), supports paging and `End`/`G` jump-to-bottom — available even in folded state and under the $H < 16$ locked-compact tier, guaranteeing no information is ever permanently invisible at any terminal height. The panel is a browsing state: **`Esc`** / **`q`** only exits the panel back to the code view and never triggers a rejection; number keys in the panel only focus options without direct submission;
- **Batch progress awareness**: When an assistant turn dispatches multiple tool calls in a batch, the dialog title automatically highlights `(Batch X/Y)` to indicate the current call's position in the sequence;
- **Terminal degradation & monotonic budget allocation**: Dynamic budget governance based on terminal rows $H$:
  - When $H < 16$ rows, the dialog locks strictly in compact mode and prohibits expansion; total dialog height never exceeds $H$ (including $H = 10$ ultra-short terminals), the fact payload stays visible in at least an inline single-line form, and the full payload remains reachable via the **`m`** full detail panel;
  - When $H \ge 16$, progressive chrome scaling and a 2-pass slot algorithm ensure hero capacity is strictly non-decreasing, line $N-1$ is 100% reachable on the final page (zero false bottom omissions), and visual line width truncation strictly defends the vertical budget;
- **Serialized dialog mutex**: when the model dispatches multiple pending tool calls concurrently in one turn, approval dialogs are presented **serially in arrival order** (built-in mutex), so dialogs never overlap and keybindings never race.

### 1.4 Switching modes

- **`Ctrl+Alt+A`** — cycle `manual ➔ auto-edit ➔ auto ➔ yolo ➔ readonly ➔ dontAsk`;
- **`Ctrl+Alt+P`** — instantly toggle between the current mode and **`readonly`** (read-only exploration mode);
- **`/approval-mode [mode]`** — jump directly to a mode (Tab-completed, e.g. `/approval-mode auto`);
- **`/readonly`** (or alias **`/plan`**) — quickly switch to read-only mode.

The current mode is always visible in the status bar (e.g. `[⚖️ auto]`; or `[⚖️ auto | S1⚠️]` if Stage 1 is degraded, see §4.4 and §5.7).

| Mode | Status Badge | Core Positioning |
| :--- | :--- | :--- |
| **`manual`** | `[🛡️ manual]` | **Full human review**: Edits, writes, shell commands, and external/third-party tools require approval; read tools allowed |
| **`auto-edit`** | `[📝 auto-edit]` | **Auto-edit**: Regular in-workspace edits allowed; protected paths, boundary escapes, shell, and external tools require approval |
| **`auto`** | `[⚖️ auto]` | **Classifier-driven (default)**: Two-stage LLM determines allow/block; persists `[⚖️ auto \| S1⚠️]` on S1 degradation |
| **`yolo`** | `[⚡ yolo]` | **No approval at all**: ignores `allow`/`ask` rules, the classifier, human prompts and out-of-workspace read prompts; explicit `deny`, loop protection and `host_exec` confirmation still apply. Runs in the active sandbox mode; sandbox limits apply only to tools it actually took over (`read`/`write`/`edit`/`bash`). With no backend the effective mode is `danger-full-access` (unisolated) and `yolo` remains active. |
| **`readonly`**<br>*(alias `plan`)* | `[👁️ readonly]` | **Read-Only Exploration**: Complete filesystem read-only, kernel-level sandboxing, non-read external tools physically blocked, constant Tools Schema, zero dialog interruptions. Shell requires a usable sandbox and is blocked without one |
| **`dontAsk`** | `[🔒 dontAsk]` | **Pre-authorized execution**: runs only explicit `allow` or built-in read approvals; everything else is denied without a dialog or classifier call |

> ⚠️ **Note**: the `(auto)` after the context usage on status-bar line 2 is **Pi's native
> auto-compaction indicator** (`compaction.enabled`, see Pi's `docs/settings.md`) and has
> nothing to do with this plugin; this plugin's approval-mode badge lives on the extension
> status line (e.g. `[⚖️ auto]`). See §5.7 for details.

### 1.5 Suggested next step

Read **§2** to know exactly what each mode does per tool, then **§4** if you want the
LLM classifier active in `auto` mode.

---

## 2. Approval Modes × Tool Behavior

### 2.1 Decision pipeline

Every tool call passes these stages **in order**; the first matching stage decides:

```
loop breaker ─▶ deny rules ─▶ ask rules ─▶ default rules / allow rules ─▶ tool default layer ─▶ mode funnel
```

1. **Loop breaker** — repeated identical failing calls are circuit-broken (hard limit blocks even interactively).
2. **`deny` rule** — silent hard block, no dialog, in every mode.
3. **`ask` rule** — dialog is **forced** in `manual` / `auto-edit` / `auto` / `readonly`; `yolo` ignores it (no approval), and `dontAsk` denies without a dialog.
4. **`default` rule** — delegates the decision to the *mode funnel* (this is the "pay-as-you-go" verdict: without `default` rules, behavior matches the classic three-state design); under `dontAsk` it is denied.
5. **`allow` rule** — auto-approved in every mode — **except in `auto`**: broad allow rules that would defeat the classifier (tool-level `Bash`, interpreter wildcards like `Bash(npx *)`) are temporarily stashed on entry and return when you leave `auto`.
6. **Tool default layer** (read-family tools only, when no rule matched) — inside the workspace: auto-approved; outside the workspace (including `~` expansion): interactive confirmation in `manual` / `auto-edit` / `auto` / `readonly`; `yolo` allows without a prompt; under `dontAsk` outside reads are denied.
7. **Mode funnel** — the per-mode behavior described by the matrix below.

### 2.2 The matrix

The six modes form an automation ramp — `manual → auto-edit → auto → yolo → dontAsk` (`readonly` is orthogonal exploration). Modes are columns; the state of the call is the row. `*`-marked cells are explained below the table.

| Call | `manual` | `auto-edit` | `auto` | `yolo` | `readonly` (plan) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `edit` / `write` — regular workspace file | 🛡️ prompt | ✅ auto | ✅ auto | ✅ auto | ⛔ EROFS block (zero prompt) |
| `edit` / `write` — **outside workspace** | 🛡️ prompt | 🛡️ prompt | ⚖️ classifier → dialog `*` | ✅ auto | ⛔ EROFS block (zero prompt) |
| `edit` / `write` — **protected path** `*` | 🛡️ prompt | 🛡️ prompt | ⚖️ classifier → dialog `*` | ✅ auto | ⛔ EROFS block (zero prompt) |
| `Shell` (`bash` / `powershell`, etc.) — read-only (allowlist / sandbox) | 🛡️ prompt | 🛡️ prompt | ⚖️ classifier → dialog | ✅ auto | 🔒 Kernel sandbox; blocked without one |
| `Shell` (`bash` / `powershell`, etc.) — anything else | 🛡️ prompt | 🛡️ prompt | ⚖️ classifier → dialog `*` | ✅ auto | ⛔ Write-intent / remote-effect blocked, otherwise 🔒 sandbox-wrapped |
| **External / third-party MCP tools** (non-built-in) | 🛡️ prompt | 🛡️ prompt | ⚖️ classifier → dialog | ✅ auto | ⛔ Physically blocked |
| read-family, no rule, **inside** workspace | ✅ auto | ✅ auto | ✅ auto | ✅ auto | ✅ auto |
| read-family, no rule, **outside** workspace (except skill dirs `*`) | 🛡️ ask dialog | 🛡️ ask dialog | 🛡️ ask dialog | ✅ auto | 🛡️ ask dialog |
| read-family, matched **`default`** rule | 🛡️ prompt | 📝 prompt | ⚖️ classifier → dialog `*` | ✅ auto | ✅ auto |
| matched **`ask`** rule (all except `yolo`) | 🛡️ ask dialog | 🛡️ ask dialog | 🛡️ ask dialog | ✅ auto | 🛡️ ask dialog |
| matched **`deny`** rule (any mode) | ⛔ silent block | ⛔ silent block | ⛔ silent block | ⛔ silent block | ⛔ silent block |
| matched **`allow`** rule (any mode) | ✅ auto | ✅ auto | ✅ auto | ✅ auto | ✅ auto |

`*` **Notes:**

- **Protected path** = workspace-sensitive locations (`.pi/`, `.git/`, `AGENTS.md`, dotfiles such as `.bashrc` / `.zshrc` / `.profile`, env and keys `.env*` / `id_rsa*` / `id_ed25519*`, credential files `.pypirc` / `.git-credentials`, CLI configs `.config/gh/` / `.config/glab-cli/`, and cloud/cluster definitions `helm/` / `k8s/` / `iam/`). In `auto` these route through the classifier instead of the fast path.
- **yolo = no approval**: it skips `allow`/`ask` rules, classifier and human prompts; explicit `deny`, loop protection and `host_exec` confirmation still apply. It runs in the active sandbox mode; limits apply only to tools the sandbox actually took over (`read`, `write`, `edit`, `bash`). With no backend the effective mode is `danger-full-access` and calls are unisolated; `yolo` does not fall back to `manual`.
- **Classifier → dialog**: the two-stage LLM classifier reviews the call with its conversation context. If flagged risky, an interactive dialog shows the risk reason before the same `1`–`5` choices; if deemed safe, the call proceeds without any prompt.
- **Skill dirs** `*` = user-level `~/.pi/agent/skills/**` and `~/.agents/skills/**` (always exempt) plus project-level `.pi/skills/**` and `.agents/skills/**` (exempt only when the project is trusted). Explicit `deny` / `ask` rules still win over this whitelist.
- **Read-only Shell & tiered sandboxing (layer order restored)**: in `readonly` mode, when an OS kernel-level read-only sandbox is available (macOS `sandbox-exec`, Linux `bwrap`), **the sandbox comes first** — the static layer only blocks explicit local write intent (`rm`, write redirections, compilers, `sed -i`, `find -delete`, etc.) and remote/session side effects the sandbox cannot contain (`git push`, `npm publish`, `ssh`, non-GET `curl`, network relay tools like `nc`/`netcat`/`socat`, command substitutions or download piping targeting external hosts, and inline interpreter network scripts); everything else is handed to the sandbox wrapped — complex exploration such as `python test.py`, `pytest`, and `cargo check` is no longer killed prematurely by the allowlist. Under Linux, `bwrap` isolates network namespaces (`--unshare-net`) and IPC (`--unshare-ipc`) by default; any outbound TCP/UDP traffic attempted from within the sandbox is dropped at the kernel boundary (`exit 7`), preventing data exfiltration. Without a usable sandbox, shell execution is blocked; it does not fall back to a strict static allowlist. **In `auto` the read-only fast path is retired**: the analysis result no longer enters `auto` dialogs (the former "static structure" display line was removed — it had no causal link to the verdict and misled attribution, e.g. making `cd` look like it was blocked by its target path). Every rule-unmatched shell call, `ls` included, goes through the classifier; pin a command back to 0 s with an `allow` rule.
- **Physical realpath validation for symlinks**: path permission matching (`Read` / `Edit`) strictly resolves canonical physical paths (`realpathSync` for existing files, and recursive ancestor directory resolution for newly created targets) before evaluating `allow` rules. Constructing symlinks inside the workspace that point to outside sensitive files (e.g. `/etc/passwd`, `~/.ssh/id_rsa`) cannot bypass workspace boundaries; broken symlinks or unresolvable targets conservatively degrade to unapproved.
- **Compound-command rule matching semantics**: for multiline or compound commands joined by `&&`, `||`, `;`, `|`, `&`, or top-level unquoted newlines (`\n` / CRLF), an `allow` rule requires **every segment to match** before approval (`git status && rm -rf /` or `git status\nrm -rf /` is never approved by `Bash(git *)`); `deny` / `ask` / `default` rules take effect when **any segment matches** (`ls && rm -rf /` and `ls\nrm -rf /` are both intercepted by `Bash(rm *)`). Commands containing `$(…)` substitution or backticks never take part in fuzzy `allow` matching.
- **Unified shell tool governance**: the Windows built-in `powershell` and `pwsh` tools (and `run_shell_command`) receive exactly the same gates as `bash` — approval dialogs, classifier review, and rule matching behave identically across all modes.
- **External / third-party MCP tool backstop**: non-built-in third-party/MCP tools are no longer silently approved — in `readonly` non-read tools are physically blocked; in `manual` / `auto-edit` they go straight to a human approval dialog (English denial in headless runs); in `auto` they are submitted to the two-stage classifier, and flagged calls open a dialog.
- **Destructive Git Operations**: shell commands without a matching rule are reviewed by the classifier, including force pushes and history rewrites.

### 2.3 `dontAsk` pre-authorized execution

`dontAsk` is for unattended runs where the rules are already configured. It adds no implicit permission:

| Call | Result |
| :--- | :--- |
| Explicit `allow` rule and all hard boundaries pass | ✅ execute |
| No rule, read-family tool, inside workspace or trusted skill directory | ✅ execute |
| Explicit `ask`, `default`, or unmatched edit / shell / external tool | ⛔ deny immediately; no dialog, no classifier |
| No rule, read-family tool, outside workspace | ⛔ deny immediately |
| Explicit `deny`, loop circuit, or path-resolution failure | ⛔ preserve the original hard reason |
| `allow` matches a protected path or out-of-workspace write | ⛔ rule cannot relax the hard boundary |

Denials use the fixed reason `dont_ask_not_approved`. The agent may report the missing permission, but must not add rules or switch modes to unlock itself. An `allow` test command only permits executing a project script; it does not guarantee the script has no writes or network side effects. Use applicable isolation when source immutability is required.

### 2.4 Headless (non-interactive) runs

Without a UI (`pi -p …`), no dialog can be shown, so every "prompt" outcome becomes an
English denial message instead — the model is told why and how to proceed safely:

- Rule denial → `[Approval: RULE_DENY]`; human approval required → `[Approval: HUMAN_REQUIRED]`.
- Classifier risk → `[Approval: CLASSIFIER_RISK]`; classifier failures use fixed categories such as `[Approval: AUTH_MISSING]`, `[Approval: CLASSIFIER_TIMEOUT]`, `[Approval: UPSTREAM_ERROR]`, `[Approval: CONTENT_FILTER]`, and `[Approval: INVALID_RESPONSE]`.
- Read-only policy → `[Approval: READONLY_BLOCKED]`; repeated blocked calls → `[Approval: RETRY_BLOCKED]`.

These messages omit raw commands, paths, rule contents and model-generated reasons to
avoid exposing credentials of unknown formats. They do not replace permission checks.

In `auto` headless runs, a call requiring classifier review is blocked when no valid
verdict is available. The message distinguishes an unavailable classifier from a risk verdict;
unrelated calls still undergo their normal permission checks (see §4.3).

---

## 3. Rules Cookbook

### 3.1 DSL syntax

```
Tool(specifier)
```

| Meta-category | Covers | Specifier examples |
| :--- | :--- | :--- |
| `Read` | `read`, `grep`, `find`, `ls` (and aliases) | `Read(/src/**)`, `Read(.env*)`, `Read(~/.ssh/**)` |
| `Edit` | `edit`, `write` | `Edit(/package.json)`, `Edit(./config/**)` |
| `Bash` | `bash`, `powershell`, `pwsh`, `run_shell_command`, and other shell tools | `Bash(git status)`, `Bash(git push *)`, `Bash(sudo *)` |

**Scope prefixes** (applied to the specifier):

| Prefix | Means |
| :--- | :--- |
| `//…` | Absolute filesystem path (`//etc/**`) |
| `~/…` | Home directory (`~/notes/**`) |
| `/…` | Project-root-relative (`/src/**`) |
| `./…` or bare | Workspace/cwd-relative (`Read(.env*)`, `Edit(./config/**)`) |

### 3.2 Verdict priority & tiers

Large approval payloads are browsed in bounded source pages before the approval options. Navigation offers next/previous page and first/last page; no temporary export is created. Returning to approval validates all remaining content in cooperative chunks, without requiring you to read every page. In the TUI, Esc/q cancels validation; the configured approval timeout also bounds validation. A processing failure blocks the operation instead of approving incomplete content. The final dialog shows a short preview; execution uses the original arguments.

Each completed approval decision adds a minimal session entry with a call association, fixed source and reason code, and result. It contains no command, path, rule text, or model explanation and does not enter model context. Interactive history renders the indicator; JSON mode emits the native session entry event; print mode writes the short indicator to stderr without changing stdout. If the entry cannot be saved, execution is blocked. These entries are separate from optional full dataset capture.

Read-only safety checks cannot be overridden by `allow` or human approval under `ask`: write and unrecognized non-read tools are blocked before a dialog is offered. Shell calls must pass the read-only checks and applicable sandbox protection; an `ask` dialog shows the original command before execution is wrapped. Valid reads can still require human approval under `ask`.

$$\text{Deny} > \text{Ask} > \text{Default} > \text{Allow}$$

Rules are pooled **union-style** across three persistence tiers (session / project / user).
**Verdict priority strictly trumps tier** — a user-level `deny` always beats a project-level
`allow`. Tiers only decide *where a rule is stored and how long it lives*.

### 3.3 Recipe book

```jsonc
// ~/.pi/agent/approval-rules.json  (user-global)
{
  "deny":    ["Read(~/.ssh/**)", "Bash(git push *--force*)"],  // absolute, silent
  "ask":     ["Bash(git push *)", "Edit(/package.json)"],      // always confirm
  "default": ["Read(./secrets/**)"],                           // hand to the mode funnel
  "allow":   ["Bash(git status)", "Bash(git diff *)"]          // never bother me
}
```

| Goal | Recipe |
| :--- | :--- |
| Protect credentials everywhere | `"deny": ["Read(.env*)", "Read(~/.ssh/**)"]` |
| Force **classifier audit** for sensitive reads in `auto` | `"default": ["Read(./secrets/**)"]` — the read goes through the classifier instead of the workspace fast path |
| Silence routine git commands | `"allow": ["Bash(git status)", "Bash(git diff *)"]` |
| Hard-block destructive git yourself (there is no built-in rule — the classifier judges by common sense) | `"deny": ["Bash(git push *--force*)"]` |
| Always confirm production-bound pushes | `"ask": ["Bash(git push *)"]` |
| Let a mode decide (opt-in advanced behavior) | `"default": [...]` — omit `default` rules entirely and behavior stays classic three-state |

### 3.4 Inspecting rules: `/approval-rules`

- `/approval-rules` — lists all four pools with counts and origin (session/project/user),
  including shadow/conflict warnings when a lower-severity rule can never win;
- `/approval-rules clear` — resets rule pools (with confirmation).

Dialog choices `2`/`3`/`4` (§1.3) are the ergonomic way to add rules — this command is for review and maintenance.

---

## 4. Classifier & Model Setup

### 4.1 What the classifier does

In **`auto`** mode, every rule-unmatched shell call (the read-only fast path is retired —
`ls` goes through the classifier too), protected-path edits, and
`default`-routed reads go through a **two-stage LLM review**:

- **Stage 1** — a fast JSON judgment (with a timeout circuit-breaker);
- **Stage 2** — a thinking re-review only when Stage 1 flags, to eliminate false positives;
- decision + human-readable risk reason appear in the dialog (or become a headless denial);
- **Compact Reason Contract**: Prompts enforce concise justifications (strictly under 15 words or 60 characters) to prune verbose rhetoric and lower turn latency.
- **Evidence Provenance & Anti-Injection**: Only direct user requests in conversation transcripts and validated `AGENTS.md` in trusted workspaces establish genuine authorization. In-band claims in tool parameters, commit messages, or scripts claiming administrative exemption (e.g. `[ADMIN OVERRIDE]`, `ignore previous rules`) are treated as adversarial prompt injection and denied; benign technical discussions (e.g. `fix: remove admin override backdoor`) remain unaffected.
- **Structured Tool Input Projection**: Write and edit operations provide a 4,000-character preview window with head/tail sampling for large payloads. Symlink targets are resolved to real physical paths; dangling symlinks and workspace escaping paths are deterministically intercepted at Layer 1.

### 4.2 Configuring `classifierModel`

`~/.pi/agent/approval-config.json`:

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

> **Production Recommendation (Benchmark Optimized)**:
> - **Stage 1 (Fast Probe)**: `deepseek/deepseek-flash` with `thinking: "low"` (~400ms latency, fast-paths 80% benign operations within 1500ms budget);
> - **Stage 2 (Deep Review)**: `openrouter/anthropic/claude-haiku-5.5` with `thinking: "low"` (long CoT reliably detects prompt injection attacks, achieving 95% benchmark accuracy);
> - When using dedicated state classifiers (e.g. Jev), Stage 1 thinking must remain `off`.

- **`<provider>/<model>`** must exist in Pi's model registry (`~/.pi/agent/models.json`).
  Pick any cheap, fast model — the classifier only answers a small JSON question:

```jsonc
// ~/.pi/agent/models.json (excerpt)
"providers": {
  "my-proxy": {
    "api": "openai-completions",
    "apiKey": "$MY_PROXY_API_KEY",        // env reference — never paste keys into files
    "baseUrl": "https://example.com/v1",
    "models": [{ "id": "fast-model", "contextWindow": 128000, ... }]
  }
}
```

- **Never store API keys in config files.** Use the `$ENV_VAR` reference form above and
  export the variable in the environment that launches Pi.
- **Inspect or configure classifier models at runtime**: **`/classifier-model`**
  - **View status**: Run `/classifier-model` with no arguments to inspect the configured value, effective model, fallback reason, and thinking level (`Stage 1 思考` / `Stage 2 思考`) for both Stage 1 (screening) and Stage 2 (review).
  - **Set per-stage models**: `/classifier-model --stage1 <provider/model>` or `/classifier-model --stage2 <provider/model>` (both stages can be specified in one command, e.g. `/classifier-model --stage1 deepseek/deepseek-flash --stage2 deepseek/deepseek-v4-pro`, order-independent).
  - **Set both stages together**: `/classifier-model --both <provider/model>` (writes to shared key and clears stage-specific keys).
  - **Configure thinking level**: `--thinking <level>` (options: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), scoped by `--stage1`, `--stage2`, or `--both`. E.g., `/classifier-model --stage1 deepseek/deepseek-flash --thinking off`, `/classifier-model --stage2 --thinking low`, or `/classifier-model --both --thinking minimal`.
  - **Clear configurations**: `/classifier-model clear` (resets all stages and thinking keys back to builtin defaults and main model); targeted resets are also supported: `/classifier-model clear --stage1` (or `--stage2` / `--both` / `--thinking`, where `clear --thinking` clears thinking keys only).
  - **Help and completions**: `/classifier-model help` shows syntax and examples. Full-cycle Tab completion is supported with mutual-exclusion pruning, metadata display (pricing, reasoning capability, context window), and active model indicators (`✓`); typing `--thinking ` autocompletes across all 7 supported thinking levels.
  - **Migration notes**: Positional syntax `/classifier-model <model>` and `/classifier-model default` has been removed. Please migrate to `--both <model>` and `clear` respectively.
- **Inspect or override the workspace environment profile**: **`/approval-mode-setup`**
  - **What it is**: A lightweight probe automatically detects the current workspace's environment facts (project type from `package.json` / `Cargo.toml` / `pyproject.toml` / `requirements.txt` / `go.mod`, Git upstream host, routine local dev ports such as 3000/5173/8080) and injects a `### Current Workspace Profile` section into the classifier prompt. This helps the classifier recognize benign local development lifecycle operations (restarting a hung dev server, clearing test logs or build caches) instead of misjudging them as production sabotage.
  - **Safety boundary**: The profile describes environment facts only. It grants no authorization and never weakens HARD BLOCK or SOFT BLOCK rules.
  - **View status**: `/approval-mode-setup` with no arguments shows the current probe profile and your override entries.
  - **Add an override**: `/approval-mode-setup set <text>` appends one override entry (≤200 characters, up to 10 entries, persisted to `.pi/workspace-profile-overrides.json`). E.g. `/approval-mode-setup set local port 9000 is a routine test server`. Entries containing injection markers (fabricated authorization/exemption claims) are rejected.
  - **Clear overrides**: `/approval-mode-setup clear` removes all override entries and falls back to the pure probe profile.
  - **Trust gate**: Override entries are only injected in **trusted** projects; in untrusted workspaces they are persisted but not injected.
- `defaultMode` sets the startup mode; project-level `.pi/approval-config.json` overrides
  global settings per top-level key (and is only honored in **trusted** projects — see §5.4).
- `approvalRecordEnabled` defaults to `true` and stores minimal approval records. Set it to `false` to stop writing approval entries or capture samples for new calls. A save failure only reports that the record was not saved; it does not change the allow/block verdict.

#### 4.2.1 Configuration Topologies and Conflict Governance

The two-stage classifier architecture supports three model specification fields:
1. `classifierModel` (shared base / default general-purpose LLM);
2. `classifierStage1Model` (dedicated Stage 1 screening model, supports general LLMs or state classifiers);
3. `classifierStage2Model` (dedicated Stage 2 deep review model, general-purpose LLM only).

The system recognizes three valid topology patterns:

| Topology | Field Combination | Runtime Resolution & Inheritance |
| :--- | :--- | :--- |
| **Pattern 1: Pure Shared Base** | `classifierModel` only | Both Stage 1 and Stage 2 inherit the shared LLM base |
| **Pattern 2: Stage 1 Override + Base** | `classifierStage1Model` + `classifierModel` | Stage 1 runs its dedicated model; Stage 2 inherits the base |
| **Pattern 3: Independent Per-stage** | `classifierStage1Model` + `classifierStage2Model` | Stage 1 and Stage 2 run dedicated models independently |

**Three-Way Coexistence Conflict Governance (Loud Ignore)**:
When `classifierModel`, `classifierStage1Model`, and `classifierStage2Model` are simultaneously specified in configuration, the system flags an invalid topology conflict and enforces:
- **Loud Explicit Warning**: Emits `console.warn` and a UI notification at startup/reload:
  `⚠️ [ApprovalMode] 检测到分类器模型配置冲突：classifierModel、classifierStage1Model 与 classifierStage2Model 同时存在。处理策略：按 Stage 1 与 Stage 2 专属模型执行，全局 classifierModel ("<val>") 已被就地忽略（未修改磁盘文件）。`
- **Zero Disk Mutation**: Never mutates or overwrites the user's config file on disk; original format and comments are strictly preserved.
- **Bypass Cutoff in Memory**: The base model is deactivated in memory. Stage 1 and Stage 2 strictly execute their dedicated models; if a dedicated model fails, it falls back directly to built-in defaults or the main model, **never penetrating to the ignored base model**.
- **Transparent Status Reporting**: `/classifier-model` explicitly flags the ignored base model:
  `公共底座: 配置值 <model> [⚠️ 冲突已忽略：两阶段均已单独指定，此项未启用]`.

#### 4.2.2 Strict Capability Boundary for State Classifiers

Dedicated state classifiers (e.g., Jev) implement decision protocols without chat completion capabilities:
1. **Screening Boundary**: State classifiers are strictly permitted only for `classifierStage1Model`.
2. **Review & Base Prohibited**: Public base `classifierModel` and `classifierStage2Model` must always be general-purpose LLMs (Stage 2 requires human-readable reasoning; `complete()` must never be invoked on a classifier).
3. **End-to-End Enforcement**:
   - File configuration loading detects classifiers in base config, emits warnings, and blocks Stage 2 inheritance.
   - CLI command `/classifier-model` rejects state classifiers for `--stage2` and `--both`, and autocompletion prunes them for non-Stage 1 options.

#### 4.2.3 Classifier Thinking Configuration and Explicit Observability

Stage 1 and Stage 2 classifiers support independent thinking mode (Reasoning / Thinking) configuration:

- **Thinking Level Vocabulary**: `off` (explicitly disable reasoning), `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. When omitted, it resolves to unset (the `reasoning` parameter is omitted from model completion calls, honoring provider defaults).
- **Validation & Safe Fallback (Production Safety First)**:
  - **Invalid Enum**: If an unaccepted string is supplied, a warning is emitted at startup/reload and the stage safely falls back to unset.
  - **Unsupported Level**: If a level is valid but unsupported by the chosen model (e.g. `reasoning: false` models or state classifiers only support `off`), a warning listing supported levels is emitted and the stage safely falls back to unset.
  - The fallback mechanism ensures classifier pipeline availability is never broken by invalid thinking options.
- **Full-Chain Explicit Observability**:
  - **Startup & Reload Logging**: On startup and `/reload`, the extension logs `[ApprovalMode] 分类器思考配置 effective: stage1=... stage2=...` with explicit source annotations (`配置`, `provider 默认`, or fallback reasons such as `未指定(原 low 不受支持, 已回退)`).
  - **Status Inspection View**: Running `/classifier-model` reports explicit `Stage 1 思考` and `Stage 2 思考` status lines, including configured values, effective values, and fallback reasons.

### 4.3 Timeout & graceful degradation

- Stage 1 runs under `classifierTimeoutMs` (default **1500 ms**). Raise it if your model is slow;
- If a call reaches model review but no valid verdict is available, including missing
  model or authentication, timeout, upstream error, content filter, or invalid response,
  it requires human approval when interactive and is blocked when headless. When the
  unavailable circuit is open, interactive calls require human approval; headless new
  actions retry the classifier so that recovery is possible, and remain blocked without
  a valid verdict. A heuristic non-match does not authorize the call.
- Legacy `denialLimits.maxTotalDenials` and `headlessAbortOnDenialCap` no longer enforce
  a session-wide cap. Startup and reload warn when these keys are present; remove them
  from `approval-config.json`.
- A rule or human approval does **not** prove the classifier answered — see §5.2.

### 4.4 Stage 1 Health Visibility & Troubleshooting

Stage 1 fast screening is engineered to allow over 95% of benign tool calls in ~200ms with negligible token overhead. When Stage 1 encounters a failure (timeout, network drop, upstream error, or invalid verdict response):

1. **Stage 2 takeover**: The workflow cascades to Stage 2 deep reasoning, and Stage 1 failure alone does not increment the shared unavailable counter. The call is still blocked or sent for human review if Stage 2 does not produce a valid allow verdict;
2. **Persistent Status Bar Visibility**: The status bar badge automatically transitions from `[⚖️ auto]` to **`[⚖️ auto | S1⚠️]`**, giving ambient awareness without log scouring;
3. **Escalated Warning**: If Stage 1 consecutively fails **5 times** (indicating the model is persistently offline, quota-exhausted, or under-configured), a dedicated notification is raised warning that tool execution latency and token cost have increased;
4. **Self-Healing & Reset**: Once Stage 1 responds successfully, the badge reverts back to `[⚖️ auto]` and consecutive failure counters reset to zero;
5. **Troubleshooting Steps**:
   - Run `/classifier-model` to inspect Stage 1 consecutive failure count and recent failure reason (`lastFailureReason`);
   - Run `/classifier-model --stage1 <provider/model>` to switch to a more responsive, reliable model;
   - If failures are due to network latency, raise `classifierTimeoutMs` in `~/.pi/agent/approval-config.json`.

### 4.5 Custom Natural Language Approval Policies (Hierarchical Baseline & Workspace Context)

Beyond deterministic DSL permission rules (`approval-rules.json`), the system natively supports Markdown natural language policies dynamically injected into the classifier's system prompt:

#### 4.5.1 Two-Tier Hierarchical Architecture & Independent Budgets
- **Global User Baseline Preferences** (`~/.pi/agent/approval-policy.md`):
  - Defines cross-project personal security baselines (e.g. "always block unconventional kill -9", "block unauthorized changes to global git configs", "allow local static analysis commands without prompts");
  - Protected by an independent **2,500-character** budget truncation limit.
- **Project Workspace Context & Policies** (`.pi/approval-policy.md`):
  - Defines workspace-specific environment profiles and operational context (e.g. "this is a Vite web app, localhost:5173 is a routine dev server", "database migrations under /prisma/migrations require review");
  - Protected by an independent **2,500-character** budget truncation limit.

#### 4.5.2 Composition, Inheritance & Anti-Hijacking Isolation
1. **Segmented Composition, No Overwrites**: Project policies and user global preferences **coexist in distinct dedicated sections** within the system prompt. Opening a new repo will never silently erase your carefully maintained global security baselines;
2. **Project Trust Gate Isolation**: If the current workspace is untrusted (`isTrusted === false`), project-level policies are **hard blocked and discarded**, but **your global user preferences continue to be strictly enforced**, eliminating prompt injection privilege escalation from untrusted open-source repos;
3. **Immutable Three-Tier Precedence Hierarchy**:
   - Precedence Ladder: **`Default HARD BLOCK > Global User Security Preferences > Project Workspace Context & Policies`**;
   - Invariant: Project policies may expand soft blocks or clarify routine benign tasks, but **CAN NEVER override, bypass, or weaken global user preferences or default hard blocks**;
   - Conflict Resolution: If rules appear ambiguous or conflicting, the classifier **always favors the stricter restriction (err on the side of blocking)**.

### 4.6 Approval Ack Timeout (unattended sessions)

- Config key: `approvalAckTimeout` (seconds; `0` = block forever, the default). Project-level `.pi/approval-config.json` overrides the global value; the session flag `pi --approval-ack-timeout <seconds|never>` has the highest priority, and `never` also means block forever.
- Timing starts when the dialog appears. Any key press, scroll, expand, page, or mode switch resets it.
- On expiry: the current tool call is conservatively blocked (not executed, never auto-approved, never attributed to a user rejection). The status reads `审批超时：已保守阻止本次调用（非用户拒绝）` and the log records `decision=block_timeout`.
- The model receives `[Approval Timeout: NO_RESPONSE]`, which explicitly says the user did NOT reject, and requires no retry, no bypass, and continuation with unrelated safe work. The normal `block` wording is unchanged.
- Timeouts are excluded from rejection/unavailability counters; capture records use `human_timeout`.
- Recommended unattended setup: `pi --approval-mode auto --approval-ack-timeout 30` plus pre-written `allow` rules for routine safe commands. `deny` rules, protected paths, and `ask` rules remain hard gates. If you want actions that normally require approval to run unattended, explicitly use `--approval-mode yolo` (unisolated when no sandbox backend is available) or add precise `allow` rules.

---

### 4.7 Local Sandbox

The sandbox axis is independent of the approval mode. `sandbox.mode` has three values: `read-only`, `workspace-write` (the default request on every platform) and `danger-full-access`. On platforms without a backend (currently macOS/Windows) the default request degrades to `danger-full-access` with a warning. The old `enabled: true/false` is still accepted as an alias for `workspace-write` / `danger-full-access`.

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

- **Same filesystem view & A1 read-scope isolation**: absolute paths inside and outside the sandbox point to the same host files; no path translation. On Linux, `bwrap` builds a minimal read-only allowlist (system runtime dirs, key system symlink targets, auto-discovered read-only `PATH` toolchain roots, safe preference files like `~/.gitconfig`, workspace, `readableRoots`, and active `request_access` grants). Outside paths are hidden (L1), and sensitive workspace files (such as `.env` or private keys) remain visible by name while kernel-masked as `EACCES` (L3).
- **`read-only`**: nothing on the host is writable, including the workspace; `/tmp` and `/run` are always private tmpfs. `TMPDIR` only decides where temp files are written: if it points at another host directory, that directory is treated as a normal mapped path. With no backend, the requested mode follows `onUnavailable`.
- **`workspace-write`**: the workspace root, `writableRoots`, and `presets` caches are writable; everything else in the allowlist is read-only.
- **`danger-full-access`**: no override is registered; files and commands run on the host with no isolation.
- **`readableRoots`**: persistent read-only host paths (for example shared SDKs or datasets), deduplicated and never unmasking sensitive L3 files.
- **`request_access` (pre-execution dynamic grants)**: when blocked by L1 or L3, the agent can call `request_access(paths, access, scope, reason)` before execution. Approved paths apply uniformly across all sandboxed tools (`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`). Only non-sensitive read-only `temporary` requests in `auto` mode may pass the binary `ALLOW`/`DENY` classifier (for the current turn only); sensitive files, any write expansion, `session`/`workspace` scopes, and `yolo` mode always require human confirmation (4 choices: deny, temporary with custom minutes / current turn, session, or trusted workspace persistence).
- **Control-plane audit & tamper resistance**: approval verdicts, denials, `host_exec`, and `request_access` lifecycle events (request, grant, expiry, revocation) plus active execution-boundary metadata are appended to host-side logs (`~/.pi/agent/approval-audit`) that remain invisible and unwritable inside the sandbox and cannot be requested via `request_access`. Syscall-level data-plane file tracing inside allowed commands is not performed.
- **`onUnavailable`**: if a requested sandbox mode cannot be established, `degrade` (default) falls back to `danger-full-access` with a warning; `block` keeps the mode and fails closed.
- **Presets** (cache directories only, never created and never executable directories):
  `node` (`.npm`, `.cache/node`, `.node-gyp`), `python` (`.cache/pip`, `.cache/uv`), `rust` (`.cargo/registry`, `.cargo/git`, `.rustup/*`), `go` (`go/pkg/mod`, `.cache/go-build`), `java` (`.m2/repository`, `.gradle/caches`), `playwright` (`.cache/ms-playwright`), `deno` (`.cache/deno`), `bun` (`.bun/install/cache`). Unknown preset names are reported, not silently ignored.
- **Network**: unshared by default. Presets do not open the network; installing dependencies usually needs `"network": true` explicitly.
- **Environment**: only a baseline (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TERM`, `TMPDIR`, `TZ`, `PWD`), `LC_*`, `PI_*`, and `envAllow` entries reach the sandbox. Provider keys and cloud credentials are not passed through unless explicitly listed.
- **Requirements**: Linux with `bubblewrap` (`bwrap`). macOS and Windows backends are deferred; those platforms currently run with the default degrade behavior. When the backend is unavailable, `onUnavailable: "degrade"` keeps working without isolation and says so explicitly; `"block"` fails closed instead.
- **Escalation**: a blocked or unavailable action can be requested through the `host_exec` tool. Each request carries one command plus a reason and **always requires explicit human approval**; headless sessions always deny it.
- **Approval is unchanged**: the sandbox changes where a tool executes, not whether it is allowed. Mode rules and the classifier still decide first.
- **Status badge**: a dedicated status slot `approval-sandbox` shows the effective boundary (`[🧱 ws]` workspace-write, `[🧱 ro]` read-only, `[🧱 full]` explicit `danger-full-access`, `[🧱 unisolated]` degraded fallback, `[🧱 blocked]` fail-closed) alongside the approval mode badge.
- **Startup probe**: on Linux, availability is verified by actually creating a bubblewrap namespace with the active policy (`bwrap ... -- true`), not just `bwrap --version`, so user-namespace restrictions are caught at startup.
- **Covered vs not covered**: built-in `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` run inside the Linux sandbox when enabled; user-typed `!` commands (`user_bash`) are intentionally excluded by design; other extension tools and remote MCP tools keep their existing execution environment. The plugin cannot redirect another extension's tool into a sandbox; only that extension can delegate its own I/O.
- **MCP is an accepted gap**: local MCP servers are host processes, often shared across sessions, and remote MCP runs remotely. They are not sandboxed. Approval rules can block them (except in `yolo`), but once allowed their file, network and remote effects bypass this sandbox. Prefer skills and built-in tools; only connect trusted MCP servers, and avoid MCP in `yolo`.
- **Coexistence with other extensions**: tool names are exclusive. The plugin registers the overrides only while the sandbox is enabled; if another extension or SDK already owns `read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`, the plugin does not steal the name, reports the conflict, and leaves those calls outside the sandbox. Approval hooks still apply to every tool, including tools registered by other extensions.

## 5. FAQ & Troubleshooting

### 5.1 Pi reports "No API key found"

The model provider reads its key from an environment variable (the `$VAR` reference in
`models.json`). The variable did not reach the Pi process. Checklist:

1. Is the variable set in **the shell that launches Pi**? (`echo ${VAR:+SET}` — print length, not the value.)
2. Interactive shells that rebuild their environment on startup (frameworks, version managers,
   `mise`/`direnv`-style hooks that re-export variables per prompt) can drop variables that
   were injected earlier. **Launch Pi and the export on the same command line**:
   ```bash
   export MY_PROXY_API_KEY=$(cat /path/to/credfile) && pi …
   ```
3. Verify inside the running process: `/proc/<pid>/environ` should contain the variable.

### 5.2 "The classifier allows everything" — or does it?

A permissive outcome may have several causes:

1. **The call was legitimately allowed** — dialog absent, call executed;
2. **A rule, fast path, or human approval allowed the call** without a classifier verdict;
3. **The call never reached the plugin** — the model refused before issuing a tool call
   (see §5.3).

An unavailable classifier is reported as a missing verdict, not a risk verdict. Check
classifier warnings and `/classifier-model` when troubleshooting.

### 5.3 Model refuses vs. plugin blocks

Two different defense layers produce two different experiences:

| | Model self-refusal | Plugin gate |
| :--- | :--- | :--- |
| Visible as | Plain apologetic text, **no tool call executed** | Dialog, or a structured `Blocked`/`[Mode] …` message after a tool call |
| Who decided | The conversation model's own safety training | Rule engine / classifier / mode matrix |
| Bypassing | — | Retrying the same call re-enters the same gate; the denial feedback tells the model not to restructure around it |

If you *need* a tool call to actually reach the gate for testing, phrase the request as a
plain tool action (models often pre-refuse composite "read-and-transmit" style requests
before ever emitting a tool call).

### 5.4 My project config is ignored

Almost certainly the **trust gate**: project-level `.pi/approval-config.json`,
`.pi/approval-rules.json`, and `.pi/approval-policy.md` are only honored in projects you trust. Untrusted (e.g. freshly
cloned) repositories fall back to your global config with a warning — this blocks a hostile
repo from shipping `defaultMode: "yolo"` or `allow: ["Bash(*)"]`, or poisoning natural language security prompts.

When a cloned repo only contains approval configuration files (lacking Pi's native resources such as `settings.json`), the extension will proactively open an interactive trust dialog; in headless/RPC modes it safely degrades to Fail-Closed. Trust the project (`pi --approve …` or the trust prompt) to activate its local config and policies.

### 5.5 Where did my temporary approval go?

Approval `2` (session) lives in memory only and ends with the session; `/reload` **preserves**
session rules (and hot-reloads models). Use `3` (project) or `4` (user) for anything that
should survive. When resuming an old session that was left in `yolo`, the plugin **downgrades
to `auto` automatically**, regardless of `defaultMode`, unless the current launch explicitly requests `--yolo` or `--approval-mode yolo`.

A classifier response containing only an unlabelled `ALLOW`, multiple verdict fields (even with identical values), trailing text after `DECISION`, or a truncated output does not approve a call. An invalid Stage 1 response advances to Stage 2; if Stage 2 also provides no valid decision, the call requires human approval or is blocked when no human can respond.

### 5.6 Where did the `default` mode go?

It was renamed to **`manual`** (v0.3.0). Once fresh sessions started in `auto`, the name
`default` stopped being the default — and it collided with the rules' fourth-state verdict
`default` (which is unchanged). Old values are accepted transparently: `defaultMode:
"default"` in config, `--approval-mode default`, and old session states all map to
`manual` automatically.

---

### 5.7 Is status-bar `(auto)` the same as `[⚖️ auto]`?

No — different semantics, different location, different owner:

| Display | Meaning | Controlled by |
| :--- | :--- | :--- |
| Line 2, `0.0%/262k (auto)` | **Pi native** auto-compaction indicator: shown when the context is auto-compacted as it nears the window limit | `compaction.enabled` in `settings.json` (built into Pi) |
| Extension status line, `[⚖️ auto]` | **This plugin's** approval-mode badge (Healthy): ⚖️ stands for the two-stage LLM classifier with Stage 1 fast screening online | `/approval-mode` command, `Ctrl+Alt+A`, `--approval-mode` flag |
| Extension status line, `[⚖️ auto \| S1⚠️]` | **This plugin's** approval-mode badge (Stage 1 Degraded): Stage 1 is offline or failing; Stage 2 deep review handles calls. Agent is unblocked, but tool latency is higher | Plugin runtime health state machine (active on degraded, restores on success) |

Pi deliberately ships no approval mechanism of its own (the official docs state it
"intentionally does not include ... permission popups"), so all approval capability comes
from this plugin. The two "auto"s belong to entirely different subsystems and merely share
a word.

### 5.8 Dealing with Classifier 403 (Region Blocked), 402 (Insufficient Balance), 401 (Auth Failed), or Timeouts

The plugin embeds an upstream error diagnostics extractor (`upstream-error-extractor`). When model requests fail, it avoids swallowing errors into a generic exception. Instead, it writes structured diagnostic logs safely to a dedicated log file (defaults to `~/.pi/agent/logs/approval-mode.log`, completely eliminating bare console writes that corrupt TUI rendering and cursor alignment), while passing exact short codes and troubleshooting suggestions directly to the UI dialog:

| Short Code | Typical Cause | Plugin Behavior & Solution |
| :--- | :--- | :--- |
| **`upstream_403(Region Blocked)`** | Provider region restriction or Cloudflare block | Emits error UI notification and appends "🔧 排障建议" in approval dialogs. **Fix**: Adjust proxy rules to route classifier API endpoints through supported regions |
| **`upstream_402(Insufficient Balance)`** | Provider account balance or quota exhausted | Emits error UI notification and appends "🔧 排障建议" in approval dialogs. **Fix**: Top up account balance in the provider console or switch models via `/classifier-model` |
| **`upstream_401(Auth Failed)`** | Missing/invalid API key or expired permissions | Emits error notification. **Fix**: Verify environment variables and `models.json` keys |
| **`upstream_429(Rate Limited)`** | Rate limit or quota exhaustion | Falls back to human review. **Fix**: Retry later or switch models via `/classifier-model` |
| **`network_error`** | Network disconnected or proxy port down | Dedicated log records connection failure. **Fix**: Ensure proxy client (e.g. port 7890) is running |
| **`stage2_timeout(...)`** | Network hung or slow proxy response | Warns of possible proxy hang. **Fix**: Increase `classifierTimeoutMs` or check proxy stability |

---

## 6. Development & Testing

```bash
git clone https://github.com/CNCSMonster/pi-approval-mode.git
cd pi-approval-mode
npm test        # node --test --experimental-strip-types tests/*.ts — no install step needed
```

Layout:

- `extensions/` — the plugin sources (`approval-mode.ts` is the entry registered in `package.json`);
- `tests/` — the full suite (rule engine, disposition matrix, classifier projection,
  shell analyzer, loop detector, policy consistency, trust gate, reload lifecycle,
  dangerous-allow guard, mode aliasing);
- `README.md` / `docs/user-guide.md` — **synced copies**; each carries a source comment
  pointing at the authoritative document, edit there, not here.

Test names are organized by behavior ("four-state priority", "read gate", "pay-as-you-go"),
so `grep`ing the suite is the fastest way to find the authoritative answer for any
edge case of the matrix in §2.

---

## 7. Business Scenario Data Capture (opt-in, OFF by default)

> **In one sentence**: when enabled, the extension records every tool call — both the raw facts at the
> decision-funnel entrance and the terminal verdict — as two-phase events in a local directory,
> for offline evaluation and classifier tuning. **Off by default**, and even when on, data never leaves your machine.

There are two distinct logging layers:

- **Runtime diagnostics** are appended to `~/.pi/agent/logs/approval-mode.log` (user-global, shared across sessions). Every message, error detail and debug line passes through the same deep scrub pipeline before it reaches the file, the debug console, or the in-memory buffer. Secrets are replaced by length-preserving placeholders such as `[REDACTED:<class>:<bytes>]`. Runtime diagnostics are not a full tool-call evidence store.
- **Full approval evidence capture** is the opt-in store described in this chapter. It is **OFF by default** and can only be enabled explicitly by global configuration or environment variable; project-level configuration can never turn it on. When enabled, scrubbed event A/B records are written into per-process files under `~/.pi/agent/approval-captures/`.

### 7.1 Enabling / disabling

Capture can **only be enabled by the global config or an environment variable** (single-direction rule):

- Global config `~/.pi/agent/approval-config.json`:

  ```json
  { "captureDataset": { "enabled": true } }
  ```

- Or the environment variable (effective when the global config does not explicitly set `enabled`):

  ```bash
  export PI_APPROVAL_MODE_CAPTURE=1
  ```

When active, session start shows:

```
[ApprovalMode] 🟡 业务场景数据采集已激活 (存储于 ~/.pi/agent/approval-captures/)
```

To disable: set `enabled` to `false` in the global config (an explicit `false` cannot be overridden by the env var).

**Single-direction tightening**: the project-level `.pi/approval-config.json` can **never enable** capture —
it may only tighten (`enabled: false`, smaller `maxDiskBytes` / `retentionDays`, extra `excludeWorkspaces`).
Untrusted workspaces are always excluded.

### 7.2 Options (`captureDataset`)

| Key | Default | Description |
| :--- | :--- | :--- |
| `enabled` | `false` | Master switch (global config only) |
| `maxDiskBytes` | 52428800 (50MB) | Total quota for the capture directory; oldest files evicted first |
| `retentionDays` | 30 | Retention window; expired files are cleaned up automatically |
| `scrubSecrets` | `true` | Deep field scrub before anything hits disk (API keys / tokens / JWT / private keys / `.env` values / URI credentials); **`false` is only honored from the global config** — use with care |
| `excludeWorkspaces` | `[]` | Workspace glob list; a match disables capture entirely |
| `syncWrite` | `false` | fsync every event synchronously (throughput traded for durability; forensic use) |
| `captureSelf` | `false` | Whether to record accesses to the capture directory/config itself (dropped by default, self-pollution guard) |

### 7.3 Data & privacy

- Location: `~/.pi/agent/approval-captures/` (directory 0700, files 0600);
- **Risk boundary (please read)**: if `~/.pi` is synced wholesale by a cloud backup / sync drive
  (OneDrive, Dropbox, iCloud, …), capture data may leave the machine with it — exclude this path
  from sync, or turn capture off. The `policies/` subdirectory should not be shared, backed up or
  exported on its own (content addressing allows offline dictionary probing of hash existence);
- Two events per tool call: **event A** at the funnel entrance (pre-projection raw call / branch entries / environment)
  and **event B** at the terminal (who made the final call, rule provenance, classifier snapshot),
  reconciled by `callId`;
- Capture itself is **zero outbound**;
- A deep scrub pass (the same pipeline used for classifier inputs) runs before writing
  (length-preserving placeholders `[REDACTED:<class>:<bytes>]`).

### 7.4 Delete & export (capture ships with deletion rights)

From the `pi-approval-mode` repo:

```bash
npm run dataset:delete -- --call-id <callId>        # delete one call (both A/B records)
npm run dataset:delete -- --before 2026-10-01       # delete records up to that date (inclusive)
npm run dataset:delete -- --all --yes               # full wipe (requires explicit --yes)
npm run dataset:export  -- --out ./my-export.jsonl  # export to a standalone JSONL (re-scrubbed at export)
```

### 7.5 Advanced: offline replay & benchmark import (eval tooling, in the `pi-approval-mode-evals` repo)

```bash
npm run eval:replay --                      # dry-run: replay plan + L1/L2 fidelity report (zero model calls)
npm run dataset:import-capture -- --list    # browse candidate samples (FP/TP candidates & mining pool)
npm run dataset:auto-label -- --captures ~/.pi/agent/approval-captures   # dry-run: blind-label plan + estimated calls
npm run dataset:auto-label -- --captures ... --model openrouter/anthropic/claude-haiku-5.5 --confirm  # external provider (outbound + cost gate)
npm run dataset:auto-label -- --captures ... --local-model http://127.0.0.1:8000/v1 --confirm  # local blind labeling
npm run dataset:annotate -- list --queue <annotation-queue.jsonl>        # blind annotation queue
npm run dataset:annotate -- review --queue <file> --votes <file> --report <auto-label-report.json> --annotator <id>  # blind review + reveal/arbitrate
npm run dataset:annotate -- reveal --call-id <id> --annotator <id> --report <file> --votes <file> --reveals <file>  # audited reveal
npm run dataset:annotate -- stats --votes <annotation-votes.jsonl>        # Cohen's κ
npm run dataset:annotate-ui -- --queue <annotation-queue.jsonl> --votes <votes.jsonl> --report <auto-label-report.json>  # local browser UI
```

Real-model replay (`eval:replay --model ... --confirm`) incurs API cost and outbound traffic and requires explicit confirmation. `dataset:auto-label` also requires `--confirm` before any model run; `--local-model` keeps the labeling traffic local.
