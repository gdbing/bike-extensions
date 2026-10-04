#!/usr/bin/env python3
"""
Local streaming proxy for Bike LLM Chat extension.

Run with: python3 server.py
Then trigger the extension with Cmd+Shift+L (LLM Chat: Send)

API keys are retrieved from:
1. Request-provided Bike Keychain key
2. Simon Willison's `llm` CLI tool (llm keys get <provider>)
3. Environment variables (ANTHROPIC_API_KEY, OPENAI_API_KEY, etc.)
"""

import json
import os
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional

from providers import select_provider

# Store active sessions: {session_id: {"chunks": [], "done": False, "error": None}}
sessions = {}
sessions_lock = threading.Lock()

# Cache for API keys
api_key_cache = {}

CONFIG_PATH = Path(__file__).resolve().parent.parent / "config.json"
SUPPORTED_PROVIDERS = {
    "anthropic",
    "claude",
    "openai",
    "openai-codex",
    "openrouter",
}
LOOPBACK_HOSTS = {"127.0.0.1", "localhost"}
MAX_REQUEST_BODY_BYTES = 1_000_000
MESSAGE_ROLES = {"assistant", "system", "user"}


class RequestError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def load_config() -> dict:
    try:
        with CONFIG_PATH.open("r", encoding="utf-8") as handle:
            return json.loads(strip_json_comments(handle.read()))
    except FileNotFoundError as error:
        raise RuntimeError("[Config] config.json not found") from error
    except json.JSONDecodeError as error:
        raise RuntimeError(f"[Config] Failed to parse config.json: {error}") from error


def strip_json_comments(text: str) -> str:
    result = []
    in_string = False
    escaped = False
    index = 0

    while index < len(text):
        char = text[index]
        next_char = text[index + 1] if index + 1 < len(text) else ""

        if in_string:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            index += 1
            continue

        if char == '"':
            in_string = True
            result.append(char)
            index += 1
            continue

        if char == "/" and next_char == "/":
            index += 2
            while index < len(text) and text[index] not in "\r\n":
                index += 1
            continue

        result.append(char)
        index += 1

    return "".join(result)


def _is_non_empty_string(value: object) -> bool:
    return isinstance(value, str) and value.strip() != ""


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_config(config: dict) -> None:
    errors = []
    server_config = config.get("server")
    if not isinstance(server_config, dict):
        errors.append("Missing server configuration")
    else:
        if not _is_non_empty_string(server_config.get("host")):
            errors.append("server.host must be a non-empty string")
        elif server_config.get("host").lower() not in LOOPBACK_HOSTS:
            errors.append("server.host must be a loopback host (127.0.0.1 or localhost)")
        protocol = server_config.get("protocol")
        if not _is_non_empty_string(protocol):
            errors.append("server.protocol must be a non-empty string")
        elif protocol not in ("http", "https"):
            errors.append("server.protocol must be http or https")
        if not _is_number(server_config.get("port")):
            errors.append("server.port must be a number")

    if not _is_number(config.get("pollingIntervalMs")):
        errors.append("pollingIntervalMs must be a number")

    anthropic_prompt_caching = config.get("anthropicPromptCaching")
    if anthropic_prompt_caching is not None and not isinstance(anthropic_prompt_caching, bool):
        errors.append("anthropicPromptCaching must be a boolean")

    request_defaults = config.get("requestDefaults")
    if not isinstance(request_defaults, dict):
        errors.append("Missing requestDefaults configuration")
    else:
        if not _is_non_empty_string(request_defaults.get("model")):
            errors.append("requestDefaults.model must be a non-empty string")
        if not _is_number(request_defaults.get("maxTokens")):
            errors.append("requestDefaults.maxTokens must be a number")
        if request_defaults.get("reasoningEffort", "none") not in ("none", "low", "medium", "high", "xhigh"):
            errors.append("requestDefaults.reasoningEffort is not supported")

    models = config.get("models")
    if not isinstance(models, list) or len(models) == 0:
        errors.append("models must be a non-empty array")
    else:
        model_names = set()
        for index, model in enumerate(models):
            if not isinstance(model, dict):
                errors.append(f"models[{index}] must be an object")
                continue
            name = model.get("name")
            provider = model.get("provider")
            if not _is_non_empty_string(name):
                errors.append(f"models[{index}].name must be a non-empty string")
            elif name in model_names:
                errors.append(f"models[{index}].name must be unique")
            else:
                model_names.add(name)
            if not _is_non_empty_string(provider):
                errors.append(f"models[{index}].provider must be a non-empty string")
            elif provider not in SUPPORTED_PROVIDERS:
                errors.append(f"models[{index}].provider is not supported")

        default_model = (
            request_defaults.get("model")
            if isinstance(request_defaults, dict)
            else None
        )
        if _is_non_empty_string(default_model) and default_model not in model_names:
            errors.append("requestDefaults.model must appear in models")

    if errors:
        message = "\n- ".join(errors)
        raise RuntimeError(f"[Config] Invalid config.json:\n- {message}")


