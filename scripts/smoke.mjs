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

const SYNTAX = "usage: node scripts/smoke.mjs <file> [--config <toml>] [--timeout <seconds>]";

function help() {
	console.log("Ask mcpls what it would answer for one file, and which server owns each route.");
	console.log(SYNTAX);
	console.log("exit: 0 answered, 1 tool error, 2 timed out or never ready, 3 usage or spawn failure");
	process.exit(0);
}

function usage(message) {
	console.error(message);
	console.error(SYNTAX);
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
			help();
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
let settled = false;
const finished = new Promise((resolveDone) => {
	const settle = (code, message) => {
		if (settled) return;
		settled = true;
		if (message) (code === 0 ? console.log : console.error)(message);
		child.stdin?.end();
		// Close our ends so nothing keeps the loop alive when the server ignores
		// the stdin close, then kill it. Grandchildren die with the parent's pipes.
		const force = setTimeout(() => {
			lines.close();
			child.stdout.destroy();
			child.stderr.destroy();
			child.unref();
			child.kill("SIGKILL");
		}, 1_000);
		force.unref();
		resolveDone(code);
	};

	const send = (message) => child.stdin?.write(`${JSON.stringify(message)}\n`);
	const request = (method, params) =>
		new Promise((resolveRequest, rejectRequest) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				pending.delete(id);
				settle(2, `no response to ${method} within ${options.timeout}s`);
				rejectRequest(new Error(`${method}: no response within ${options.timeout}s`));
			}, options.timeout * 1_000);
			pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolveRequest(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					rejectRequest(error);
				},
			});
			send({ jsonrpc: "2.0", id, method, params });
		});

	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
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
	// mcpls logs why a server failed to start; pass it through rather than
	// reducing a broken TOML to an exit code.
	child.stderr.on("data", (chunk) => process.stderr.write(chunk));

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
