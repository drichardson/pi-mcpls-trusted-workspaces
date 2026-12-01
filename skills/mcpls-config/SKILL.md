---
name: mcpls-config
description: Trust a Git upstream for on-demand mcpls LSP tools, and configure the servers it runs. Use when the user asks to trust a directory or repository, when adding or updating a repoConfigs entry, choosing language servers, or validating an mcpls setup.
---

# Trust and configure mcpls for a repository

Keep user configuration under `~/.pi/agent` (or `$PI_CODING_AGENT_DIR`). Do not add mcpls configuration to the repository unless the user explicitly asks.

## 1. Identify the checkout and upstream

Use `git -C <checkout> rev-parse --show-toplevel` and read `remote.origin.url` without exposing credential-bearing configuration. Normalize the upstream to `host/org/repo`:

- `git@github.com:Org/repo.git` -> `github.com/Org/repo`
- `https://github.com/Org/repo.git` -> `github.com/Org/repo`

Each `repoConfigs` entry both selects a TOML and trusts that upstream. Confirm the user intends to trust its configured language-server commands. The upstream is what the checkout claims in `.git/config`, not proof of origin, so do not trust a working tree the user did not clone themselves on the strength of its remote alone.

## 2. Choose language servers and launch commands

If available, consult the user's editor LSP configuration first — for Neovim, `~/.config/nvim/lua/config/lsp.lua`. Otherwise inspect the repository's documented editor and toolchain setup. Match the existing server choices rather than inventing new ones.

Check for `shell.nix`, `.tool-versions`, package-manager configuration, and required private-package authentication. When the normal editor runs inside a container or Nix environment, launch the server through the discovered wrapper so it sees the same toolchain, for example:

```toml
command = "nix-shell"
args = ["--run", "my-language-server --stdio"]
```

Do not read credential files. Environment wrappers must supply non-secret variable names or paths only.

Prefer a tool the project declares. `uv run <tool>` falls back to whatever is on `PATH`, so a config can work on one machine and fail to spawn the server on another. When the tool is not a project dependency, either add it or launch it as `uv run --with <tool> <tool> server`.

## 3. Route tools to the right server

mcpls sends each tool to exactly one server per language. `handles` claims routes, and a server without `handles` is the catch-all that serves every route no other server claims. At most one server per language may omit it; two catch-alls make mcpls refuse to start.

Diagnostics are never merged across servers: whichever server owns `diagnostics` decides what every diagnostics answer means for that language. That makes the usual checker-plus-linter pair easy to get wrong.

Ruff owning diagnostics — the type checker's errors never appear, and formatting is routed to a server that does not advertise it:

```toml
[[lsp_servers]]
name = "ty"          # catch-all, but ruff claims diagnostics away from it
language_id = "python"
command = "uv"
args = ["run", "ty", "server"]
file_patterns = ["**/*.py", "**/*.pyi"]

[[lsp_servers]]
name = "ruff"
language_id = "python"
command = "uv"
args = ["run", "ruff", "server"]
file_patterns = ["**/*.py", "**/*.pyi"]
handles = ["diagnostics"]
```

The checker owning diagnostics — type errors surface, and the linter keeps formatting:

```toml
[[lsp_servers]]
name = "ty"          # catch-all: hover, definition, references, diagnostics
language_id = "python"
command = "uv"
args = ["run", "ty", "server"]
file_patterns = ["**/*.py", "**/*.pyi"]

[[lsp_servers]]
name = "ruff"
language_id = "python"
command = "uv"
args = ["run", "ruff", "server"]
file_patterns = ["**/*.py", "**/*.pyi"]
handles = ["format_document", "format_range", "code_actions"]
```

`get_tool_support` reports the symptom per route: a route answered by a server that cannot serve it shows `coverage: "none"` with `status: "capability_not_advertised"`. An empty `diagnostics` list with `availability: "published"` is only a clean file once you have confirmed the intended server owns that route.

## 4. Write user-local configuration

Create a TOML under `~/.pi/agent/mcpls/`. Name it for the stack rather than the repository (`uv-ty-ruff.toml`), because several upstreams can share one config:

```toml
[workspace]
roots = []

[[lsp_servers]]
name = "server-name"
language_id = "language"
command = "server-command"
args = ["--stdio"]
file_patterns = ["**/*.ext"]
timeout_seconds = 120
request_timeout_seconds = 120
```

`roots = []` is required for shared, explicitly selected configs so each checkout's working directory becomes the workspace. `roots = ["."]` instead resolves relative to the TOML's directory.

Add the exact normalized upstream to `~/.pi/agent/mcpls-trusted-workspaces.json`. `npx pi-mcpls-trust <checkout> --config <toml>` writes that entry using the same normalization the extension applies, and refuses a TOML path that does not exist (`node scripts/trust.mjs` from a checkout takes the same arguments):

```json
{
  "repoConfigs": {
    "host/org/repo": "~/.pi/agent/mcpls/repository.toml"
  }
}
```

Preserve existing mappings and unrelated settings. Values must be absolute paths. Never add per-checkout fallback configuration.

Some servers need a minimal `settings` table to start, for example to avoid crashing on an absent configuration. Add one only when the server's own documentation or a reproducible failure calls for it.

## 5. Validate

- Ensure `mcpls --version` succeeds and the configured executables are available.
- Drive the tools without a client: `npx pi-mcpls-probe <file> --config <toml>`. It retries while servers initialize, prints the diagnostics and their `availability`, and lists routes no server can answer. Run it on a file you know is broken and compare with the server's own CLI (`ty check`, `ruff check`).
- Use `mcpls-worker` when available for a real diagnostics or definition request in the checkout.
- Expect initial wrapper builds, server initialization, and indexing; retry briefly before treating these as failures.
- Check `get_tool_support` and server logs when a tool fails.
- Push-only diagnostics with `availability: "pending"` mean nothing was published; an empty diagnostics array in that state is not a clean result.
- Confirm new files are unignored, and leave committing to the repository's own instructions.

Run the package's tests after changing the extension. Tell the user to run `/reload` after configuration changes.
