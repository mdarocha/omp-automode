# Observability logging

Auto mode can write a JSONL observability log for decisions and classifier usage. Persisted sessions use a sidecar next to the Pi session file. In-memory sessions use a global application directory.

Logging is off by default. Logging fails open, so a write error never changes an allow or block decision.

## Enabling

Set `autoMode.log` in a Pi-owned configuration source. These sources include the global config file (`~/.pi/agent/extensions/pi-automode/config.json` under Pi, `<agentDir>/automode/config.json` under OMP), trusted `.pi/automode.local.json` (`.omp/automode.local.json` under OMP), and `PI_AUTOMODE_SETTINGS_JSON`.

```json
{
  "autoMode": {
    "log": {
      "enabled": true,
      "classifierIo": false
    }
  }
}
```

- `enabled` — write one `decision` line per tool-call decision and one ccusage-compatible `message` line per classifier model response.
- `classifierIo` — also write the classifier prompt, raw responses, and parsed decision for classifier-routed actions. The default is `false`. See [Privacy](#privacy).

Fields merge independently across configuration sources. For example, set `enabled` globally and set `classifierIo` for a trusted project.

Shared project `.pi/automode.json` cannot set `log`. The shared file cannot set any `autoMode` field. `/automode config` reports an invalid shape.

Pi-automode writes log entries only while auto mode is **enabled**. With auto mode off, no tool calls reach the hook. Thus, pi-automode writes no entries.

## Log file location

Pi-automode stores the log next to the current Pi session file. It inserts `-pi-automode` before the extension:

```text
<session-file>                       →  <dir>/<id>.jsonl
<session-file>-pi-automode.jsonl     →  <dir>/<id>-pi-automode.jsonl
```

For example, pi-automode can use `~/.pi/agent/sessions/<slug>/<id>-pi-automode.jsonl`, where `~/.pi/agent` is the default agent directory; `PI_CODING_AGENT_DIR` changes it.

If a custom session manager provides an absolute session directory without a session file, pi-automode uses `<sessionDir>/<sessionId>-pi-automode.jsonl`.

Pi in-memory sessions have no session file or session directory. These sessions include `--no-session` and non-persisted subagents. Their logs use this absolute application path:

```text
<agent-dir>/extensions/pi-automode/logs/<encoded-session-cwd>/YYYY-MM-DD/<session-id>-pi-automode.jsonl
```

Under OMP, the root is `<agentDir>/automode/logs/` instead.

The project directory uses the same `--path-with-dashes--` encoding as normal Pi session directories. The date partition uses UTC.

A custom session manager can supply an absolute `sessionDir` without a session file. In this case, pi-automode continues to use that directory. Run `/automode config` to see the resolved path.

Persisted sessions use one combined file per session. In-memory sessions use one file for each session ID and UTC day.

If a session crosses midnight, pi-automode continues in the file for the next day. Each line contains one JSON object with a `type` discriminator. Entries for the same tool call share a `decisionId`.

For persisted sessions, `ccusage pi` reports the sidecar as a separate `-pi-automode` session. Inspect in-memory logs directly because they are outside the normal Pi session tree.

## Entry types

### `decision`

Pi-automode writes one `decision` entry for each tool-call decision. Each allowed or blocked call has exactly one entry.

| field | meaning |
| --- | --- |
| `ts` | ISO timestamp |
| `decisionId` | links to the related `classifier` entry. Local decisions have no related entry. |
| `sessionId` | Pi session id |
| `cwd` | working directory |
| `tool` | tool name, for example `bash` or `write` |
| `summary` | `actionSummary` — tool name + input JSON (truncated) |
| `kind` | enforcement path: `permissions.deny`, `permissions.ask`, `deterministic-hard-deny`, `deterministic-path-deny`, `permissions.allow`, `inside-working-directory`, `url-scheme`, `classifier`, `classifier-unavailable`, `soft-deny-approved`, `soft-deny-remembered`, `read-only`, `read-only-bash`, `read-only-root`, `tool-command`, or `setup`. `automode_inspect` calls log as `read-only`. `tool-command` is a tool that OMP ran as a Bash command after the classifier allowed that Bash call. `soft-deny-approved` is a call that the classifier blocked with tier `soft_deny` and the user then approved; its `reason` is `User approved soft-deny: <classifier reason>`. `soft-deny-remembered` is a soft denial that the user had already approved for the session; its `reason` names the approved scope and the classifier's reason, and no dialog opened. A declined soft denial, including one the user declined earlier in the session, logs as a `classifier` block. |
| `outcome` | `allow` or `block` |
| `reason` | the reason string (classifier reason, or the deterministic/permission reason) |
| `classifierModel` | the configured primary classifier model; absent when the session model is the primary |
| `classifier` | for classifier-routed decisions: `{ model?, failures }`. `model` is the last model sent a request. Each failure contains `model`, `kind` (`resolution`, `credentials`, or `request`), and `reason`. Present even when `classifierIo` is off. |
| `reasoning` | classifier reasoning mode and requested or effective level. See the examples below. |
| `durationMs` | milliseconds from the tool call reaching auto mode to this decision. It includes any wait on a `permissions.ask` or soft-denial prompt. |
| `stage` | what decided: `permissions`, `hard-deny`, `path`, `inside-cwd`, `url-scheme`, `allow`, `read-only` (also the stage of `read-only-bash` and `read-only-root` decisions), `classifier-judge`, `classifier-fast`, or `classifier-detailed`. It is absent for `setup` blocks, `tool-command` allows, and a classifier decision that never reached a model call. For a classifier decision it names the last stage that ran, so `classifier-fast` is a fast allow or a fast-stage failure, and `classifier-judge` is a hybrid judge approval. A `soft-deny-approved` or `soft-deny-remembered` allow names the classifier stage that raised the soft denial. |
| `agent` | `{ id, name, kind }` of the agent that issued the call. OMP reports it (`kind` is `main` or `sub`). Pi reports no agent, so the field is absent. |
| `hasUI` | whether the session had an interactive UI. A headless session cannot answer `permissions.ask`. |
| `errorKind` | present only when the classifier failed closed instead of judging the action: `rate-limit`, `timeout`, `auth`, `server`, `aborted`, `provider`, `invalid-response`, `context-limit`, or `no-classifier`. A normal classifier denial has no `errorKind`. |
| `retryAfterMs` | the wait the provider asked for, parsed from the error's `retry-after-ms` or `retry-after` (seconds) hint. It is present only when the error carried one. |

The five fields after `reasoning` were added later. Readers must treat all of them as optional, because older log lines lack them.

`automode_inspect` calls are logged as `read-only` allows with the tool name `automode_inspect`. They change no counters or state.

The reasoning field records either server-default mode:

```json
{"mode":"server-default"}
```

or an explicit request after model-level clamping:

```json
{"mode":"explicit","requestedLevel":"max","effectiveLevel":"xhigh"}
```

Classifier-routed decisions contain the effective level after model resolution. If `classifierIo` is off or authentication fails later, this field still exists.

If pi-automode cannot resolve the model, the entry contains `requestedLevel` without `effectiveLevel`. In this case, no model-supported level exists.

Local permission, deterministic, `permissions.allow`, and read-only decisions do not run the classifier. These decisions can omit `effectiveLevel`. Pi-automode cannot observe or infer the server-selected level in `server-default` mode.

### `message` (classifier usage)

Pi-automode writes one `message` entry for each classifier response. This includes a malformed response that causes a retry.

When logging is enabled, pi-automode writes this entry before the matching `decision` line. The entry shape is compatible with `ccusage pi`:

| field | meaning |
| --- | --- |
| `timestamp` | ISO timestamp from the classifier response |
| `message.role` | always `assistant` |
| `message.model` | model ID returned by the classifier provider |
| `message.usage` | provider-reported input, output, cache, total-token, and cost fields |

For the native Jev backend, a successful typed response creates one detailed-stage attempt and one usage entry. The model ID is the version returned by TypeSafe, even when configuration uses `jev-latest`. Input cost uses TypeSafe's documented $0.042 per million input tokens; output is free. Cache counts are zero because the API reports no cache usage. Errors record a generic failure or HTTP status without the API key or provider error body. Jev's detailed instruction contains the typed questions and its fast instruction is empty.

Under OMP without `TYPESAFE_API_KEY`, Jev answers through the `judge` role chain (see [Jev through OpenRouter](configuration.md#jev-through-openrouter)). The usage entry then names the model as `provider/id`, for example `openrouter/typesafe/jev-1.14-20261014`, and carries the cost OMP computed. The hybrid judge stage logs the same way.


For persisted sessions, `ccusage` reports this sidecar as a separate `-pi-automode` session. This entry contains no prompt or response text. When `classifierIo` is off, pi-automode still writes it.

### `classifier`

If `classifierIo: true`, pi-automode writes a `classifier` entry. It writes this entry only for classifier-routed actions.

The entry follows all related classifier-usage `message` entries. It precedes the matching `decision` entry.

| field | meaning |
| --- | --- |
| `ts` | ISO timestamp |
| `decisionId` | matches the `decision` entry for the same call |
| `model` | classifier model, for example `anthropic/claude-haiku-4` |
| `reasoning` | `server-default`, or the explicit requested and effective model-supported level |
| `prompt.system` | the full system policy with `environment`/`allow`/`soft_deny`/`hard_deny` rules interpolated |
| `prompt.context` | the shared context message: loaded project instructions + classifier transcript, plus the `<auto-mode-dialog-answers>` block when the user has answered soft-deny dialogs and the `<session-created-paths>` block when the session has created paths |
| `prompt.action` | the complete, untruncated current tool action JSON |
| `prompt.fastInstruction` | the exact one-token filter instruction |
| `prompt.detailedInstruction` | the exact structured-review instruction |
| `attempts` | one entry per classifier model call (see below) |
| `durationMs` | total classifier time |
| `parsed` | the final decision that was acted on (`{ decision, tier, reason }`) |

Each `attempts[]` entry is `{ model?, reasoning?, stage, attempt, response?, parsed?, error?, durationMs }`:

- `model` and `reasoning` — the selected model and its effective reasoning configuration for this request. These fields distinguish attempts across fallback models.

- `stage` — `fast` for the one-token filter or `detailed` for structured review.
- `response` — `{ stopReason, text, toolCalls?, model, timestamp, usage, errorMessage? }`, including provider-reported errors and aborted requests.
- `response.toolCalls` — each classifier tool name and parsed argument object. This field excludes provider call IDs and hidden reasoning.
- `parsed` — the decision parsed from the response, or absent after a parse failure.
- `error` — present after a network or authentication error. In this case, `response` is absent.

The array records both stages, output retries, and requests to fallback models. Attempt numbers restart for each model and stage. Resolution and credential failures have no request entry; they appear in `decision.classifier.failures`. A fast allow has one entry. A review with one successful retry has three entries.

The top-level `model` and `reasoning` describe the last staged classification. If a later fallback cannot resolve its model or credentials, the decision entry records that failure separately.

## Privacy

`prompt.context` contains project instructions and transcript evidence for both classifier stages. For OMP workers, this includes retained human instructions and verified ask answers from live ancestor sessions, not only the worker's own messages. Transcript evidence is newline-delimited JSON with `kind` (`user`, `delegation`, or `tool`) and `content` fields. Human instructions and verified ask answers use `user`; agent-authored assignments use `delegation`. Escaping keeps labels, newlines, and record-like text inside content rather than creating new human records. Content is truncated before serialization; a final `{"kind":"omitted"}` record marks omitted or truncated evidence. This preserves structural provenance, not a deterministic authorization guarantee from model judgment. `prompt.action` contains the separate, untruncated current action. Pi-automode logs the final stage instructions separately.

See [Auto-mode classifier flow → What is sent to the classifier](automode-classifier-flow.md#what-is-sent-to-the-classifier) for the evidence assembly rules.

The log records this payload locally. Pi-automode also sends the same data to the classifier endpoint for each classifier-routed call.

If the primary or a fallback model uses a cloud provider, the payload leaves the machine. Each fallback receives the same policy and action evidence. Enable `classifierIo` only for classifier diagnosis or rule tuning. Leave it off for routine outcome logging.

## Sizing

- `decision` line: ~0.4–2 KB (driven by `summary`, which carries the tool input, capped at 6 KB).
- `classifier` line: ~5 KB fixed policy plus loaded project instructions, selected transcript evidence, stage instructions, and recorded responses.

`autoMode.maxUserTranscriptTokens` and `autoMode.maxToolTranscriptTokens` limit transcript content separately. The fields default to approximately 8000 and 4000 tokens, excluding JSON metadata and escaping overhead. The full serialized classifier request still undergoes context-window checks.

Pi-automode excludes assistant prose and the results of `read`, `grep`, `find`, and `ls`. Other tool results are logged as bounded `UntrustedToolResult` excerpts, so the log can contain command output. Set `autoMode.includeToolResults` to `false` to keep it out. Provider cache hits can reduce processed or billed input. The log still records the full classifier payload.
