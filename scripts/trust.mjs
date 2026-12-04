#!/usr/bin/env node
// Writes one repoConfigs mapping for a checkout, using the same origin
// normalization the extension uses. Run with any Node that can strip types.
//
//   node scripts/trust.mjs ~/code/project --config ~/.pi/agent/mcpls/project.toml
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { configPath, contractHome, expandHome, findGitRoot, findUpstream } from "../lib/upstream.mjs";

const configFile = configPath();

function fail(message) {
	console.error(message);
	process.exit(1);
}

const SYNTAX = "usage: pi-mcpls-trust [checkout] [--config <toml>] (or: node scripts/trust.mjs ...)";

function help() {
	console.log("Write a repoConfigs entry for a checkout's Git upstream.");
	console.log(SYNTAX);
	process.exit(0);
}

function usage(message) {
	console.error(message);
	console.error(SYNTAX);
	process.exit(2);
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
			help();
		} else if (arg.startsWith("-")) {
			usage(`unknown option: ${arg}`);
		} else {
			parsed.checkout = arg;
		}
	}
	return parsed;
}

async function readUpstream(checkout) {
	const root = await findGitRoot(checkout);
	if (!root) fail(`${checkout}: not inside a Git checkout`);
	const upstream = await findUpstream(root);
	if (!upstream) fail(`${root}: remote.origin.url is not set or cannot be normalized`);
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
await mkdir(dirname(configFile), { recursive: true });
await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);

console.log(`checkout: ${root}`);
console.log(`${upstream} -> ${config.repoConfigs[upstream]} (${configFile})`);
if (existing === config.repoConfigs[upstream]) console.log("already mapped; nothing else to do");
else console.log("run /reload so the running session registers mcpls");
