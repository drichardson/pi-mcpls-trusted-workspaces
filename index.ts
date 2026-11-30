import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { configPath, expandHome, findGitRoot, findUpstream } from "./lib/upstream.mjs";

const execFileAsync = promisify(execFile);
const serverName = "mcpls";

// Optional config: ~/.pi/agent/mcpls-trusted-workspaces.json
// { "repoConfigs": { "github.com/org/repo": "/path/to/mcpls.toml" } }
// An upstream mapping is also its trust decision. Without one, mcpls is not registered.

type ExtensionConfig = {
	repoConfigs: Record<string, string>;
};

/** Bad user input: reported as a warning, never allowed to half-apply. */
class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

async function loadConfig(): Promise<ExtensionConfig> {
	const path = configPath(getAgentDir());
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return { repoConfigs: {} };
		}
		throw new ConfigError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}

	let config: unknown;
	try {
		config = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ConfigError(`${path}: not valid JSON (${reason})`);
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new ConfigError(`${path}: expected a JSON object`);
	}

	const repoConfigs = (config as { repoConfigs?: unknown }).repoConfigs ?? {};
	if (
		typeof repoConfigs !== "object" ||
		repoConfigs === null ||
		Array.isArray(repoConfigs) ||
		Object.entries(repoConfigs).some(
			([repo, configFile]) =>
				repo.trim() === "" || typeof configFile !== "string" || configFile.trim() === "",
		)
	) {
		throw new ConfigError(`${path}: repoConfigs must map repository names to non-empty config paths`);
	}
	for (const [upstream, configFile] of Object.entries(repoConfigs as Record<string, string>)) {
		if (!isAbsolute(expandHome(configFile))) {
			throw new ConfigError(
				`${path}: repoConfigs["${upstream}"] must be an absolute path, not "${configFile}"`,
			);
		}
	}
	return { repoConfigs: repoConfigs as Record<string, string> };
}

export default function (pi: ExtensionAPI) {
	let registered = false;

	pi.on("session_start", async (_event, ctx) => {
		let settings: ExtensionConfig;
		try {
			settings = await loadConfig();
		} catch (error) {
			if (!(error instanceof ConfigError)) throw error;
			ctx.ui.notify(
				`pi-mcpls-trusted-workspaces: ${error.message}\nFix that entry, then run /reload.`,
				"warning",
			);
			return;
		}
		const gitRoot = await findGitRoot(ctx.cwd);
		const checkout = gitRoot ? await realpath(gitRoot) : null;
		const upstream = checkout ? await findUpstream(checkout) : null;
		const repoConfig = upstream ? settings.repoConfigs[upstream] : undefined;
		if (!checkout || !repoConfig) {
			ctx.ui.notify(
				"this directory or its upstream is not trusted, so mcpls LSP is off.\nRun /skill:mcpls-config to set it up, then /reload.",
				"warning",
			);
			return;
		}

		const config = resolve(expandHome(repoConfig));
		if (!existsSync(config)) {
			ctx.ui.notify(
				`pi-mcpls-trusted-workspaces: the mapped config file does not exist: ${config}\nFix the repoConfigs entry in mcpls-trusted-workspaces.json, then run /reload.`,
				"warning",
			);
			return;
		}

		try {
			await execFileAsync("mcpls", ["--version"], { timeout: 5_000 });
		} catch {
			ctx.ui.notify(
				"pi-mcpls-trusted-workspaces: mcpls is unavailable, so LSP tools are off for this trusted checkout.\nInstall it from https://github.com/bug-ops/mcpls and ensure it is on Pi's PATH, then run /reload (restart pi if you changed PATH).",
				"warning",
			);
			return;
		}

		pi.registerMcpServer(serverName, {
			command: "mcpls",
			args: ["--config", config, "--workspace-trust", "trusted"],
			cwd: checkout,
			exposure: "direct",
			description: "On-demand LSP for this explicitly trusted checkout",
			timeout: 120,
		});
		registered = true;
	});

	pi.on("session_shutdown", async () => {
		if (!registered) return;
		pi.unregisterMcpServer(serverName);
		registered = false;
	});
}
