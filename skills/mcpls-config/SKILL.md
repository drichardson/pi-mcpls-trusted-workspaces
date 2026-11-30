---
name: mcpls-config
description: Configure a Git repository for on-demand mcpls LSP tools. Use when adding or updating a repository's repoConfigs entry, choosing language servers, or validating a new mcpls setup.
---

# Configure mcpls for a repository

Keep user configuration under `~/.pi/agent` (or `$PI_CODING_AGENT_DIR`). Do not add mcpls configuration to the repository unless the user explicitly asks.

## 1. Identify the checkout and upstream

Use `git -C <checkout> rev-parse --show-toplevel` and read `remote.origin.url` without exposing credential-bearing configuration. Normalize the upstream to `host/org/repo`:

- `git@github.com:Org/repo.git` -> `github.com/Org/repo`
- `https://github.com/Org/repo.git` -> `github.com/Org/repo`

Each `repoConfigs` entry both selects a TOML and trusts that upstream. Confirm the user intends to trust its configured language-server commands.

## 2. Choose language servers and launch commands

If available, consult the user's editor LSP configuration first. Otherwise inspect the repository's documented editor and toolchain setup. Match the existing server choices rather than inventing new ones.

Check for `shell.nix`, `.tool-versions`, package-manager configuration, and required private-package authentication. When the normal editor runs inside a container or Nix environment, launch the server through the discovered wrapper so it sees the same toolchain, for example:

```toml
command = "nix-shell"
args = ["--run", "my-language-server --stdio"]
```

Do not read credential files. Environment wrappers must supply non-secret variable names or paths only.

## 3. Write user-local configuration

Create `~/.pi/agent/mcpls/<repository>.toml`:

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

Add the exact normalized upstream to `~/.pi/agent/mcpls-trusted-workspaces.json`. From a checkout of this package, `node scripts/trust.mjs <checkout> --config <toml>` writes that entry using the same normalization the extension applies, and refuses a TOML path that does not exist:

```json
{
  "repoConfigs": {
    "host/org/repo": "~/.pi/agent/mcpls/repository.toml"
  }
}
```

Preserve existing mappings and unrelated settings. Never add per-checkout fallback configuration.

Some servers need a minimal `settings` table to start, for example to avoid crashing on an absent configuration. Add one only when the server's own documentation or a reproducible failure calls for it.

## 4. Validate

- Ensure `mcpls --version` succeeds and the configured executables are available.
- Drive the tools without a client: `node scripts/smoke.mjs <file> --config <toml>` from a checkout of this package. It retries while servers initialize, prints the diagnostics and their `availability`, and lists routes no server can answer. Run it on a file you know is broken and compare with the server's own CLI (`ty check`, `ruff check`).
- Use `mcpls-worker` when available for a real diagnostics or definition request in the checkout.
- Expect initial wrapper builds, server initialization, and indexing; retry briefly before treating these as failures.
- Check `get_tool_support` and server logs when a tool fails.
- Push-only diagnostics with `availability: "pending"` mean nothing was published; an empty diagnostics array in that state is not a clean result.
- Confirm new files are unignored. If the dotfiles are versioned, stage or commit them only when the user requests it.

Run the package's tests after changing the extension. Tell the user to run `/reload` after configuration changes.
