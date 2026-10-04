# LLM Chat

Chat with LLM models directly in your Bike outlines.

## Setup

### 1. Configure provider authentication

For the `openai-codex` provider, install the Codex CLI and sign in with the ChatGPT account whose subscription you want to use:

```bash
codex login
```

The local proxy starts [`codex app-server`](https://learn.chatgpt.com/docs/app-server) for each request. The Codex CLI owns authentication and token refresh; LLM Chat does not read `~/.codex/auth.json` or call ChatGPT's internal backend routes. No API key is required for models configured with `"provider": "openai-codex"`.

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
- max tokens (API-key providers; Codex app-server does not expose a per-turn output-token limit)
- default system message
- provider API keys, stored in Bike's macOS Keychain namespace
- whether errors are inserted into the outline

Non-secret values are stored in Bike defaults and override the app-side defaults from `src/llm-chat.bkext/config.json`. Clearing a non-secret Bike setting falls back to `config.json`.

The reasoning level defaults to `none`. The four settings select the first, second, third, and fourth levels a model offers, from least to most thinking. If the model offers fewer than four levels, higher settings repeat its highest level; levels beyond the fourth are ignored. A supported off setting counts as the first level. For example, OpenAI GPT-5.2 offers `none`, `low`, `medium`, `high`, and `xhigh`, so the four settings send `none`, `low`, `medium`, and `high`. DeepSeek V4 Pro offers off, `high`, and `xhigh`, so the settings send off, `high`, `xhigh`, and `xhigh`. Models that require thinking, such as Claude Fable 5.1, start at their lowest thinking level. An outline `<config>` value overrides this preference for that conversation.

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

The response will stream under a model marker (for example, `<sonnet>` if `<model>` is set to `sonnet`, or the exact model name when using defaults/config). The new marker is inserted beside the current conversation unit in the same root or heading container.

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
- `<user>` → user role, `<system>` → system role; `<inline>`, `<model>`, and `<config>` markers are ignored; any other marker → assistant role.
- Only content nested under a marker is included; note rows and their descendants are skipped.
- Special row types are converted to Markdown (`#` headings, `>` quotes, ordered/unordered/task lists, fenced code blocks).
- Rich text attributes are converted to inline Markdown (`*italic*`, `**bold**`, `` `code` ``, `~~strikethrough~~`, `[links](url)`); highlights are ignored.
- Parsing stops after the marker that contains the cursor row.
- Tags are indented `<name>` rows inside a message; they emit open/close tags and de-indent their contents.
- `<inline>` markers follow the same conversation-container rule. Their children list file URLs (or document display names). If a file URL or relative filename is provided, LLM Chat attempts to open it (requires `openURL` permission) before parsing; relative filenames resolve against the current document's folder, and nested inlines resolve relative to their own documents. Inline resolution follows link attributes first, then visible text, and cycles are errors.

### Outline Config Markers

- `<model>`: first non-empty line under the marker is matched (case-insensitive) against the ordered `models` list in `config.json`. The first match wins; unknown models raise errors. The provider is selected automatically from the matched model (or constrained by `<config>` `provider` if set).
- `<config>`: conversation marker with `key: value` lines (simple scalars). Allowed keys: `model` (exact string), `provider` (from the configured `models` list), `maxTokens` (positive number), `temperature` (0–2), `reasoningEffort` (`none`/`medium`/`high`/`xhigh` for the four settings, or legacy `low` for the provider's low level when available). `maxTokens` and `temperature` apply to API-key providers; Codex app-server does not expose either as a per-turn setting. Unknown keys or invalid values raise errors.
- Multiple markers are merged in document order; later values win. Markers after the cursor row are ignored.
- Fuzzy model matching: `<model>` also supports substring matching (e.g., `sonnet` matches `claude-sonnet-4-5`) and in-order token matching (e.g., `sonnet 4.5` matches `claude-sonnet-4-5`).

### Provider Resolution

- Preferred path: use `<model>` so the extension resolves both model and provider from `config.json`.
- If you use `<config> model: ...`, that value is treated as an exact model string and does **not** auto-derive provider in the extension.
- In that case, if `<config> provider: ...` is omitted, the proxy falls back to heuristics:
  - contains `claude` / `haiku` / `sonnet` / `opus` → `anthropic`
  - contains `gpt` / `o1` → `openai`
  - otherwise → `anthropic`
- For OpenRouter models (for example `deepseek/...`, `google/...`), set `<config> provider: openrouter` (or use `<model>` matching against `config.json`) to avoid misrouting.

## Architecture

```
┌─────────────┐      ┌─────────────┐      ┌─────────────┐
│    Bike     │ poll │   Python    │stream│ Provider API│
│  Extension  │<────>│   Server    │<────>│  or Codex   │
└─────────────┘      └─────────────┘      └─────────────┘
                     localhost:3033
```

The extension parses the document and sends messages to the server. The server:
- Manages API keys for API-key providers (via `llm` CLI or environment variables)
- Handles provider-specific logic (system message handling, etc.)
- Streams responses back to the extension

For `openai-codex`, the server uses the official `codex app-server` stdio JSON-RPC interface. It initializes a connection, validates the configured model with `model/list`, starts an ephemeral read-only thread, injects prior outline messages, starts a turn, and forwards final-answer deltas. Codex authentication and subscription access remain owned by the installed CLI.

The server is intentionally local-only: its configured host must be `127.0.0.1` or `localhost`, and it does not enable browser CORS. It is designed for Bike on the same machine, not as a network service.

Failures appear in Bike's editor status bar. Detailed diagnostics remain available in Bike Logs.

The provider connection is streamed on the server side, while the extension fetches chunks by polling `GET /chunks/{sessionId}`.
This polling design exists because the Bike extension runtime did not expose `ReadableStream` support for incremental HTTP response consumption.

## API (local server)

- **POST** `/chat` — body: `{ messages, model?, maxTokens?, temperature?, provider?, reasoningEffort?, anthropicPromptCaching? }` → `{ sessionId }`
- **GET** `/chunks/{sessionId}` — returns `{ chunks: string[], done: boolean, error: string | null, usage: object | null }`

## Testing

```bash
npm test
```
