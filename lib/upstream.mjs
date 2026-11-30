import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** @param {string} path */
export function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

/** @param {string} path */
export function contractHome(path) {
	const home = homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** @param {Record<string, string | undefined>} [env] */
export function configPath(env = process.env) {
	return join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "mcpls-trusted-workspaces.json");
}

/**
 * Reduce a Git remote URL to `host/path` without a trailing `.git`.
 * SCP-style URLs are not standard URLs, so they are matched by hand.
 * @param {string} origin
 * @returns {string | null}
 */
export function normalizeOrigin(origin) {
	const value = origin.trim();
	let host;
	let repoPath;
	let url = null;
	try {
		url = new URL(value);
	} catch {
		// SCP-style Git URLs are not valid standard URLs.
	}
	if (url) {
		if (!url.hostname) return null;
		host = url.hostname;
		repoPath = url.pathname;
	} else {
		const match = value.match(/^[^@/]+@([^:/]+):(.+)$/);
		if (!match) return null;
		host = match[1];
		repoPath = match[2];
	}
	repoPath = repoPath.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
	return repoPath ? `${host.toLowerCase()}/${repoPath}` : null;
}

/** @param {string} cwd */
export async function findGitRoot(cwd) {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
			timeout: 5_000,
		});
		return stdout.trim();
	} catch {
		return null;
	}
}

/** @param {string} cwd */
export async function findUpstream(cwd) {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, "config", "--get", "remote.origin.url"], {
			timeout: 5_000,
		});
		return normalizeOrigin(stdout);
	} catch {
		return null;
	}
}
