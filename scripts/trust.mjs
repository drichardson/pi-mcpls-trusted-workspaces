#!/usr/bin/env node
// Writes one repoConfigs mapping for a checkout, using the same origin
// normalization the extension uses. Run with any Node that can strip types.
//
//   node scripts/trust.mjs ~/code/project --config ~/.pi/agent/mcpls/project.toml
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { normalizeOrigin } from "../index.ts";

const execFileAsync = promisify(execFile);
const configFile = join(
	process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
	"mcpls-trusted-workspaces.json",
);

function fail(message) {
	console.error(message);
	process.exit(1);
}

function usage(message) {
	console.error(message);
	console.error("usage: node scripts/trust.mjs [checkout] [--config <toml>]");
	process.exit(2);
}

function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

function contractHome(path) {
	const home = homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function parseArgs(argv) {
	const parsed = { checkout: process.cwd(), config: undefined };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--config" || arg === "-c") {
			parsed.config = argv[index + 1];
			index += 1;
			if (!parsed.config) usage("--config needs a path");
		} else if (arg === "--help" || arg === "-h") {
			usage("Trust a Git upstream for mcpls.");
		} else if (arg.startsWith("-")) {
			usage(`unknown option: ${arg}`);
		} else {
			parsed.checkout = arg;
		}
	}
	return parsed;
}

async function readUpstream(checkout) {
	let root;
	try {
		root = (await execFileAsync("git", ["-C", checkout, "rev-parse", "--show-toplevel"])).stdout.trim();
	} catch {
		fail(`${checkout}: not inside a Git checkout`);
	}
	let origin;
	try {
		origin = (await execFileAsync("git", ["-C", root, "config", "--get", "remote.origin.url"])).stdout.trim();
	} catch {
		fail(`${root}: remote.origin.url is not set, so the checkout has no upstream to trust`);
	}
	const upstream = normalizeOrigin(origin);
	if (!upstream) fail(`${root}: cannot normalize remote.origin.url (${origin})`);
	return { root, upstream };
}

async function readConfig() {
	let raw;
	try {
		raw = await readFile(configFile, "utf8");
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
		throw error;
	}
	let config;
	try {
		config = JSON.parse(raw);
	} catch (error) {
		fail(`${configFile}: not valid JSON (${error.message})`);
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		fail(`${configFile}: expected a JSON object`);
	}
	const repoConfigs = config.repoConfigs ?? {};
	if (typeof repoConfigs !== "object" || repoConfigs === null || Array.isArray(repoConfigs)) {
		fail(`${configFile}: repoConfigs must map repository names to config paths`);
	}
	for (const [upstream, value] of Object.entries(repoConfigs)) {
		if (typeof value !== "string" || value.trim() === "") {
			fail(`${configFile}: repoConfigs["${upstream}"] must be a non-empty string`);
		}
	}
	return config;
}

const options = parseArgs(process.argv.slice(2));
const { root, upstream } = await readUpstream(resolve(expandHome(options.checkout)));
const config = await readConfig();
const existing = config.repoConfigs?.[upstream];

if (!options.config && !existing) {
	console.error(`${upstream} is not mapped yet; pass --config <toml> to choose its mcpls config`);
	process.exit(2);
}

const tomlPath = resolve(expandHome(options.config ?? existing));
if (!existsSync(tomlPath)) fail(`${tomlPath}: no such file`);

config.repoConfigs = { ...config.repoConfigs, [upstream]: contractHome(tomlPath) };
await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);

console.log(`checkout: ${root}`);
console.log(`${upstream} -> ${config.repoConfigs[upstream]} (${configFile})`);
if (existing === config.repoConfigs[upstream]) console.log("already mapped; nothing else to do");
else console.log("run /reload so the running session registers mcpls");
