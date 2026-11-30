#!/usr/bin/env node
// Drives mcpls over stdio for one file. mcpls has no command that answers
// "what would the tools say", so this performs the MCP handshake, waits out
// language-server initialization, and prints the diagnostics plus any route
// that no server can answer.
//
//   node scripts/smoke.mjs path/to/file.py --config ~/.pi/agent/mcpls/project.toml
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const INITIALIZING = -32051;
const RETRY_DELAY_MS = 2_000;

function usage(message) {
	console.error(message);
	console.error("usage: node scripts/smoke.mjs <file> [--config <toml>] [--timeout <seconds>]");
	process.exit(3);
}

function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

function parseArgs(argv) {
	const parsed = { file: undefined, config: undefined, timeout: 180 };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--config" || arg === "-c") {
			parsed.config = argv[index + 1];
			index += 1;
			if (!parsed.config) usage("--config needs a path");
		} else if (arg === "--timeout") {
			parsed.timeout = Number(argv[index + 1]);
			index += 1;
			if (!Number.isFinite(parsed.timeout) || parsed.timeout <= 0) usage("--timeout needs seconds");
		} else if (arg === "--help" || arg === "-h") {
			usage("Ask mcpls for diagnostics and route coverage.");
		} else if (arg.startsWith("-")) {
			usage(`unknown option: ${arg}`);
		} else {
			parsed.file = arg;
		}
	}
	if (!parsed.file) usage("a file to inspect is required");
	return parsed;
}

async function findWorkspaceRoot(file) {
	try {
		const { stdout } = await promisify(execFile)("git", ["-C", dirname(file), "rev-parse", "--show-toplevel"]);
		return stdout.trim();
	} catch {
		return dirname(file);
	}
}

function unwrap(result) {
	if (result && typeof result === "object" && result.structuredContent) return result.structuredContent;
	const text = result?.content?.find?.((entry) => entry.type === "text")?.text;
	if (typeof text !== "string") return result;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function queryConfig(parsed) {
	const candidate = parsed.config ?? process.env.MCPLS_CONFIG;
	if (!candidate) usage("pass --config <toml> or set MCPLS_CONFIG");
	const path = resolve(expandHome(candidate));
	if (!existsSync(path)) usage(`${path}: no such file`);
	return path;
}

const options = parseArgs(process.argv.slice(2));
const file = resolve(expandHome(options.file));
if (!existsSync(file)) usage(`${file}: no such file`);
const config = queryConfig(options);
const root = await findWorkspaceRoot(file);

const child = spawn(
	"mcpls",
	["--config", config, "--workspace-trust", "trusted", "--log-level", "warn"],
	{ cwd: root, stdio: ["pipe", "pipe", "pipe"] },
);

const pending = new Map();
let nextId = 1;
let ready = false;
const finished = new Promise((resolveDone) => {
	const settle = (code, message) => {
		if (message) (code === 0 ? console.log : console.error)(message);
		child.stdin.end();
		setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
		resolveDone(code);
	};

	const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
	const request = (method, params) =>
		new Promise((resolveRequest, rejectRequest) => {
			const id = nextId++;
			pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
			send({ jsonrpc: "2.0", id, method, params });
		});

	createInterface({ input: child.stdout }).on("line", (line) => {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		const entry = pending.get(message.id);
		if (!entry) return;
		pending.delete(message.id);
		if (message.error) entry.reject(message.error);
		else entry.resolve(message.result);
	});

	child.on("error", (error) => settle(3, `mcpls: ${error.message}`));
	child.stderr.on("data", (chunk) => {
		if (ready) process.stderr.write(chunk);
	});

	child.on("close", (code) => {
		if (!ready) settle(3, `mcpls exited before answering (code ${code})`);
	});

	const callTool = async (name, args) => {
		const deadline = Date.now() + options.timeout * 1_000;
		for (;;) {
			try {
				return unwrap(await request("tools/call", { name, arguments: args }));
			} catch (error) {
				const retryable = error?.code === INITIALIZING;
				if (!retryable) throw error;
				if (Date.now() > deadline) throw new Error(`tools/call ${name}: still initializing after ${options.timeout}s`);
				console.error(`… ${name}: ${String(error.message).split(";")[0]}`);
				await new Promise((sleep) => setTimeout(sleep, RETRY_DELAY_MS));
			}
		}
	};

	(async () => {
		try {
			await request("initialize", {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "pi-mcpls-smoke", version: "0" },
			});
			send({ jsonrpc: "2.0", method: "notifications/initialized" });
			ready = true;

			// Ask for diagnostics first: it waits out server initialization, which
			// get_tool_support would otherwise report as every route "initializing".
			const diagnostics = await callTool("get_diagnostics", { file_path: file });
			const support = await callTool("get_tool_support", {});

			const unroutable = (support.tools ?? []).flatMap((tool) =>
				(tool.routes ?? [])
					.filter((route) => route.status && route.status !== "ok")
					.map((route) => `${tool.name}: ${route.status}${route.server ? ` (${route.server})` : ""}`),
			);

			console.log(JSON.stringify({ file, workspace: root, config, diagnostics }, null, 2));
			if (unroutable.length > 0) {
				console.log("\nroutes without a capable server:");
				for (const line of unroutable) console.log(`  ${line}`);
			}
			if (diagnostics.availability !== "published") {
				console.log(`\navailability is ${diagnostics.availability}: an empty list is not a clean file`);
			}
			settle(0);
		} catch (error) {
			settle(1, `smoke test failed: ${error?.message ?? error}`);
		}
	})();
});

process.exitCode = await finished;
