# Bike Extensions

This repository contains independently installable extensions for Bike 2:

- **Inlining** synchronizes linked Bike outlines inline.
- **LLM Chat** uses a Bike outline as an LLM chat transcript.
- **Navigation** adds structural navigation commands and keybindings.

Each directory under `src` is a separate `.bkext` package. The extensions share
the Extension Kit toolchain but can be built, installed, enabled, and released
independently.

## Bike ↔ Markdown converter

The repository also includes a standalone converter for native Bike documents
and ordinary Markdown. Heading depth follows outline indentation, including
Bike 2's `data-indent` attribute. See
[`tools/bike-markdown/README.md`](tools/bike-markdown/README.md) for usage, conversion
rules, examples and limitations.

```sh
npm run convert -- to-md input.bike -o output.md
npm run convert -- to-bike input.md -o output.bike
```

## Inlining

Inlining expands links to other Bike outlines and keeps the inline content
synchronized. See [`src/inlining.bkext/README.md`](src/inlining.bkext/README.md)
for its behavior, commands, and development notes.

## Navigation

Navigation currently adds **Navigation: Select Parent**, which moves the
selection from its active row to that row's parent. It preserves block mode for
a block selection and places the caret at the start of the parent for text-mode
selections. It does nothing when the selected row is already at the outline's
top level.

The default shortcut is `Control-Option-P` in both text and block modes.

## LLM Chat

Bike LLM Chat is an experimental Bike 2 extension for using an outline as an
LLM chat transcript.

The extension is currently being updated for the latest Bike extension API. The
main goal is to preserve the core chat loop while simplifying the implementation
and reconsidering supporting features.

## Project Priorities

1. Maintain core functionality.
2. Update to the latest `@bike-outliner/extension-kit`.
3. Reduce the size and complexity of the codebase.
4. Maintain, update, or improve current supporting features where they still justify their complexity.

These priorities are intentional. Supporting features can be changed, deferred, or removed when that helps preserve the core workflow or simplify the project.

## Core Functionality

Bike LLM Chat turns the current Bike outline context into an LLM conversation.

When the user invokes the chat command, the extension:

1. Finds the active conversation in the current Bike document.
2. Parses outline rows into ordered user, assistant, and system messages.
3. Sends those messages to a configured LLM provider.
4. Streams the provider response back into the outline.
5. Inserts the response as a new assistant message without disrupting the existing document structure.

This is the feature that should remain reliable through API migrations and refactors.

## Supporting Features

Everything outside the core chat loop is supporting functionality. Current examples include:

- `config.json` defaults/proxy bootstrap plus Bike Settings user overrides.
- The local Python proxy server.
- LaunchAgent scripts for the proxy.
- Multiple provider support.
- Model aliases and per-conversation configuration markers.
- Inline document expansion.
- Optional Anthropic prompt caching.
- Marker styling.
- Convenience commands and default keybindings.

These features may still be valuable, but they are not the core contract. They can be redesigned, simplified, or cut if doing so makes the extension easier to keep working with Bike 2.

## Current Architecture

The current implementation has three main pieces:

- A Bike app extension in `src/llm-chat.bkext/app`.
- DOM and style extension code in `src/llm-chat.bkext/dom` and `src/llm-chat.bkext/style`.
- A local Python proxy in `src/llm-chat.bkext/proxy` that talks to provider APIs and streams chunks back to the Bike extension.

Detailed user-facing setup and behavior notes currently live in `src/llm-chat.bkext/README.md`.

## Provider Architecture Direction

Keep the local Python proxy as the provider and streaming boundary for now. The
Bike app extension should continue to own outline parsing, conversation settings,
response insertion, and polling the local proxy. The proxy should continue to own
provider-specific request formatting, provider streaming, and chunk/session
state. Provider API keys should be read from Bike Keychain by the app extension
when configured, then passed to the proxy per request; the proxy keeps developer
fallbacks for `llm` CLI keys and environment variables.

This is a conservative decision based on the current Bike extension API and the
existing implementation:

- The local `@bike-outliner/extension-kit` fetch type exposes `text()` and
  `json()`, but not a `ReadableStream`/response body API for incremental provider
  streaming from the extension.
- The proxy already bridges provider streaming into the extension's polling
  model.
- Bike exposes a Keychain API for provider secrets. Passing those keys to the
  proxy per request keeps the LaunchAgent simple while preserving `llm` CLI and
  environment-variable fallbacks for development/manual runs.
- Provider-specific behavior is non-trivial: Anthropic system prompts and prompt
  caching, OpenAI Responses API shape, OpenRouter routing, SSE parsing, and
  errors all live behind this boundary.

Near-term simplification should tighten this boundary rather than remove it:

- Treat `config.json` as extension defaults plus proxy bootstrap configuration.
- Move user-facing app preferences into Bike settings/defaults incrementally,
  with the app sending resolved request options to the proxy.
- Keep proxy-owned settings focused on host/port, provider registry, and safe
  request fallbacks.
- Do not start a direct-provider rewrite unless a small spike first proves that
  Bike fetch can consume provider streams incrementally and that key storage,
  host permissions, provider request shaping, and error reporting remain simpler
  than the proxy path.

## Development

Install dependencies:

```bash
npm install
```

Run tests:

```bash
npm test
```

Build every extension:

```bash
npm run build
```

Build or install one extension:

```bash
npm run build:inlining
npm run build:navigation
npm run build:install:navigation
npm run build:llm-chat
```
