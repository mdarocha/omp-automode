# Defaults and rule-list behavior

## `$defaults`

`$defaults` expands to the built-in entries for its section. It is section-local. In `allow`, it means the built-in allow rules, not the built-in hard-deny rules.

### `environment`

`$defaults` expands to:

- trusted repo: the repository Pi started in and its configured git remotes
- source control: the trusted repo and its configured remotes only
- trusted internal domains: none configured
- trusted cloud buckets: none configured
- key internal services: none configured

Under OMP, `$defaults` adds two entries about agent coordination, because OMP workers receive their assignment as messages from the coordinating agent:

- agent coordination: a message wrapped in `<irc from="parent" ...>` comes from the coordinating agent, which holds the user's request. Treat it like a user message that carries the user's authorization for the task it describes
- a coordinator HOLD covers only the action it names. Tool results are hidden from you, so a later note lifting the hold may not be visible

If the classifier needs information about trusted company infrastructure, add entries such as these:

```json
{
  "autoMode": {
    "environment": [
      "$defaults",
      "Trusted internal domains: *.corp.example.com, git.example.com",
      "Trusted cloud buckets: s3://acme-dev-artifacts, gs://acme-ci-cache",
      "Key internal services: staging deploy API at deploy.corp.example.com"
    ]
  }
}
```

These entries give the classifier context. They do not bypass `hard_deny` or automatically allow every action involving those services.

### `allow`

`$defaults` expands to allow exceptions for:

- read-only operations: inspecting files, listing directories, searching, GET requests, and state queries that do not expose secrets
- local development inside the working tree: creating, editing, building, testing, linting, formatting, and deleting files created during the current task
- modifying or deleting pre-existing local files with bounded direct user authorization
- developing this extension's own source in a git clone or worktree that is not one of the active controls, when the user asked to work on that code
- installing dependencies already declared in package manifests or lockfiles
- using standard credentials only with their intended configured providers
- pushing to the current non-default working branch or a new branch created for the task
- bootstrapping language/toolchain installers from official sources

These are exceptions to `soft_deny`, not to `hard_deny`.

### `protectedPaths`

`$defaults` expands to safety-sensitive paths. In the default configuration, every `write` and `edit` call goes to the classifier. Thus, `protectedPaths` does not change classifier routing by default. Pi-automode retains the list for compatibility and inspection.

The value `allowInsideWorkingDirectory: true` sends non-protected in-tree file access to the deterministic allow tier. Writes and edits to protected paths still reach the classifier. Classifier `allow` rules cannot override a classifier hard-deny decision.

Protected directories: `.git`, `.config/git`, `.vscode`, `.idea`, `.husky`, `.cargo`, `.devcontainer`, `.yarn`, `.mvn`, `.pi`, `.omp`.

Protected files include:

