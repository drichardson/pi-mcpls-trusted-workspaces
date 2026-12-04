import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerTrustedMcpls from "../index.ts";
import { configPath, contractHome, defaultAgentDir, expandHome, normalizeOrigin } from "../lib/upstream.mjs";

const execFileAsync = promisify(execFile);
const configEnv = "PI_CODING_AGENT_DIR";
const testUpstream = "example.com/org/repo";
const testOrigin = "git@example.com:org/repo.git";
const untrustedWarning = {
	message:
		"this directory or its upstream is not trusted, so mcpls LSP is off.\nRun /skill:mcpls-config to set it up, then /reload.",
	level: "warning",
};

type Handler = (event: unknown, context: unknown) => Promise<void>;
type Registration = {
	name: string;
	config: {
		command: string;
		args: string[];
		cwd: string;
	};
};

function fakePi() {
	const handlers = new Map<string, Handler>();
	const registrations: Registration[] = [];
	const unregistrations: string[] = [];
	const notifications: { message: string; level: string }[] = [];
	const statuses: { key: string; text?: string }[] = [];
	const ui = {
		notify(message: string, level: string) {
			notifications.push({ message, level });
		},
		setStatus(key: string, text?: string) {
			statuses.push({ key, text });
		},
	};
	const api = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerMcpServer(name: string, config: Registration["config"]) {
			registrations.push({ name, config });
		},
		unregisterMcpServer(name: string) {
			unregistrations.push(name);
		},
	};

	return {
		registrations,
		unregistrations,
		notifications,
		statuses,
		api: api as unknown as ExtensionAPI,
		async start(cwd: string) {
			const handler = handlers.get("session_start");
			assert.ok(handler);
			await handler({ reason: "startup" }, { cwd, ui });
		},
		async shutdown() {
			const handler = handlers.get("session_shutdown");
			assert.ok(handler);
			await handler({ reason: "quit" }, { ui });
		},
	};
}

async function tempDir(t: TestContext): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "mcpls-extension-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

async function pointConfigAt(t: TestContext, directory: string): Promise<void> {
	const previous = process.env[configEnv];
	process.env[configEnv] = directory;
	t.after(() => {
		if (previous === undefined) delete process.env[configEnv];
		else process.env[configEnv] = previous;
	});
}

async function setExtensionConfig(t: TestContext, contents: string): Promise<void> {
	const directory = await tempDir(t);
	await writeFile(join(directory, "mcpls-trusted-workspaces.json"), contents);
	await pointConfigAt(t, directory);
}

async function createCheckout(t: TestContext, withOrigin = true): Promise<string> {
	const parent = await tempDir(t);
	const checkout = join(parent, "checkout");
	await mkdir(checkout);
	await execFileAsync("git", ["-C", checkout, "init", "--quiet"]);
	if (withOrigin) {
		await execFileAsync("git", ["-C", checkout, "config", "remote.origin.url", testOrigin]);
	}
	return checkout;
}

async function createRepoConfig(t: TestContext): Promise<string> {
	const path = join(await tempDir(t), "mcpls.toml");
	await writeFile(path, "[workspace]\nroots = []\n");
	return path;
}

async function configureRepo(t: TestContext, configPath?: string): Promise<string> {
	const path = configPath ?? await createRepoConfig(t);
	await setExtensionConfig(t, JSON.stringify({ repoConfigs: { [testUpstream]: path } }));
	return path;
}