CONFIG = load_config()
validate_config(CONFIG)
SERVER_CONFIG = CONFIG.get("server", {})
REQUEST_DEFAULTS = CONFIG.get("requestDefaults", {})

PORT = int(SERVER_CONFIG["port"])
HOST = SERVER_CONFIG["host"]

# Long-polling and cleanup configuration
LONG_POLL_TIMEOUT_SECONDS = 25
SESSION_TTL_SECONDS = 600
CLEANUP_INTERVAL_SECONDS = 60

# Default model settings
DEFAULT_MODEL = REQUEST_DEFAULTS["model"]
DEFAULT_MAX_TOKENS = REQUEST_DEFAULTS["maxTokens"]
MODEL_PROVIDERS = {
    model["name"].lower(): model["provider"]
    for model in CONFIG.get("models", [])
    if _is_non_empty_string(model.get("name")) and _is_non_empty_string(model.get("provider"))
}


def get_api_key(provider: str) -> Optional[str]:
    """
    Get API key for a provider.

    Tries in order:
    1. Cached value
    2. `llm keys get <provider>` CLI command
    3. Environment variable (e.g., ANTHROPIC_API_KEY)
    """
    # Check cache
    if provider in api_key_cache:
        return api_key_cache[provider]

    # Try llm CLI
    try:
        result = subprocess.run(
            ["llm", "keys", "get", provider],
            capture_output=True,
            text=True,
            check=True
        )
        key = result.stdout.strip()
        if key:
            api_key_cache[provider] = key
            print(f"[Keys] Got {provider} key from llm CLI")
            return key
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass

    # Try environment variable
    env_var = f"{provider.upper()}_API_KEY"
    key = os.environ.get(env_var)
    if key:
        api_key_cache[provider] = key
        print(f"[Keys] Got {provider} key from {env_var}")
        return key

    print(f"[Keys] No API key found for {provider}")
    return None


def get_request_api_key(body: dict) -> Optional[str]:
    key = body.get("apiKey")
    if not isinstance(key, str) or not key.strip():
        return None
    return key.strip()


def normalize_chat_request(body: dict) -> dict:
    raw_messages = body.get("messages")
    if not isinstance(raw_messages, list):
        raise RequestError("messages must be an array")

    messages = []
    for index, raw_message in enumerate(raw_messages):
        if not isinstance(raw_message, dict):
            raise RequestError(f"messages[{index}] must be an object")

        role = raw_message.get("role", "assistant")
        content = raw_message.get("content", "")
        if not isinstance(role, str) or role not in MESSAGE_ROLES:
            raise RequestError(
                f"messages[{index}].role must be assistant, system, or user"
            )
        if not isinstance(content, str):
            raise RequestError(f"messages[{index}].content must be a string")
        if content.strip():
            messages.append({"role": role, "content": content})

    if not messages:
        raise RequestError("No non-empty messages provided.")

    model = body.get("model", DEFAULT_MODEL)
    if not _is_non_empty_string(model):
        raise RequestError("model must be a non-empty string")

    max_tokens = body.get("maxTokens", DEFAULT_MAX_TOKENS)
    if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens <= 0:
        raise RequestError("maxTokens must be a positive integer")

    temperature = body.get("temperature")
    if temperature is not None and not _is_number(temperature):
        raise RequestError("temperature must be a number")

    reasoning_effort = body.get("reasoningEffort", REQUEST_DEFAULTS.get("reasoningEffort", "none"))
    if not isinstance(reasoning_effort, str):
        raise RequestError("reasoningEffort must be a string")
    if reasoning_effort.lower() not in ("none", "low", "medium", "high", "xhigh"):
        raise RequestError("reasoningEffort must be none, low, medium, high, or xhigh")

    provider_name = body.get("provider")
    if provider_name is not None and not _is_non_empty_string(provider_name):
        raise RequestError("provider must be a non-empty string")

    prompt_caching = body.get("anthropicPromptCaching", False)
    if not isinstance(prompt_caching, bool):
        raise RequestError("anthropicPromptCaching must be a boolean")

    api_key = body.get("apiKey")
    if api_key is not None and not isinstance(api_key, str):
        raise RequestError("apiKey must be a string")

    return {
        "messages": messages,
        "model": model.strip(),
        "max_tokens": max_tokens,
        "temperature": float(temperature) if temperature is not None else None,
        "reasoning_effort": reasoning_effort.lower(),
        "provider_name": provider_name.strip() if provider_name is not None else None,
        "anthropic_prompt_caching": prompt_caching,
        "api_key": get_request_api_key(body),
    }


def get_provider_for_model(model: str) -> str:
    """Determine the provider based on the configured model registry."""
    model_lower = model.lower()
    configured_provider = MODEL_PROVIDERS.get(model_lower)
    if configured_provider:
        return configured_provider

    if "claude" in model_lower or "haiku" in model_lower or "sonnet" in model_lower or "opus" in model_lower:
        return "anthropic"
    elif "gpt" in model_lower or "o1" in model_lower:
        return "openai"
    # Default to anthropic
    return "anthropic"


class ProxyHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Quieter logging
        print(f"[Server] {args[0]}")

    def send_json(self, data, status=200):
        encoded = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def read_json_object(self) -> dict:
        if self.headers.get_content_type() != "application/json":
            raise RequestError("Content-Type must be application/json", 415)

        raw_content_length = self.headers.get("Content-Length")
        if raw_content_length is None:
            raise RequestError("Content-Length is required", 411)
        try:
            content_length = int(raw_content_length)
        except ValueError as error:
            raise RequestError("Content-Length must be an integer") from error
        if content_length <= 0:
            raise RequestError("Request body must not be empty")
        if content_length > MAX_REQUEST_BODY_BYTES:
            raise RequestError("Request body is too large", 413)

        try:
            body = json.loads(self.rfile.read(content_length))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RequestError("Request body must be valid JSON") from error
        if not isinstance(body, dict):
            raise RequestError("Request body must be a JSON object")
        return body

    def do_POST(self):
        if self.path == "/chat":
            try:
                request = normalize_chat_request(self.read_json_object())
            except RequestError as error:
                self.send_json({"error": str(error)}, error.status)
                return

            messages = request["messages"]
            model = request["model"]
            max_tokens = request["max_tokens"]
            temperature = request["temperature"]
            reasoning_effort = request["reasoning_effort"]

            # Determine provider and get API key
            provider_name = request["provider_name"] or get_provider_for_model(model)
            provider = select_provider(provider_name)
            if not provider:
                self.send_json({"error": f"No provider registered for {provider_name}"}, 400)
                return

            anthropic_prompt_caching = (
                provider.name == "anthropic"
                and request["anthropic_prompt_caching"] is True
            )

            api_key = request["api_key"]
            if not api_key and provider.requires_api_key:
                api_key = get_api_key(provider.name)

            if provider.requires_api_key and not api_key:
                self.send_json({
                    "error": f"No API key found for {provider.name}. "
                             f"Set it in Bike Settings > Extensions > LLM Chat, "
                             f"with `llm keys set {provider.name}`, or "
                             f"export {provider.name.upper()}_API_KEY"
                }, 400)
                return

            # Create session
            session_id = str(uuid.uuid4())[:8]
            print(f"[Server] New session: {session_id} (model: {model})")
            with sessions_lock:
                # Each session has a condition so /chunks can long-poll for new data.
                sessions[session_id] = {
                    "chunks": [],
                    "done": False,
                    "error": None,
                    "usage": {},
                    "last_access": time.time(),
                    "condition": threading.Condition(sessions_lock)
                }

            # Start streaming in background thread
            thread = threading.Thread(
                target=provider.stream,
                args=(
                    session_id,
                    messages,
                    api_key,
                    model,
                    max_tokens,
                    temperature,
                    reasoning_effort,
                    anthropic_prompt_caching,
                    sessions,
                    sessions_lock,
                )
            )
            thread.daemon = True
            thread.start()

            self.send_json({"sessionId": session_id})
        else:
            self.send_json({"error": "Not found"}, 404)

    def do_GET(self):
        if self.path.startswith("/chunks/"):
            session_id = self.path.split("/")[-1]

            with sessions_lock:
                session = sessions.get(session_id)
                if not session:
                    self.send_json({"error": "Session not found"}, 404)
                    return

                session["last_access"] = time.time()

                # Long-poll for up to the timeout if there is no data yet.
                if not session["chunks"] and not session["done"] and not session["error"]:
                    session["condition"].wait(timeout=LONG_POLL_TIMEOUT_SECONDS)

                # Get and clear chunks
                chunks = session["chunks"]
                session["chunks"] = []
                done = session["done"]
                error = session["error"]
                usage = session.get("usage") or None

                # Clean up completed sessions
                if done:
                    del sessions[session_id]

            self.send_json({
                "chunks": chunks,
                "done": done,
                "error": error,
                "usage": usage
            })
        elif self.path == "/health":
            self.send_json({"status": "ok"})
        else:
            self.send_json({"error": "Not found"}, 404)


if __name__ == "__main__":
    print(f"LLM Chat Server starting on http://{HOST}:{PORT}")
    print("   Press Ctrl+C to stop\n")

    def cleanup_sessions():
        while True:
            time.sleep(CLEANUP_INTERVAL_SECONDS)
            now = time.time()
            with sessions_lock:
                # Drop sessions that have gone idle without polling to avoid leaks.
                stale_ids = [
                    session_id
                    for session_id, session in sessions.items()
                    if now - session.get("last_access", now) > SESSION_TTL_SECONDS
                ]
                for session_id in stale_ids:
                    del sessions[session_id]

    cleanup_thread = threading.Thread(target=cleanup_sessions, daemon=True)
    cleanup_thread.start()

    server = ThreadingHTTPServer((HOST, PORT), ProxyHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped")