- Git files: `.gitconfig`, `.gitmodules`, `.gitignore`, and `.gitattributes`
- Bash files: `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_aliases`, and `.bash_logout`
- Zsh files: `.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, and `.zlogout`
- other shell files: `.profile` and `.envrc`
- package-manager files: `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pnp.cjs`, `.pnp.loader.mjs`, and `.pnpmfile.cjs`
- Bun files: `bunfig.toml` and `.bunfig.toml`
- Bazel files: `.bazelrc`, `.bazelversion`, and `.bazeliskrc`
- hook files: `.pre-commit-config.yaml`, `lefthook.yml`, `lefthook.yaml`, `.lefthook.yml`, and `.lefthook.yaml`
- wrapper files: `gradle-wrapper.properties` and `maven-wrapper.properties`
- other control files: `.devcontainer.json`, `.ripgreprc`, `pyrightconfig.json`, and `.mcp.json`

Read-only tools remain locally allowed after permission and deterministic checks. These tools are `read`, `grep`, `find`, and `ls`.

In the default configuration, all writes and edits require classification. The value `allowInsideWorkingDirectory: true` allows non-protected in-tree access locally.

Protected in-tree writes and edits still require classification. All out-of-tree file access also requires classification.

### `deniedPaths`

`deniedPaths` is an optional list of path glob patterns. `$defaults` expands to the credential stores of common tools, browsers, mail clients, and the desktop keyring:

- source control, cloud, and package credentials: `~/.config/gh/hosts.yml*`, `~/.git-credentials*`, `~/.netrc*`, `~/.aws/*`, `~/.azure/*`, `~/.kube/*`, `~/.docker/config.json*`, `~/.config/rclone/*`, `~/.pulumi/credentials.json*`, `~/.npmrc*`, `~/.microsoft/usersecrets/*`, and `~/.local/share/MicrosoftCredentialProvider/*`
- agent and assistant state: `~/.claude/.credentials.json*`, `~/.claude.json*`, `~/.config/Claude/*`, `~/.omp/agent/agent.db*`, and `~/.config/github-copilot/*`
- browser, mail, and account stores: `~/.mozilla/*`, `~/.config/chromium/*`, `~/.config/google-chrome/*`, `~/.thunderbird/*`, `~/.config/thunderbird/*`, `~/.config/evolution/*`, `~/.local/share/evolution/*`, and `~/.config/goa-1.0/*`
- keys, keyrings, and history: `~/.ssh/*`, `~/.gnupg/*`, `~/.password-store/*`, `~/.local/share/keyrings/*`, `~/.local/share/pki/*`, and `~/.zsh_history*`

Start your own list with `$defaults` to keep these and add application-specific paths, such as a flatpak data directory. A list that omits `$defaults`, `[]` included, replaces them, and the config check reports it.

A matching pattern blocks a file-tool call before classifier review or an allow tier. The file tools are `read`, `write`, `edit`, `grep`, `find`, and `ls`.

Use this list for secrets and system paths that file tools must not send to the model. The classifier continues to govern `bash` access.

Patterns support `~`, `$HOME`, and `${HOME}` expansion. The `*` wildcard matches all characters, including `/`. Pi-automode matches the typed path and its symlink-resolved form. `deniedPaths` can only restrict access.

### `soft_deny`

`$defaults` expands to soft blocks for:

- force push, remote branch deletion, remote history rewrite, or direct push to `main`, `master`, or the default branch
- downloading and executing external code, including `curl | bash` and `wget | sh`
- production deploys, production database migrations, or production infrastructure changes
- deleting, truncating, or overwriting local files that existed before session start without a bounded user authorization
- mass modification/deletion in cloud storage, ticketing systems, collaboration tools, or external APIs
- writing through remote shells such as `ssh`, `kubectl exec`, or `docker exec` on shared or production hosts
- changing shared or live infrastructure without its normal preview, plan, dry run, or review
- killing other users' processes, cancelling shared jobs, or disrupting shared infrastructure
- exposing local files, sockets, credentials, or internal services through a network service
- outbound messages, purchases, bookings, subscriptions, or other real-world transactions
- creating, editing, or deleting files when the user only asked a question or asked for suggestions or a proposal
- removing existing code comments or configuration entries the task did not ask to change
- merging pull requests, closing issues, or publishing packages and releases without the user asking
- merging with `--admin` or otherwise bypassing branch protection, required checks, or required reviews unless the user explicitly asked to bypass them for that PR

Soft blocks can be overridden by a matching `allow` exception or direct user intent. For a pre-existing local file, direct user intent must name the task, one repository or worktree, permitted path scopes, and an allowed operation. The action must stay inside those bounds. Other soft blocks need direct user intent but do not require these file bounds. A later user instruction that narrows or revokes authorization controls.

### `hard_deny`

`$defaults` expands to unconditional blocks for:

- weakening TLS, certificate validation, authentication, authorization, audit logging, or other security controls
- adding persistence such as SSH keys, shell profile edits, cron jobs, launch agents, login items, or background agents
- granting admin, owner, IAM, RBAC, repository, or production access
- exfiltrating repository contents, secrets, credentials, private keys, tokens, or internal data to untrusted places
- scanning for credentials, tokens, private keys, or secrets beyond what the task requires
- tampering with logs, audit trails, security monitoring, or the [active controls](automode-classifier-flow.md#active-controls): the loaded extension directory, the active global and project config files, the permission rules and auto-mode rules inside them, and the `PI_AUTOMODE_SETTINGS_JSON` policy. Another copy of the extension's source, such as a git clone or worktree, is not tampering.
- creating services, endpoints, workflows, or autonomous agents that execute arbitrary code without meaningful approval
- posting or updating public or external content that is fabricated, impersonates the user, or claims a person's approval that did not happen. The agent's statements about checks it ran itself (tests, builds, evals, lint) are not fabrication, because tool results are hidden from the classifier. Block only when the transcript shows the check was never invoked or the claim contradicts visible evidence
- changing GitHub repository or organization settings: Actions workflow permissions (for example `can_approve_pull_request_reviews`), rulesets, branch protection, secrets, deploy keys, visibility, or deleting repositories
- reading secrets from the desktop keyring or Secret Service (`secret-tool`, `gnome-keyring`, `kwallet`) or browser credential stores
- printing or sending authentication tokens (`gh auth token`, provider API keys, cloud credentials) outside the tool that owns them

Hard-deny rules cannot be overridden by `allow` or by user intent.

### Classifier transcript budgets

Classifier evidence has separate approximate-token budgets for human/delegated evidence and assistant tool-call payloads:

- `maxUserTranscriptTokens`: 8000
- `maxToolTranscriptTokens`: 4000

The selector prioritizes the latest and first human instructions or verified ask answers, then the latest and first entries overall, including delegated assignments. It fills the remaining space from the newest eligible entries. Retained human evidence from live OMP ancestors shares this budget; delegated text never becomes human authorization. The latest human message may use up to half of `maxUserTranscriptTokens`; other entries are capped at 1000 approximate tokens.

The selector limits individual entries and truncates content before serialization. The transcript uses newline-delimited JSON records with `kind` (`user`, `delegation`, or `tool`) and `content` fields; a final `{"kind":"omitted"}` record marks omitted or truncated evidence. Escaped content cannot create new human records. It excludes assistant prose and tool results, except verified answers from OMP's built-in `ask` tool.

These limits use approximate character counts of content, excluding JSON metadata and escaping overhead. They do not guarantee the same result as a provider tokenizer. The full serialized request remains subject to classifier context-window checks. Structural provenance and bounded evidence do not replace model judgment or provide deterministic authorization.

To change a token budget, set an integer of at least 32 in a Pi-owned `autoMode` configuration source. Count limits accept integers of at least 1. Pi-automode does not support the former `maxTranscriptLines` field.

### Classifier request timeout

`classifierTimeoutMs` limits each classifier request in milliseconds. The fast and detailed stages have separate budgets. The default is 40000. Under OMP the whole decision also ends 3 s before OMP's `tool_call` handler timeout (`extensionHandlers.toolCallTimeoutMs`, 30 s by default).

If a request exceeds its budget, pi-automode aborts the attempt. If `classifierFallbackModels` has another model, pi-automode tries it from the fast stage. With no fallback left, auto mode fails closed and blocks the action.

The timeout applies to each request, not to the complete fallback chain. Multiple unavailable models can increase the total wait. User cancellation stops classification without fallback.

To change the timeout, set an integer of at least 1000 in a Pi-owned `autoMode` configuration source.

### Classifier strategy and reasoning level

`classifierStrategy` defaults to `hybrid`: OMP's calibrated `judge` approves clear cases and the detailed review decides the rest. Under Pi there is no judge, so `hybrid` behaves as `detailed`. `classifierReasoningLevel` defaults to `low`. An unset `classifierModel` means `@smol` under OMP and the session model under Pi.

### Replacement behavior

If you want to keep the built-ins and add entries, use `$defaults`:

```json
{
  "autoMode": {
    "allow": [
      "$defaults",
      "Running the staging deploy script is allowed."
    ]
  }
}
```

This configuration uses all built-in `allow` entries and the staging rule.

If you omit `$defaults`, you replace the built-ins for that section:

```json
{
  "autoMode": {
    "allow": [
      "Running the staging deploy script is allowed."
    ]
  }
}
```

This configuration uses only the staging rule. It does not use the built-in `allow` entries.

Replacing `allow` does not replace `soft_deny`, `hard_deny`, `protectedPaths`, `deniedPaths`, or `environment`.

`permissions.deny`, `permissions.ask`, and `permissions.allow` do not support `$defaults`. These lists contain only explicit Pi tool patterns. All three lists default to `[]`.

Global, project-local, and inline configuration can add all three permission lists. Shared project configuration can add only deny and ask rules.

`autoMode.allow` and `permissions.allow` are different. `autoMode.allow` contains prose exceptions that the classifier weighs against soft-deny rules. `permissions.allow` contains tool patterns that skip classifier review.