async function stubMcpls(t: TestContext): Promise<void> {
	const bin = await tempDir(t);
	await writeFile(join(bin, "mcpls"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	const previous = process.env.PATH;
	process.env.PATH = `${bin}:${previous ?? ""}`;
	t.after(() => {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
	});
}

test("registers mcpls for a nested directory in a configured checkout", async (t) => {
	await stubMcpls(t);
	const repoConfig = await configureRepo(t);
	const checkout = await createCheckout(t);
	const nested = join(checkout, "nested", "directory");
	await mkdir(nested, { recursive: true });
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(nested);

	assert.deepEqual(pi.statuses, []);
	assert.deepEqual(pi.registrations, [{
		name: "mcpls",
		config: {
			command: "mcpls",
			args: ["--config", repoConfig, "--workspace-trust", "trusted"],
			cwd: await realpath(checkout),
			exposure: "direct",
			description: "On-demand LSP for this explicitly trusted checkout",
			timeout: 120,
		},
	}]);

	await pi.shutdown();
	assert.deepEqual(pi.unregistrations, ["mcpls"]);
	assert.deepEqual(pi.statuses, []);
});

test("shares an upstream config across checkout paths and origin URL styles", async (t) => {
	await stubMcpls(t);
	const sharedConfig = join(await tempDir(t), "shared-repo.toml");
	await writeFile(sharedConfig, "[workspace]\nroots = []\n");
	await setExtensionConfig(t, JSON.stringify({
		repoConfigs: { "example.com/example-org/shared-repo": sharedConfig },
	}));

	for (const origin of [
		"git@example.com:example-org/shared-repo.git",
		"https://example.com/example-org/shared-repo.git",
	]) {
		const checkout = await createCheckout(t, false);
		await execFileAsync("git", ["-C", checkout, "config", "remote.origin.url", origin]);
		const pi = fakePi();
		registerTrustedMcpls(pi.api);

		await pi.start(checkout);

		assert.equal(pi.registrations.length, 1);
		assert.equal(pi.registrations[0].config.args[1], sharedConfig);
		assert.equal(pi.registrations[0].config.cwd, await realpath(checkout));
		await pi.shutdown();
	}
});

test("warns and skips registration for an unmapped upstream", async (t) => {
	await setExtensionConfig(t, JSON.stringify({ repoConfigs: {} }));
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.deepEqual(pi.notifications, [untrustedWarning]);
	await pi.shutdown();
	assert.deepEqual(pi.unregistrations, []);
});

test("warns and skips registration without an upstream", async (t) => {
	await configureRepo(t);
	const checkout = await createCheckout(t, false);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.deepEqual(pi.notifications, [untrustedWarning]);
});

test("warns and skips registration outside a Git checkout", async (t) => {
	await configureRepo(t);
	const directory = join(await tempDir(t), "not-a-checkout");
	await mkdir(directory);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(directory);

	assert.deepEqual(pi.registrations, []);
	assert.deepEqual(pi.notifications, [untrustedWarning]);
});

test("warns and skips registration without user configuration", async (t) => {
	const checkout = await createCheckout(t);
	const previous = process.env[configEnv];
	process.env[configEnv] = await tempDir(t);
	t.after(() => {
		if (previous === undefined) delete process.env[configEnv];
		else process.env[configEnv] = previous;
	});
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.deepEqual(pi.notifications, [untrustedWarning]);
});

test("warns and skips registration when the mapped TOML is missing", async (t) => {
	const missingConfig = join(await tempDir(t), "missing.toml");
	await configureRepo(t, missingConfig);
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.deepEqual(pi.notifications, [{
		message:
			`pi-mcpls-trusted-workspaces: the mapped config file does not exist: ${missingConfig}\nFix the repoConfigs entry in mcpls-trusted-workspaces.json, then run /reload.`,
		level: "warning",
	}]);
	assert.deepEqual(pi.statuses, []);
});

test("warns and skips registration when mcpls is unavailable", async (t) => {
	await configureRepo(t);
	const checkout = await createCheckout(t);
	const bin = await tempDir(t);
	const { stdout } = await execFileAsync("which", ["git"]);
	await symlink(stdout.trim(), join(bin, "git"));
	const previousPath = process.env.PATH;
	process.env.PATH = bin;
	t.after(() => {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
	});
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.deepEqual(pi.notifications, [{
		message:
			"pi-mcpls-trusted-workspaces: mcpls is unavailable, so LSP tools are off for this trusted checkout.\nInstall it from https://github.com/bug-ops/mcpls and ensure it is on Pi's PATH, then run /reload (restart pi if you changed PATH).",
		level: "warning",
	}]);
	assert.deepEqual(pi.statuses, []);
});

test("picks up a mapping added after the session started", async (t) => {
	await stubMcpls(t);
	const configDirectory = await tempDir(t);
	const configFile = join(configDirectory, "mcpls-trusted-workspaces.json");
	await writeFile(configFile, JSON.stringify({ repoConfigs: {} }));
	await pointConfigAt(t, configDirectory);
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);
	const beforeMapping = pi.registrations;
	assert.deepEqual(beforeMapping, []);
	assert.deepEqual(pi.notifications, [untrustedWarning]);

	const repoConfig = await createRepoConfig(t);
	await writeFile(configFile, JSON.stringify({ repoConfigs: { [testUpstream]: repoConfig } }));

	await pi.start(checkout);

	const afterMapping = pi.registrations;
	assert.equal(afterMapping.length, 1);
	assert.equal(afterMapping[0].config.args[1], repoConfig);
	assert.deepEqual(pi.notifications, [untrustedWarning]);
});

test("normalizes origin URLs to host and path", () => {
	assert.equal(normalizeOrigin("git@github.com:Org/repo.git"), "github.com/Org/repo");
	assert.equal(normalizeOrigin("https://github.com/Org/repo.git"), "github.com/Org/repo");
	assert.equal(normalizeOrigin("ssh://git@github.com/Org/repo.git"), "github.com/Org/repo");
	assert.equal(normalizeOrigin("https://Example.COM:8443/Org/repo/"), "example.com/Org/repo");
	assert.equal(normalizeOrigin("  git@example.com:Org/repo  "), "example.com/Org/repo");
	assert.equal(normalizeOrigin("/home/doug/code/learn-python"), null);
	assert.equal(normalizeOrigin(""), null);
});

test("probe script fails fast when mcpls never answers", async (t) => {
	const bin = await tempDir(t);
	await writeFile(join(bin, "mcpls"), "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
	const work = await tempDir(t);
	const file = join(work, "probe.py");
	await writeFile(file, "def f(): pass\n");
	const config = join(work, "probe.toml");
	await writeFile(config, "[workspace]\nroots = []\n");
	const script = fileURLToPath(new URL("../scripts/probe.mjs", import.meta.url));

	const started = Date.now();
	const error = await execFileAsync(
		process.execPath,
		[script, file, "--config", config, "--timeout", "1"],
		{ timeout: 20_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } },
	).then(() => undefined, (failure: { code?: number }) => failure);

	assert.equal(error?.code, 2);
	assert.ok(Date.now() - started < 15_000, "the request timeout should end the run");
});

test("scripts answer --help without an error exit", async () => {
	const probe = fileURLToPath(new URL("../scripts/probe.mjs", import.meta.url));
	const trust = fileURLToPath(new URL("../scripts/trust.mjs", import.meta.url));
	assert.match((await execFileAsync(process.execPath, [probe, "--help"])).stdout, /usage: pi-mcpls-probe/);
	assert.match((await execFileAsync(process.execPath, [trust, "--help"])).stdout, /usage: pi-mcpls-trust/);
});

test("trust script creates a missing agent directory", async (t) => {
	const agentDir = join(await tempDir(t), "agent");
	const checkout = await createCheckout(t);
	const repoConfig = await createRepoConfig(t);
	const trust = fileURLToPath(new URL("../scripts/trust.mjs", import.meta.url));

	await execFileAsync(process.execPath, [trust, checkout, "--config", repoConfig], {
		env: { ...process.env, [configEnv]: agentDir },
	});

	const written = JSON.parse(await readFile(configPath(agentDir), "utf8"));
	assert.equal(expandHome(written.repoConfigs[testUpstream]), repoConfig);
});

test("warns and skips registration for an unusable repo configs shape", async (t) => {
	await setExtensionConfig(t, JSON.stringify({ repoConfigs: [] }));
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.match(pi.notifications[0].message, /repoConfigs must map repository names/);
});

test("warns and skips registration for a config file that is not JSON", async (t) => {
	await setExtensionConfig(t, "{ repoConfigs: ");
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.match(pi.notifications[0].message, /not valid JSON/);
	assert.match(pi.notifications[0].message, /mcpls-trusted-workspaces\.json/);
	assert.match(pi.notifications[0].message, /run \/reload/);
});

test("warns and skips registration for a relative config path", async (t) => {
	await setExtensionConfig(t, JSON.stringify({ repoConfigs: { [testUpstream]: "mcpls.toml" } }));
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.deepEqual(pi.registrations, []);
	assert.match(pi.notifications[0].message, /must be an absolute path/);
});

test("accepts a config file with a byte-order mark", async (t) => {
	await stubMcpls(t);
	const repoConfig = await createRepoConfig(t);
	await setExtensionConfig(
		t,
		`\uFEFF${JSON.stringify({ repoConfigs: { [testUpstream]: repoConfig } })}`,
	);
	const checkout = await createCheckout(t);
	const pi = fakePi();
	registerTrustedMcpls(pi.api);

	await pi.start(checkout);

	assert.equal(pi.registrations.length, 1);
});

test("expands and contracts home-relative paths", () => {
	const home = homedir();
	assert.equal(expandHome("~/x/y.toml"), join(home, "x/y.toml"));
	assert.equal(expandHome("~"), home);
	assert.equal(expandHome("/abs/y.toml"), "/abs/y.toml");
	assert.equal(contractHome(join(home, "x/y.toml")), "~/x/y.toml");
	assert.equal(contractHome("/abs/y.toml"), "/abs/y.toml");
});

test("mirrors Pi's default agent directory for the scripts", () => {
	const fallback = join(homedir(), ".pi", "agent");
	assert.equal(defaultAgentDir({}), fallback);
	assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "" }), fallback);
	assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "/tmp/agent" }), "/tmp/agent");
	assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "~/agent" }), join(homedir(), "agent"));
	assert.equal(configPath("/tmp/agent"), "/tmp/agent/mcpls-trusted-workspaces.json");
	assert.equal(configPath(), join(fallback, "mcpls-trusted-workspaces.json"));
});
