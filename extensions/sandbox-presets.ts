/**
 * sandbox-presets.ts
 *
 * 常用工具链的**缓存目录预设**与沙箱环境变量白名单。
 *
 * 设计边界：
 * - 预设只追加可写目录，不创建目录、不改变网络、不授予读权限。
 * - 只覆盖包管理器/构建缓存，不覆盖 `~/.cargo/bin` 这类可执行文件目录，避免把持久化
 *   可执行文件写进沙箱可写范围。
 * - 环境变量默认白名单透传；密钥类变量（`*_API_KEY`、`*_TOKEN`、`AWS_*` 等）不自动透传，
 *   需要用户显式写进 `envAllow`。
 */

import { join } from "node:path";

export interface SandboxPreset {
	id: string;
	label: string;
	description: string;
	/** 相对用户主目录的缓存目录；`~` 由调用方替换。 */
	writableRoots: string[];
	/** 首次安装依赖通常需要出网；仅用于提示，不自动开启网络。 */
	requiresNetwork?: boolean;
}

export const SANDBOX_PRESETS: Record<string, SandboxPreset> = {
	node: {
		id: "node",
		label: "Node.js / npm",
		description: "npm 缓存、node-gyp 与 node 编译缓存",
		writableRoots: [".npm", ".cache/node", ".node-gyp"],
		requiresNetwork: true,
	},
	python: {
		id: "python",
		label: "Python / pip / uv",
		description: "pip 与 uv 下载/构建缓存",
		writableRoots: [".cache/pip", ".cache/uv"],
		requiresNetwork: true,
	},
	rust: {
		id: "rust",
		label: "Rust / Cargo",
		description: "Cargo registry/git 缓存与 rustup 工具链目录",
		writableRoots: [".cargo/registry", ".cargo/git", ".rustup/toolchains", ".rustup/downloads", ".rustup/tmp"],
		requiresNetwork: true,
	},
	go: {
		id: "go",
		label: "Go modules",
		description: "Go module 缓存与 build cache",
		writableRoots: ["go/pkg/mod", ".cache/go-build"],
		requiresNetwork: true,
	},
	java: {
		id: "java",
		label: "Java / Maven / Gradle",
		description: "Maven 本地仓库与 Gradle 缓存",
		writableRoots: [".m2/repository", ".gradle/caches"],
		requiresNetwork: true,
	},
	playwright: {
		id: "playwright",
		label: "Playwright browsers",
		description: "Playwright 浏览器二进制缓存",
		writableRoots: [".cache/ms-playwright"],
		requiresNetwork: true,
	},
	deno: {
		id: "deno",
		label: "Deno",
		description: "Deno 模块缓存",
		writableRoots: [".cache/deno"],
		requiresNetwork: true,
	},
	bun: {
		id: "bun",
		label: "Bun",
		description: "Bun 安装缓存",
		writableRoots: [".bun/install/cache"],
		requiresNetwork: true,
	},
};

export function presetIds(): string[] {
	return Object.keys(SANDBOX_PRESETS).sort();
}

export interface PresetExpansion {
	roots: string[];
	unknown: string[];
	networkHints: string[];
}

/** 把预设 id 展开为绝对可写目录；未知 id 单独返回，不静默忽略。 */
export function expandPresetRoots(ids: unknown, home: string, network: boolean): PresetExpansion {
	const roots: string[] = [];
	const unknown: string[] = [];
	const networkHints: string[] = [];
	if (!Array.isArray(ids)) return { roots, unknown, networkHints };
	for (const raw of ids) {
		if (typeof raw !== "string" || raw.length === 0) {
			unknown.push(String(raw));
			continue;
		}
		const preset = SANDBOX_PRESETS[raw];
		if (!preset) {
			unknown.push(raw);
			continue;
		}
		for (const rel of preset.writableRoots) roots.push(join(home, rel));
		if (preset.requiresNetwork && !network) networkHints.push(preset.id);
	}
	return { roots: [...new Set(roots)], unknown, networkHints: [...new Set(networkHints)] };
}

/** 始终透传的基础变量：终端与工具链运行所必需。 */
export const BASE_SANDBOX_ENV = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"TERM",
	"TMPDIR",
	"TZ",
	"PWD",
] as const;

/** 名称命中规则：精确名，或以 `*` 结尾的前缀通配（如 `MY_*`）。 */
export function matchesEnvName(name: string, allow: readonly string[]): boolean {
	for (const rule of allow) {
		if (!rule) continue;
		if (rule.endsWith("*")) {
			if (name.startsWith(rule.slice(0, -1))) return true;
			continue;
		}
		if (name === rule) return true;
	}
	return false;
}

/**
 * 过滤沙箱环境变量：基础变量、`LC_*`、`PI_*` 恒定保留，其余按白名单。
 * 未列入白名单的变量（含各类密钥）不会进入沙箱进程。
 */
export function filterSandboxEnv(
	source: NodeJS.ProcessEnv,
	allow: readonly string[] = [],
): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) {
		if (typeof value !== "string") continue;
		const keep =
			(BASE_SANDBOX_ENV as readonly string[]).includes(name) ||
			name.startsWith("LC_") ||
			name.startsWith("PI_") ||
			matchesEnvName(name, allow);
		if (keep) result[name] = value;
	}
	return result;
}
