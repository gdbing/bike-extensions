# LLM Chat

Chat with LLM models directly in your Bike outlines.

## Setup

### 1. Configure provider authentication

For the `openai-codex` provider, install the Codex CLI and sign in with the ChatGPT account whose subscription you want to use:

```bash
codex login
```

The local proxy starts [`codex app-server`](https://learn.chatgpt.com/docs/app-server) for each request. The Codex CLI owns authentication and token refresh; LLM Chat does not read `~/.codex/auth.json` or call ChatGPT's internal backend routes. No API key is required for models configured with `"provider": "openai-codex"`.

For the `claude` provider, install Claude Code and sign in interactively with the Claude account whose subscription you want to use:

```bash
claude
```

Choose `haiku`, `sonnet`, `opus`, or `fable` in Bike Settings. The local proxy runs `claude -p` for each request, while the installed CLI owns authentication and token refresh. LLM Chat does not read or copy Claude credentials. It removes every `ANTHROPIC_*` and `CLAUDE_CODE_USE_*` variable (plus `AWS_BEARER_TOKEN_BEDROCK`) from the child process so an inherited API, cloud-provider, gateway, or model-alias configuration cannot silently turn a subscription request into API billing or a different model. `CLAUDE_CODE_OAUTH_TOKEN` is kept because it is subscription authentication.

The Claude process runs in a private temporary directory, with tools, MCP servers, skills, user/project customizations, and ongoing session persistence disabled. Admin-managed policy can still apply. Each request rebuilds prior outline turns as a temporary native Claude transcript and resumes it with only the latest user message. The transcript is removed at request completion, including on errors; existing Claude sessions are not changed. Edits, branches, and model switches therefore use the current outline, not stale session history.

This uses Claude Code's internal JSONL transcript format and resume-by-file behavior, first verified with CLI **2.1.288**. It is a compatibility adapter, not a stable Anthropic Messages API: CLI updates may require changes. Some format changes make the CLI drop history turns without reporting an error, so the proxy checks each installed CLI build before its first Claude request (see Architecture) and blocks requests if history would not arrive intact. It also depends on Anthropic continuing to permit plan-backed `claude -p` use. No API key is required for models configured with `"provider": "claude"`.

Differences from the `anthropic` API-key provider:

- User and assistant text history retains real message roles. System instructions are passed without an added transcript-continuation instruction; an absent system prompt uses “You are a helpful assistant.” to avoid Claude Code's default coding prompt.
- Claude Code still adds agent identity, billing metadata, and context reminders such as environment, model, and date. Exact request contents are not identical to the direct API.
- A final user message that starts with `/` is sent with one leading space. Otherwise Claude Code treats it as a slash command and answers it without calling the model.
- Only text conversations ending in a user message are supported. Assistant prefilling and non-text content are rejected rather than silently rewritten or dropped.
- The API prompt-cache toggle is unavailable through this interface. Claude Code controls caching; output limits and reasoning levels are passed through its CLI environment settings.
- Automatic compaction is disabled to avoid silently summarizing outline history. Overlong requests can fail instead; CLI/backend context limits still apply.

For API-key providers, the extension can store keys in Bike's macOS Keychain namespace:

1. Open **Bike > Settings > Extensions > LLM Chat**.
2. Paste a provider key into its password field.

Configured keys are shown as masked placeholder text, not as the real stored value. Replacing the field text stores a new key; deleting the field text clears the key. The key value is read from Keychain when you send a request and passed to the local proxy for that request.

Developer/manual fallbacks are still supported when no Bike Keychain key is configured:

1. **Simon Willison's `llm` CLI**:
   ```bash
   llm keys set anthropic
   # Paste your key when prompted
   ```
   For OpenAI:
   ```bash
   llm keys set openai
   # Paste your key when prompted
   ```
   For OpenRouter:
   ```bash
   llm keys set openrouter
   # Paste your key when prompted
   ```

2. **Environment variable**:
   ```bash
   export ANTHROPIC_API_KEY="sk-ant-your-key-here"
   ```
   For OpenAI:
   ```bash
   export OPENAI_API_KEY="sk-your-key-here"
   ```
   For OpenRouter:
   ```bash
   export OPENROUTER_API_KEY="sk-or-your-key-here"
   ```

### 2. Install the background server (recommended)

```bash
src/llm-chat.bkext/proxy/install-launch-agent.sh
```

This installs a user `launchd` agent that keeps the proxy running in the background and restarts it if it exits.
The server runs on the host/port defined in `src/llm-chat.bkext/config.json` (default `http://127.0.0.1:3033`).

Useful commands:

```bash
# verify launchd state + /health endpoint
src/llm-chat.bkext/proxy/status-launch-agent.sh

# remove background agent
src/llm-chat.bkext/proxy/uninstall-launch-agent.sh
```

### 3. Manual fallback (if you do not want LaunchAgent)

```bash
cd src/llm-chat.bkext/proxy
python3 server.py
# or: uv run server.py
```

## Configuration

Bike Settings exposes user preferences for:
- default model
- reasoning level (`none`, `medium`, `high`, or `extra high`)
- max tokens (API-key providers and Claude subscription; Codex app-server does not expose a per-turn output-token limit)
- default system message
- provider API keys, stored in Bike's macOS Keychain namespace
- whether errors are inserted into the outline

Non-secret values are stored in Bike defaults and override the app-side defaults from `src/llm-chat.bkext/config.json`. Clearing a non-secret Bike setting falls back to `config.json`.

The reasoning level defaults to `none`. The four settings select the first, second, third, and fourth levels a model offers, from least to most thinking. If the model offers fewer than four levels, higher settings repeat its highest level; levels beyond the fourth are ignored. A supported off setting counts as the first level. For example, OpenAI GPT-5.2 offers `none`, `low`, `medium`, `high`, and `xhigh`, so the four settings send `none`, `low`, `medium`, and `high`. DeepSeek V4 Pro offers off, `high`, and `xhigh`, so the settings send off, `high`, `xhigh`, and `xhigh`. Models that require thinking, such as Claude Fable 5.1, start at their lowest thinking level. Claude subscription models use Claude Code's levels the same way: for Sonnet and Opus the settings send off, `low`, `medium`, and `high`; for Fable they send `low`, `medium`, `high`, and `xhigh`. Haiku through Claude Code has no levels, so any setting other than `none` simply turns thinking on.

The reasoning setting never blocks a request. Levels come from the provider when it reports them (Codex and OpenRouter) and otherwise from built-in per-model tables. If an Anthropic, OpenAI, or OpenRouter request with reasoning settings is rejected with HTTP 400, the proxy retries once without them, so the model answers at its default reasoning. Older Anthropic models that need a thinking budget answer without thinking when max tokens is 1024 or less.

For OpenRouter, the proxy reads the model's reasoning capabilities and caches them for one hour. If that lookup fails, it uses known levels for selected configured models and otherwise passes the requested level through to OpenRouter.

Edit `src/llm-chat.bkext/config.json` to adjust:
- the proxy server URL
- port
- polling interval
- whether Anthropic prompt caching is enabled
- baseline request defaults
- the baseline default system message
- the ordered model list
- marker colors

The extension reads these values at runtime and will error if required fields are missing or unsupported.
Use `\\n` in `config.json` `defaultSystemMessage` for intended line breaks; the extension decodes those escapes before sending chat requests.

The server host must also be allowed by `src/llm-chat.bkext/manifest.json` `host_permissions`.

Set `anthropicPromptCaching` to `true` to use Anthropic's automatic prompt caching with a one-hour TTL. If the setting is absent or `false`, Anthropic requests are sent without `cache_control`.

The default system message is only applied when no `<system>` marker appears before the cursor.

The extension applies an editor style modifier that colors LLM Chat marker rows while preserving the selected Bike editor style. Marker colors are configured under `ui.markerColors`.

## Usage

1. Create message blocks using conversation markers:
   - `<user>` - Your message to the LLM
   - `<system>` - System instructions
   - `<assistant>` - Previous LLM responses (or any `<name>` marker)
   - Markers may be direct children of the document root or of heading-only containers
   - A `<name>` row nested inside a message is a tag, not another conversation marker

2. Nest your content under the markers (indented)

3. Press `Shift+Cmd+L` to send (or run **LLM Chat: Send** from the command palette)
   - Tip: `Cmd+U` runs **LLM Chat: Insert User** to wrap the current selection in a `<user>` marker.
   - Tip: `Cmd+Shift+U` runs **LLM Chat: Insert Tag** to wrap the current selection in an empty `<>` tag, with the caret between the brackets so you can type the tag name.

The response will stream under a marker named for the model chosen in Settings (for example, `<claude-haiku-4-5>`). The new marker is inserted beside the current conversation unit in the same root or heading container.

### Conversation Structure

A conversation container is either the document root or a heading whose ancestors up to the root are all headings. Conversation markers are direct children of those containers. This allows a document to organize conversations with headings without making ordinary indented content ambiguous:

```
Project A (heading)
  <system>
    Keep answers brief.
  <user>
    Summarize the project.
```

Nested headings may contain their own markers. A marker-looking row below an ordinary body row is not part of the conversation grammar. A marker-looking row inside a message is parsed as a tag in that message.

LLM Chat uses this same container rule when parsing messages and settings, opening inline documents, coloring markers, inserting `<user>`, and placing streamed responses.

## Example Document

```
<system>
  You are a helpful assistant.

<user>
  What is the capital of France?
```

After pressing `Shift+Cmd+L`, a model-named block will be added with the response.

## Features

- Streaming responses (tokens appear as they arrive)
- Conversation history (multiple user/assistant exchanges)
- System prompts for custom behavior
- Markdown conversion for special row types and rich text (lists, headings, quotes, tasks, code)
- Note-type rows are treated as comments (excluded from messages)
- Strict nesting: only indented content is included in messages
- Configurable server endpoint, polling interval, model list, and fallback defaults (`config.json`)
- Optional one-hour Anthropic prompt caching (`config.json`)
- Bike Settings overrides for default model, max tokens, and default system message

### Message Parser Rules

- Markers must be direct children of the document root or a heading-only container and match `<name>`.
- `<user>` → user role, `<system>` → system role; `<inline>` markers include another document's messages; any other marker → assistant role.
- Only content nested under a marker is included; note rows and their descendants are skipped.
- Special row types are converted to Markdown (`#` headings, `>` quotes, ordered/unordered/task lists, fenced code blocks).
- Rich text attributes are converted to inline Markdown (`*italic*`, `**bold**`, `` `code` ``, `~~strikethrough~~`, `[links](url)`); highlights are ignored.
- Parsing stops after the marker that contains the cursor row.
- Tags are indented `<name>` rows inside a message; they emit open/close tags and de-indent their contents.
- `<inline>` markers follow the same conversation-container rule. Their children list file URLs (or document display names). If a file URL or relative filename is provided, LLM Chat attempts to open it (requires `openURL` permission) before parsing; relative filenames resolve against the current document's folder, and nested inlines resolve relative to their own documents. Inline resolution follows link attributes first, then visible text, and cycles are errors.

## Architecture

```
┌─────────────┐      ┌─────────────┐      ┌──────────────┐
│    Bike     │ poll │   Python    │stream│ Provider API │
│  Extension  │<────>│   Server    │<────>│ or local CLI │
└─────────────┘      └─────────────┘      └──────────────┘
                     localhost:3033
```

The extension parses the document and sends messages to the server. The server:
- Manages API keys for API-key providers (via `llm` CLI or environment variables)
- Handles provider-specific logic (system message handling, etc.)
- Streams responses back to the extension

For `openai-codex`, the server uses the official `codex app-server` stdio JSON-RPC interface. It initializes a connection, validates the configured model with `model/list`, starts an ephemeral read-only thread, injects prior outline messages, starts a turn, and forwards final-answer deltas. Codex authentication and subscription access remain owned by the installed CLI.

For `claude`, the server writes linked native user/assistant history entries to a private temporary JSONL file and passes it to `claude -p --resume <path>`. Only the final user message goes to stdin; the JSON transcript is never placed in prompt text. First-turn requests do not need a transcript. The process uses safe mode and no tools, forwards text and thinking deltas, and leaves subscription authentication entirely to Claude Code. Resume errors are surfaced without falling back to flattened history.

Before the first Claude request with each installed CLI build (keyed by the resolved `claude` path, modification time, and size), the proxy runs that CLI once against a localhost fake Messages API with a synthetic conversation, a dummy API key, and a private config directory. It confirms that every history turn reaches the outgoing request with its role and text unchanged and that the latest message is not treated as a command. A failure blocks Claude requests with an explanation. This takes about a second, uses no subscription credentials or quota, and repeats after Claude Code updates itself.

The opt-in wire test runs the installed CLI against a localhost fake Messages API using only synthetic conversations and a dummy API key. It checks actual outgoing role boundaries, edited/long histories, first turns, slash-prefixed messages, streaming output, and the automatic check above. It does not test subscription-specific server behavior or consume subscription quota. Re-run it after upgrading Claude Code:

```bash
LLM_CHAT_TEST_CLAUDE_CLI=1 uv run --offline --no-project --no-managed-python python3 -m unittest discover -s src/llm-chat.bkext/proxy -p 'claude_wire_test.py'
```

The server is intentionally local-only: its configured host must be `127.0.0.1` or `localhost`, and it does not enable browser CORS. It is designed for Bike on the same machine, not as a network service.

Failures appear in Bike's editor status bar. Detailed diagnostics remain available in Bike Logs.

After each successful query, Bike Logs gets one usage line, for example:

```
LLM Chat: Usage provider=anthropic model=claude-sonnet-5 input=12345 uncachedInput=345 cacheRead=10000 cacheWrite=2000 output=500
```

`input` is the total prompt size including cached tokens. Fields a provider doesn't report are left out: OpenAI and Codex report cache reads but not cache writes, and reasoning tokens appear only when the provider counts them separately.

The provider connection is streamed on the server side, while the extension fetches chunks by polling `GET /chunks/{sessionId}`.
This polling design exists because the Bike extension runtime did not expose `ReadableStream` support for incremental HTTP response consumption.

## API (local server)

- **POST** `/chat` — body: `{ messages, model?, maxTokens?, provider?, reasoningEffort?, anthropicPromptCaching? }` → `{ sessionId }`. Without `provider`, the model's provider is looked up in the `config.json` `models` list; unlisted models are rejected.
- **GET** `/chunks/{sessionId}` — returns `{ chunks: string[], done: boolean, error: string | null, usage: object | null }`

## Testing

```bash
npm test
```
