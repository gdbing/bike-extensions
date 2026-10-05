import json
import os
import queue
import shutil
import subprocess
import tempfile
import threading
import time
from collections import deque
from contextlib import ExitStack
from datetime import datetime, timezone
from typing import Deque, Dict, Iterator, List, Optional, Tuple, Union
from uuid import uuid4
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from claude_compat import history_import_problem


Message = Dict[str, Union[str, List[Dict[str, object]], Dict[str, object]]]

UPSTREAM_TIMEOUT_SECONDS = 120
CODEX_APP_SERVER_TIMEOUT_SECONDS = 300
OPENROUTER_MODEL_CACHE_SECONDS = 3600
openrouter_model_cache: Dict[str, tuple[float, Dict[str, object]]] = {}
openrouter_model_cache_lock = threading.Lock()

EFFORT_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max")


def ranked_effort(requested: str, supported: List[str]) -> str:
    """Map a setting to the model's first four levels, from least to most thinking."""
    if not supported:
        return requested
    ordered = sorted(set(supported), key=EFFORT_ORDER.index)
    slot = {"none": 0, "medium": 1, "high": 2, "xhigh": 3}[requested]
    return ordered[min(slot, len(ordered) - 1)]


def anthropic_requires_thinking(model: str) -> bool:
    model_lower = model.lower()
    return "fable" in model_lower or "mythos" in model_lower


REASONING_BODY_KEYS = ("thinking", "output_config", "reasoning")


def open_upstream_stream(url: str, headers: Dict[str, str], body: Dict[str, object]):
    """Open a streaming request, retrying once without reasoning settings if they are rejected.

    Per-model reasoning levels are best effort. A model that rejects them still
    answers at its default reasoning instead of failing the request.
    """
    try:
        return urlopen(
            Request(url, data=json.dumps(body).encode(), headers=headers),
            timeout=UPSTREAM_TIMEOUT_SECONDS,
        )
    except HTTPError as error:
        fallback = {key: value for key, value in body.items() if key not in REASONING_BODY_KEYS}
        if error.code != 400 or fallback == body:
            raise
        print(f"[Server] {body.get('model')} rejected reasoning settings (HTTP 400); retrying without them")
        error.close()
    return urlopen(
        Request(url, data=json.dumps(fallback).encode(), headers=headers),
        timeout=UPSTREAM_TIMEOUT_SECONDS,
    )


class StreamProtocolError(Exception):
    pass


class CodexAppServerError(Exception):
    pass


class ClaudeCLIError(Exception):
    pass


CLAUDE_CLI_NOT_FOUND = (
    "Claude Code CLI was not found. Install Claude Code, then run `claude` "
    "and sign in with the Claude subscription you want to use."
)


class ClaudeCLIClient:
    """Run one isolated `claude -p` request and expose its JSONL messages."""

    def __init__(
        self,
        command: List[str],
        prompt: str,
        environment: Dict[str, str],
        cwd: str,
    ) -> None:
        try:
            self.process = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                cwd=cwd,
                env=environment,
            )
        except FileNotFoundError as error:
            raise ClaudeCLIError(CLAUDE_CLI_NOT_FOUND) from error

        if self.process.stdin is None or self.process.stdout is None or self.process.stderr is None:
            self.close()
            raise ClaudeCLIError("Could not open stdio pipes for `claude -p`.")

        self._messages: queue.Queue[Optional[str]] = queue.Queue()
        self._stderr: Deque[str] = deque(maxlen=40)
        self._stdout_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()

        try:
            self.process.stdin.write(prompt)
            self.process.stdin.close()
        except (BrokenPipeError, OSError) as error:
            self.close()
            raise ClaudeCLIError(self._exit_message()) from error

    def _read_stdout(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self._messages.put(line)
        self._messages.put(None)

    def _read_stderr(self) -> None:
        assert self.process.stderr is not None
        for line in self.process.stderr:
            self._stderr.append(line.rstrip())

    def read_message(
        self,
        timeout: float = CODEX_APP_SERVER_TIMEOUT_SECONDS,
    ) -> Optional[Dict[str, object]]:
        deadline = time.monotonic() + timeout
        while True:
            try:
                line = self._messages.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty as error:
                raise ClaudeCLIError("Timed out waiting for `claude -p`.") from error
            if line is None:
                return None
            if not line.strip():
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError as error:
                raise ClaudeCLIError("`claude -p` emitted invalid JSON.") from error
            if not isinstance(message, dict):
                raise ClaudeCLIError("`claude -p` emitted a non-object message.")
            return message

    def wait(self, timeout: float = 10) -> int:
        try:
            return self.process.wait(timeout=timeout)
        except subprocess.TimeoutExpired as error:
            raise ClaudeCLIError("`claude -p` did not exit after completing its response.") from error

    def close(self) -> None:
        process = getattr(self, "process", None)
        if process is None or process.poll() is not None:
            return
        try:
            if process.stdin and not process.stdin.closed:
                process.stdin.close()
            process.terminate()
            process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
            process.wait(timeout=2)

    def _exit_message(self) -> str:
        detail = "\n".join(self._stderr).strip()
        message = (
            "`claude -p` exited unexpectedly. Run `claude` and confirm that your "
            "Claude subscription is signed in."
        )
        return f"{message}\n{detail}" if detail else message


class CodexAppServerClient:
    """Small stdio JSON-RPC client for the supported `codex app-server` API."""

    def __init__(self) -> None:
        try:
            self.process = subprocess.Popen(
                ["codex", "app-server", "--stdio"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
        except FileNotFoundError as error:
            raise CodexAppServerError(
                "Codex CLI was not found. Install Codex, then run `codex login` with your ChatGPT account."
            ) from error

        if self.process.stdin is None or self.process.stdout is None or self.process.stderr is None:
            self.close()
            raise CodexAppServerError("Could not open stdio pipes for `codex app-server`.")

        self._messages: queue.Queue[Optional[str]] = queue.Queue()
        self._pending: Deque[Dict[str, object]] = deque()
        self._stderr: Deque[str] = deque(maxlen=20)
        self._next_id = 1
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self._messages.put(line)
        self._messages.put(None)

    def _read_stderr(self) -> None:
        assert self.process.stderr is not None
        for line in self.process.stderr:
            self._stderr.append(line.rstrip())

    def send(self, message: Dict[str, object]) -> None:
        if self.process.poll() is not None:
            raise CodexAppServerError(self._exit_message())
        assert self.process.stdin is not None
        try:
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()
        except (BrokenPipeError, OSError) as error:
            raise CodexAppServerError(self._exit_message()) from error

    def notify(self, method: str, params: Optional[Dict[str, object]] = None) -> None:
        self.send({"method": method, "params": params or {}})

    def request(
        self,
        method: str,
        params: Optional[Dict[str, object]] = None,
        timeout: int = UPSTREAM_TIMEOUT_SECONDS,
    ) -> Dict[str, object]:
        request_id = self._next_id
        self._next_id += 1
        self.send({"method": method, "id": request_id, "params": params or {}})
        deadline = time.monotonic() + timeout

        while True:
            message = self._read_transport_message(max(0.01, deadline - time.monotonic()))
            if message.get("id") != request_id or "method" in message:
                self._pending.append(message)
                continue
            if "error" in message:
                raise CodexAppServerError(self._rpc_error(method, message["error"]))
            result = message.get("result", {})
            if not isinstance(result, dict):
                raise CodexAppServerError(f"`{method}` returned a non-object result.")
            return result

    def read_message(self, timeout: float = CODEX_APP_SERVER_TIMEOUT_SECONDS) -> Dict[str, object]:
        if self._pending:
            return self._pending.popleft()
        return self._read_transport_message(timeout)

    def _read_transport_message(self, timeout: float) -> Dict[str, object]:
        try:
            line = self._messages.get(timeout=timeout)
        except queue.Empty as error:
            raise CodexAppServerError("Timed out waiting for `codex app-server`.") from error
        if line is None:
            raise CodexAppServerError(self._exit_message())
        try:
            message = json.loads(line)
        except json.JSONDecodeError as error:
            raise CodexAppServerError("`codex app-server` emitted invalid JSON.") from error
        if not isinstance(message, dict):
            raise CodexAppServerError("`codex app-server` emitted a non-object message.")
        return message

    def respond(self, request_id: object, result: Dict[str, object]) -> None:
        self.send({"id": request_id, "result": result})

    def respond_error(self, request_id: object, code: int, message: str) -> None:
        self.send({"id": request_id, "error": {"code": code, "message": message}})

    def close(self) -> None:
        process = getattr(self, "process", None)
        if process is None or process.poll() is not None:
            return
        try:
            if process.stdin:
                process.stdin.close()
            process.terminate()
            process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
            process.wait(timeout=2)

    def _exit_message(self) -> str:
        detail = "\n".join(self._stderr).strip()
        message = "`codex app-server` exited unexpectedly. Run `codex login` and try again."
        return f"{message}\n{detail}" if detail else message

    @staticmethod
    def _rpc_error(method: str, error: object) -> str:
        if isinstance(error, dict):
            message = error.get("message")
            code = error.get("code")
            if isinstance(message, str):
                if code == -32601:
                    return f"`{method}` is not supported by this Codex CLI. Update Codex and try again."
                return f"`{method}` failed ({code}): {message}" if code is not None else message
        return f"`{method}` failed: {error}"


def touch_session(sessions, session_id: str, sessions_lock, update_fn=None) -> None:
    # Normalize session updates so long-polling clients are notified consistently.
    with sessions_lock:
        session = sessions.get(session_id)
        if not session:
            return
        if update_fn:
            update_fn(session)
        session["last_access"] = time.time()
        session["condition"].notify_all()


def set_session_value(sessions, session_id: str, sessions_lock, key: str, value) -> None:
    def update(session):
        session[key] = value

    touch_session(sessions, session_id, sessions_lock, update)


def update_session_usage(sessions, session_id: str, sessions_lock, usage) -> None:
    if not isinstance(usage, dict):
        return

    def update(session):
        current_usage = session.setdefault("usage", {})
        if isinstance(current_usage, dict):
            current_usage.update(usage)
        else:
            session["usage"] = dict(usage)

    touch_session(sessions, session_id, sessions_lock, update)


def set_session_error(sessions, session_id: str, sessions_lock, message: str) -> None:
    def update(session):
        session["error"] = message
        session["done"] = True

    touch_session(sessions, session_id, sessions_lock, update)


class OutlineResponseWriter:
    """Write provider output in the row-oriented format consumed by Bike."""

    def __init__(self, sessions, session_id: str, sessions_lock) -> None:
        self.sessions = sessions
        self.session_id = session_id
        self.sessions_lock = sessions_lock
        self.reasoning_open = False
        self.reasoning_line_start = True
        self.has_output = False
        self.output_ends_newline = False

    def _append(self, text: str) -> None:
        if not text:
            return

        def add_chunk(session):
            session["chunks"].append(text)

        touch_session(
            self.sessions,
            self.session_id,
            self.sessions_lock,
            add_chunk,
        )
        self.has_output = True
        self.output_ends_newline = text.endswith("\n")

    def add_reasoning(self, text: str) -> None:
        if not text:
            return
        if not self.reasoning_open:
            prefix = "" if not self.has_output or self.output_ends_newline else "\n"
            self._append(prefix + "<reasoning>\n")
            self.reasoning_open = True
            self.reasoning_line_start = True

        formatted = ""
        for character in text:
            if self.reasoning_line_start:
                formatted += "\t"
                self.reasoning_line_start = False
            formatted += character
            if character == "\n":
                self.reasoning_line_start = True
        self._append(formatted)

    def start_reasoning_part(self) -> None:
        if self.reasoning_open and not self.reasoning_line_start:
            self._append("\n")
            self.reasoning_line_start = True

    def add_answer(self, text: str) -> None:
        if not text:
            return
        if self.reasoning_open:
            if not self.reasoning_line_start:
                self._append("\n")
            self.reasoning_open = False
        self._append(text)


def iter_sse_events(response) -> Iterator[Optional[Dict[str, object]]]:
    data_lines: List[str] = []

    def parse_event() -> Optional[Dict[str, object]]:
        data = "\n".join(data_lines)
        data_lines.clear()
        if data == "[DONE]":
            return None
        try:
            event = json.loads(data)
        except json.JSONDecodeError as error:
            raise StreamProtocolError("Provider stream contained invalid JSON") from error
        if not isinstance(event, dict):
            raise StreamProtocolError("Provider stream event must be a JSON object")
        return event

    for raw_line in response:
        try:
            line = raw_line.decode("utf-8") if isinstance(raw_line, bytes) else str(raw_line)
        except UnicodeDecodeError as error:
            raise StreamProtocolError("Provider stream was not valid UTF-8") from error

        line = line.rstrip("\r\n")
        if line == "":
            if data_lines:
                yield parse_event()
            continue
        if line.startswith(":"):
            continue
        if line.startswith("data:"):
            value = line[5:]
            if value.startswith(" "):
                value = value[1:]
            data_lines.append(value)

    if data_lines:
        yield parse_event()


def event_error_message(event: Dict[str, object], fallback: str) -> str:
    response = event.get("response")
    response_error = response.get("error") if isinstance(response, dict) else None
    error = event.get("error") or response_error

    message = event.get("message")
    code = event.get("code")
    if isinstance(error, dict):
        message = error.get("message") or message
        code = error.get("code") or error.get("type") or code
    elif isinstance(error, str):
        message = error

    error_type = event.get("error_type")
    label = error_type if isinstance(error_type, str) else code
    if isinstance(message, str) and message:
        return f"{message} ({label})" if isinstance(label, str) and label else message
    if isinstance(label, str) and label:
        return f"{fallback} ({label})"
    return fallback


def incomplete_response_message(event: Dict[str, object]) -> str:
    response = event.get("response")
    details = response.get("incomplete_details") if isinstance(response, dict) else None
    reason = details.get("reason") if isinstance(details, dict) else None
    if isinstance(reason, str) and reason:
        return f"Provider response was incomplete ({reason})"
    return "Provider response was incomplete"


def merge_assistant_runs(conversation: List[Message]) -> List[Message]:
    merged: List[Message] = []
    for message in conversation:
        role = message.get("role", "").strip()
        content = (message.get("content") or "").strip()
        if not content:
            continue

        if (
            merged
            and role == "assistant"
            and merged[-1].get("role") == "assistant"
        ):
            merged[-1]["content"] = (merged[-1]["content"].rstrip("\n") + "\n" + content)
        else:
            merged.append({"role": role, "content": content})
    return merged


def merge_same_role_runs(conversation: List[Message]) -> List[Message]:
    merged: List[Message] = []
    for message in conversation:
        role = message.get("role", "").strip()
        content = (message.get("content") or "").strip()
        if not content:
            continue

        if merged and role and role == merged[-1].get("role"):
            merged[-1]["content"] = (merged[-1]["content"].rstrip("\n") + "\n" + content)
        else:
            merged.append({"role": role, "content": content})
    return merged


class Provider:
    """Abstract provider contract."""

    name: str = ""
    requires_api_key: bool = True

    def prepare_messages(self, messages: List[Message]) -> Dict[str, Union[str, List[Message]]]:
        raise NotImplementedError

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        api_key: Optional[str],
        model: str,
        max_tokens: int,
        reasoning_effort: Optional[str],
        anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        raise NotImplementedError


class AnthropicProvider(Provider):
    name = "anthropic"

    def prepare_messages(self, messages: List[Message]) -> Dict[str, Union[str, List[Message]]]:
        # Keep only last system prompt
        system_messages = [m for m in messages if m.get("role") == "system"]
        system_prompt = system_messages[-1].get("content", "").strip() if system_messages else ""

        # Non-system conversation with Anthropic-specific assistant merging
        conversation = [m for m in messages if m.get("role") != "system"]
        merged_conversation = merge_assistant_runs(conversation)
        return {"system": system_prompt, "conversation": merged_conversation}

    def _build_body(
        self,
        messages: List[Message],
        model: str,
        max_tokens: int,
        prompt_caching: bool,
        reasoning_effort: str = "none",
    ) -> Dict[str, object]:
        prepared = self.prepare_messages(messages)
        system_prompt = prepared["system"]
        conversation = prepared["conversation"]

        body: Dict[str, object] = {
            "model": model,
            "messages": [
                {"role": message["role"], "content": message["content"]}
                for message in conversation
            ],
            "stream": True,
            "max_tokens": max_tokens,
        }
        if system_prompt:
            body["system"] = system_prompt
        if prompt_caching:
            body["cache_control"] = {"type": "ephemeral", "ttl": "1h"}

        model_lower = model.lower()
        is_v5 = "-5" in model_lower and "-4-5" not in model_lower
        is_new = is_v5 or any(version in model_lower for version in ("-4-6", "-4-7", "-4-8", "mythos"))
        mandatory = anthropic_requires_thinking(model)
        if reasoning_effort == "none":
            if mandatory:
                body["thinking"] = {"type": "adaptive"}
                body["output_config"] = {"effort": "low"}
            elif is_v5:
                body["thinking"] = {"type": "disabled"}
        elif is_new:
            body["thinking"] = {"type": "adaptive"}
            levels = ["low", "medium", "high", "xhigh"]
            if "-4-6" in model_lower:
                levels = ["low", "medium", "high", "max"]
            if mandatory:
                body["output_config"] = {"effort": ranked_effort(reasoning_effort, levels)}
            else:
                body["output_config"] = {"effort": ranked_effort(reasoning_effort, ["none", *levels])}
        elif max_tokens > 1024:
            # Older models take a token budget, which must be at least 1024 and below
            # max_tokens. With less room than that, answer without thinking.
            fractions = {"medium": 0.25, "high": 0.4, "xhigh": 0.6}
            budget = max(1024, min(max_tokens - 1, int(max_tokens * fractions[reasoning_effort])))
            body["thinking"] = {"type": "enabled", "budget_tokens": budget}
        if body.get("thinking", {}).get("type") in ("enabled", "adaptive"):
            body["thinking"]["display"] = "summarized"
        return body

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        api_key: str,
        model: str,
        max_tokens: int,
        reasoning_effort: Optional[str],
        anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        writer = OutlineResponseWriter(sessions, session_id, sessions_lock)

        try:
            body = self._build_body(
                messages,
                model,
                max_tokens,
                anthropic_prompt_caching,
                reasoning_effort or "none",
            )
            headers = {
                "Content-Type": "application/json",
                "anthropic-version": "2023-06-01",
                "x-api-key": api_key
            }
            with open_upstream_stream("https://api.anthropic.com/v1/messages", headers, body) as response:
                for event in iter_sse_events(response):
                    if event is None:
                        set_session_value(sessions, session_id, sessions_lock, "done", True)
                        return

                    event_type = event.get("type")
                    if event_type == "message_start":
                        message = event.get("message")
                        if isinstance(message, dict):
                            update_session_usage(
                                sessions,
                                session_id,
                                sessions_lock,
                                message.get("usage"),
                            )
                    elif event_type == "content_block_delta":
                        delta = event.get("delta")
                        if isinstance(delta, dict) and delta.get("type") in ("text_delta", "thinking_delta"):
                            key = "thinking" if delta.get("type") == "thinking_delta" else "text"
                            text = delta.get(key)
                            if not isinstance(text, str):
                                raise StreamProtocolError(f"Anthropic {key} delta must be a string")
                            if delta.get("type") == "thinking_delta":
                                writer.add_reasoning(text)
                            else:
                                writer.add_answer(text)
                    elif event_type == "message_delta":
                        update_session_usage(
                            sessions,
                            session_id,
                            sessions_lock,
                            event.get("usage"),
                        )
                    elif event_type == "error":
                        set_session_error(
                            sessions,
                            session_id,
                            sessions_lock,
                            event_error_message(event, "Anthropic stream error"),
                        )
                        return
                    elif event_type == "message_stop":
                        set_session_value(sessions, session_id, sessions_lock, "done", True)
                        return

                raise StreamProtocolError(
                    "Anthropic stream ended before a message_stop event"
                )

        except HTTPError as e:
            error_body = e.read().decode("utf-8")
            set_session_value(
                sessions,
                session_id,
                sessions_lock,
                "error",
                f"API error ({e.code}): {error_body}"
            )
        except Exception as e:
            set_session_value(sessions, session_id, sessions_lock, "error", str(e))
        finally:
            set_session_value(sessions, session_id, sessions_lock, "done", True)


class ClaudeCLICompatibility:
    """Check history import once per installed `claude` build, before first use."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._verified_build: Optional[Tuple[str, int, int]] = None

    @staticmethod
    def _installed_build() -> Tuple[str, int, int]:
        executable = shutil.which("claude")
        if executable is None:
            raise ClaudeCLIError(CLAUDE_CLI_NOT_FOUND)
        path = os.path.realpath(executable)
        status = os.stat(path)
        return path, status.st_mtime_ns, status.st_size

    def ensure(self, provider: "ClaudeSubscriptionProvider") -> None:
        build = self._installed_build()
        with self._lock:
            if build == self._verified_build:
                return
            try:
                problem = history_import_problem(provider)
            except (OSError, subprocess.SubprocessError) as error:
                problem = str(error)
            if problem:
                raise ClaudeCLIError(
                    f"Claude Code at {build[0]} failed LLM Chat's history import check: {problem}. "
                    "Requests are blocked so outline history is not silently dropped."
                )
            self._verified_build = build


claude_cli_compatibility = ClaudeCLICompatibility()


class ClaudeSubscriptionProvider(Provider):
    name = "claude"
    requires_api_key = False

    # Anything here can select API billing, another backend, or remap model aliases.
    # Prefixes keep newly added CLI variables covered; CLAUDE_CODE_OAUTH_TOKEN is
    # subscription auth and is kept.
    _STRIPPED_ENVIRONMENT_PREFIXES = ("ANTHROPIC_", "CLAUDE_CODE_USE_")
    _STRIPPED_ENVIRONMENT_KEYS = ("AWS_BEARER_TOKEN_BEDROCK",)

    def prepare_messages(self, messages: List[Message]) -> Dict[str, Union[str, List[Message]]]:
        for message in messages:
            if message.get("role") not in ("system", "user", "assistant"):
                raise ClaudeCLIError("Claude subscription supports only system, user, and assistant messages.")
            if not isinstance(message.get("content"), str):
                raise ClaudeCLIError("Claude subscription currently supports only text messages.")
        prepared = AnthropicProvider().prepare_messages(messages)
        conversation = prepared["conversation"]
        if not conversation:
            raise ClaudeCLIError("No conversation messages were provided to Claude.")
        if conversation[-1]["role"] != "user":
            raise ClaudeCLIError(
                "Claude subscription requires a final user message; assistant prefilling is not supported."
            )
        return prepared

    @staticmethod
    def _system_prompt(user_prompt: str) -> str:
        # An empty CLI system prompt would enable Claude Code's default coding prompt.
        return user_prompt.strip() or "You are a helpful assistant."

    @staticmethod
    def _effort(model: str, reasoning_effort: Optional[str]) -> str:
        """Rank the setting against Claude Code's levels; "none" turns thinking off."""
        levels = ["low", "medium", "high", "xhigh", "max"]
        if not anthropic_requires_thinking(model):
            levels.insert(0, "none")
        return ranked_effort(reasoning_effort or "none", levels)

    @staticmethod
    def _cli_prompt(prompt: str) -> str:
        # The CLI answers a leading slash command itself without calling the model.
        return f" {prompt}" if prompt.startswith("/") else prompt

    @staticmethod
    def _write_history(history: List[Message], model: str, cwd: str) -> Optional[str]:
        """Import outline turns through Claude's internal JSONL resume format.

        This compatibility boundary is checked per CLI build by claude_compat.
        Never fall back to flattening history into a user prompt if resume fails.
        """
        if not history:
            return None
        session_id = str(uuid4())
        transcript_path = os.path.join(cwd, f"{session_id}.jsonl")
        parent_uuid = None
        timestamp = datetime.now(timezone.utc).isoformat()
        with open(transcript_path, "x", encoding="utf-8") as transcript:
            for turn in history:
                message_uuid = str(uuid4())
                role = turn["role"]
                message = {"role": role, "content": [{"type": "text", "text": turn["content"]}]}
                if role == "assistant":
                    message.update({
                        "id": f"msg_{uuid4().hex}", "type": "message", "model": model,
                        "stop_reason": "end_turn", "stop_sequence": None,
                        "usage": {"input_tokens": 0, "output_tokens": 0},
                    })
                entry = {
                    "type": role, "message": message, "uuid": message_uuid,
                    "parentUuid": parent_uuid, "sessionId": session_id, "cwd": cwd,
                    "timestamp": timestamp, "isSidechain": False, "userType": "external",
                }
                transcript.write(json.dumps(entry, ensure_ascii=False) + "\n")
                parent_uuid = message_uuid
        return transcript_path

    @classmethod
    def _environment(
        cls,
        max_tokens: int,
        reasoning_effort: Optional[str],
        base: Optional[Dict[str, str]] = None,
    ) -> Dict[str, str]:
        environment = dict(os.environ if base is None else base)
        for key in list(environment):
            if key.startswith(cls._STRIPPED_ENVIRONMENT_PREFIXES) or key in cls._STRIPPED_ENVIRONMENT_KEYS:
                del environment[key]

        environment.update({
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS": str(max_tokens),
            "CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1",
            "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
            "CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS": "1",
            "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1",
            "CLAUDE_CODE_DISABLE_CRON": "1",
            "CLAUDE_CODE_SKIP_PROMPT_HISTORY": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            "DISABLE_AUTOUPDATER": "1",
            "DISABLE_AUTO_COMPACT": "1",
        })
        environment.pop("CLAUDE_CODE_EFFORT_LEVEL", None)
        environment.pop("MAX_THINKING_TOKENS", None)
        environment.pop("CLAUDE_CODE_DISABLE_THINKING", None)
        if reasoning_effort == "none":
            environment["MAX_THINKING_TOKENS"] = "0"
            environment["CLAUDE_CODE_DISABLE_THINKING"] = "1"
        elif reasoning_effort:
            environment["CLAUDE_CODE_EFFORT_LEVEL"] = reasoning_effort
        return environment

    @staticmethod
    def _command(model: str, system_prompt: str, transcript_path: Optional[str] = None) -> List[str]:
        command = [
            "claude",
            "-p",
            "--output-format", "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--input-format", "text",
            "--model", model,
            "--tools", "",
            "--permission-mode", "dontAsk",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--setting-sources", "",
            "--disable-slash-commands",
            "--no-chrome",
            "--safe-mode",
            "--system-prompt", system_prompt,
        ]
        if transcript_path is not None:
            command.extend(["--resume", transcript_path])
        return command

    @staticmethod
    def _result_error(event: Dict[str, object]) -> str:
        errors = event.get("errors")
        if isinstance(errors, list):
            messages = [message for message in errors if isinstance(message, str) and message]
            if messages:
                return "\n".join(messages)
        error = event.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            if isinstance(message, str) and message:
                return message
        if isinstance(error, str) and error:
            return error
        result = event.get("result")
        if isinstance(result, str) and result:
            return result
        subtype = event.get("subtype")
        if isinstance(subtype, str) and subtype:
            return f"Claude request failed ({subtype})."
        return "Claude request failed."

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        _api_key: Optional[str],
        model: str,
        max_tokens: int,
        reasoning_effort: Optional[str],
        _anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        client: Optional[ClaudeCLIClient] = None
        try:
            prepared = self.prepare_messages(messages)
            user_system_prompt = prepared["system"]
            conversation = prepared["conversation"]
            assert isinstance(user_system_prompt, str)
            assert isinstance(conversation, list)

            claude_cli_compatibility.ensure(self)
            system_prompt = self._system_prompt(user_system_prompt)
            prompt = conversation[-1]["content"]
            assert isinstance(prompt, str)
            environment = self._environment(max_tokens, self._effort(model, reasoning_effort))
            writer = OutlineResponseWriter(sessions, session_id, sessions_lock)
            streamed_answer = False
            saw_result = False

            with tempfile.TemporaryDirectory(prefix="bike-llm-chat-claude-") as cwd, ExitStack() as cleanup:
                transcript_path = self._write_history(conversation[:-1], model, cwd)
                client = ClaudeCLIClient(
                    self._command(model, system_prompt, transcript_path),
                    self._cli_prompt(prompt),
                    environment,
                    cwd,
                )
                cleanup.callback(client.close)
                while True:
                    event = client.read_message()
                    if event is None:
                        break

                    event_type = event.get("type")
                    if event_type == "stream_event":
                        stream_event = event.get("event")
                        if not isinstance(stream_event, dict):
                            continue
                        if stream_event.get("type") != "content_block_delta":
                            continue
                        delta = stream_event.get("delta")
                        if not isinstance(delta, dict):
                            continue
                        delta_type = delta.get("type")
                        if delta_type == "text_delta":
                            text = delta.get("text")
                            if not isinstance(text, str):
                                raise ClaudeCLIError("Claude text delta must be a string.")
                            writer.add_answer(text)
                            streamed_answer = streamed_answer or bool(text)
                        elif delta_type == "thinking_delta":
                            thinking = delta.get("thinking")
                            if not isinstance(thinking, str):
                                raise ClaudeCLIError("Claude thinking delta must be a string.")
                            writer.add_reasoning(thinking)
                    elif event_type == "result":
                        saw_result = True
                        usage = event.get("usage")
                        update_session_usage(sessions, session_id, sessions_lock, usage)
                        subtype = event.get("subtype")
                        if event.get("is_error") is True or (
                            isinstance(subtype, str) and subtype != "success"
                        ):
                            raise ClaudeCLIError(self._result_error(event))
                        if not streamed_answer:
                            result = event.get("result")
                            if isinstance(result, str):
                                writer.add_answer(result)
                        break

                return_code = client.wait()
                if return_code != 0:
                    raise ClaudeCLIError(client._exit_message())
                if not saw_result:
                    raise ClaudeCLIError("Claude stream ended before a result event.")

            set_session_value(sessions, session_id, sessions_lock, "done", True)
        except Exception as error:
            set_session_error(sessions, session_id, sessions_lock, str(error))
        finally:
            if client is not None:
                client.close()
            set_session_value(sessions, session_id, sessions_lock, "done", True)


class OpenAIProvider(Provider):
    name = "openai"
    responses_url = "https://api.openai.com/v1/responses"

    def prepare_messages(self, messages: List[Message]) -> Dict[str, Union[str, List[Message]]]:
        # Responses API prefers instructions + alternating user/assistant turns.
        system_messages = [m for m in messages if m.get("role") == "system"]
        system_prompt = system_messages[-1].get("content", "").strip() if system_messages else ""

        conversation = [m for m in messages if m.get("role") != "system"]
        merged_conversation = merge_same_role_runs(conversation)

        return {"instructions": system_prompt, "conversation": merged_conversation}

    def _build_body(
        self,
        messages: List[Message],
        model: str,
        max_tokens: int,
        reasoning_effort: Optional[str],
        reasoning_metadata: Optional[Dict[str, object]] = None,
    ) -> Dict[str, object]:
        prepared = self.prepare_messages(messages)
        conversation = prepared["conversation"]
        instructions = prepared["instructions"]

        body: Dict[str, object] = {
            "model": model,
            "input": conversation,
            "stream": True,
        }
        if max_tokens:
            body["max_output_tokens"] = max_tokens
        if reasoning_effort:
            supported = ["none", "low", "medium", "high", "xhigh"]
            if model.startswith("gpt-5-mini"):
                supported = ["minimal", "low", "medium", "high"]
            elif model.startswith("gpt-6-astra"):
                supported = ["low", "medium", "high", "xhigh"]
            resolved_effort = ranked_effort(reasoning_effort, supported)
            body["reasoning"] = {"effort": resolved_effort}
            if resolved_effort != "none":
                body["reasoning"]["summary"] = "auto"
        if instructions:
            body["instructions"] = instructions
        return body

    def _headers(self, api_key: Optional[str]) -> Dict[str, str]:
        if not api_key:
            raise ValueError("Missing API key")
        return {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        }

    def _reasoning_metadata(self, _model: str, _api_key: Optional[str]) -> Optional[Dict[str, object]]:
        return None

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        api_key: Optional[str],
        model: str,
        max_tokens: int,
        reasoning_effort: Optional[str],
        _anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        try:
            body = self._build_body(
                messages, model, max_tokens, reasoning_effort,
                self._reasoning_metadata(model, api_key),
            )
            with open_upstream_stream(self.responses_url, self._headers(api_key), body) as response:
                writer = OutlineResponseWriter(sessions, session_id, sessions_lock)
                streamed_reasoning_item_ids = set()
                for event in iter_sse_events(response):
                    if event is None:
                        set_session_value(sessions, session_id, sessions_lock, "done", True)
                        return

                    event_type = event.get("type")
                    if event_type in (
                        "response.output_text.delta",
                        "response.content_part.delta",
                    ):
                        text = event.get("delta")
                        if not isinstance(text, str):
                            raise StreamProtocolError("Response text delta must be a string")
                        writer.add_answer(text)
                    elif event_type in (
                        "response.reasoning_summary_text.delta",
                        "response.reasoning_text.delta",
                        "response.reasoning.delta",
                    ):
                        text = event.get("delta")
                        if not isinstance(text, str):
                            raise StreamProtocolError("Response reasoning delta must be a string")
                        item_id = event.get("item_id")
                        streamed_reasoning_item_ids.add(item_id if isinstance(item_id, str) else "*")
                        writer.add_reasoning(text)
                    elif event_type == "response.reasoning_summary_part.added":
                        writer.start_reasoning_part()
                    elif event_type in (
                        "response.reasoning_summary_text.done",
                        "response.reasoning_text.done",
                        "response.reasoning.done",
                    ):
                        item_id = event.get("item_id")
                        item_key = item_id if isinstance(item_id, str) else None
                        if "*" not in streamed_reasoning_item_ids and item_key not in streamed_reasoning_item_ids:
                            text = event.get("text") or event.get("reasoning")
                            if isinstance(text, str):
                                writer.add_reasoning(text)
                    elif event_type == "response.output_item.done":
                        item = event.get("item")
                        if isinstance(item, dict) and item.get("type") == "reasoning":
                            item_id = item.get("id")
                            item_key = item_id if isinstance(item_id, str) else None
                            if "*" in streamed_reasoning_item_ids or item_key in streamed_reasoning_item_ids:
                                continue
                            parts = []
                            for key in ("summary", "content"):
                                values = item.get(key)
                                if not isinstance(values, list):
                                    continue
                                for value in values:
                                    text = value.get("text") if isinstance(value, dict) else value
                                    if isinstance(text, str) and text:
                                        parts.append(text)
                            if parts:
                                writer.add_reasoning("\n".join(parts))
                    elif event_type in ("error", "response.error", "response.failed"):
                        set_session_error(
                            sessions,
                            session_id,
                            sessions_lock,
                            event_error_message(event, "Provider stream error"),
                        )
                        return
                    elif event_type == "response.incomplete":
                        set_session_error(
                            sessions,
                            session_id,
                            sessions_lock,
                            incomplete_response_message(event),
                        )
                        return
                    elif event_type in ("response.completed", "response.done"):
                        response_data = event.get("response")
                        if isinstance(response_data, dict):
                            if response_data.get("error"):
                                set_session_error(
                                    sessions,
                                    session_id,
                                    sessions_lock,
                                    event_error_message(event, "Provider response failed"),
                                )
                                return
                            status = response_data.get("status")
                            if status == "incomplete":
                                set_session_error(
                                    sessions,
                                    session_id,
                                    sessions_lock,
                                    incomplete_response_message(event),
                                )
                                return
                            if status == "failed":
                                set_session_error(
                                    sessions,
                                    session_id,
                                    sessions_lock,
                                    event_error_message(event, "Provider response failed"),
                                )
                                return
                            update_session_usage(
                                sessions,
                                session_id,
                                sessions_lock,
                                response_data.get("usage"),
                            )
                        set_session_value(sessions, session_id, sessions_lock, "done", True)
                        return

                raise StreamProtocolError(
                    "Provider stream ended before a completion event"
                )
        except HTTPError as e:
            error_body = e.read().decode("utf-8")
            set_session_value(
                sessions,
                session_id,
                sessions_lock,
                "error",
                f"API error ({e.code}): {error_body}"
            )
        except Exception as e:
            set_session_value(sessions, session_id, sessions_lock, "error", str(e))
        finally:
            set_session_value(sessions, session_id, sessions_lock, "done", True)


class OpenRouterProvider(OpenAIProvider):
    name = "openrouter"
    responses_url = "https://openrouter.ai/api/v1/responses"

    def _reasoning_metadata(self, model: str, api_key: Optional[str]) -> Optional[Dict[str, object]]:
        with openrouter_model_cache_lock:
            cached = openrouter_model_cache.get(model)
            if cached and time.monotonic() - cached[0] < OPENROUTER_MODEL_CACHE_SECONDS:
                return cached[1]
        if not api_key:
            return None
        try:
            request = Request(
                f"https://openrouter.ai/api/v1/model/{quote(model, safe='/')}",
                headers={"Authorization": f"Bearer {api_key}"},
            )
            with urlopen(request, timeout=5) as response:
                payload = json.load(response)
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, dict):
                return None
            with openrouter_model_cache_lock:
                openrouter_model_cache[model] = (time.monotonic(), data)
            return data
        except (HTTPError, OSError, ValueError) as error:
            print(f"[OpenRouter] Could not load reasoning capabilities for {model}: {error}")
            return None

    def _build_body(
        self,
        messages: List[Message],
        model: str,
        max_tokens: int,
        reasoning_effort: Optional[str],
        reasoning_metadata: Optional[Dict[str, object]] = None,
    ) -> Dict[str, object]:
        body = super()._build_body(messages, model, max_tokens, None)
        parameters = reasoning_metadata.get("supported_parameters") if reasoning_metadata else None
        if isinstance(parameters, list) and not {"reasoning", "reasoning_effort"}.intersection(parameters):
            return body
        reasoning = reasoning_metadata.get("reasoning") if reasoning_metadata else None
        capabilities = reasoning if isinstance(reasoning, dict) else {}
        supported = capabilities.get("supported_efforts")
        levels = [level for level in supported if level in EFFORT_ORDER] if isinstance(supported, list) else None
        if reasoning_effort == "none":
            if capabilities.get("mandatory") is True:
                body["reasoning"] = {"effort": ranked_effort("none", levels)} if levels else {"enabled": True}
            else:
                body["reasoning"] = {"enabled": False}
        elif reasoning_effort:
            known_levels = {
                "deepseek/deepseek-v4-pro": ["high", "xhigh"],
                "deepseek/deepseek-v4-flash": ["high", "xhigh"],
                "moonshotai/kimi-k3": ["low", "high", "max"],
                "x-ai/grok-4.3": ["none", "low", "medium", "high"],
                "x-ai/grok-4.6": ["none", "low", "medium", "high", "xhigh"],
            }
            levels = levels or known_levels.get(model)
            if model == "nousresearch/hermes-4-405b" and not levels:
                body["reasoning"] = {"enabled": True}
            else:
                if levels and capabilities.get("mandatory") is not True and "none" not in levels:
                    levels = ["none", *levels]
                body["reasoning"] = {
                    "effort": ranked_effort(reasoning_effort, levels) if levels else reasoning_effort
                }
        reasoning_config = body.get("reasoning")
        if isinstance(reasoning_config, dict) and reasoning_config.get("enabled") is not False:
            reasoning_config["summary"] = "auto"
        return body


class OpenAICodexProvider(Provider):
    name = "openai-codex"
    requires_api_key = False

    def prepare_messages(self, messages: List[Message]) -> Dict[str, Union[str, List[Message]]]:
        system_messages = [message for message in messages if message.get("role") == "system"]
        system_prompt = system_messages[-1].get("content", "").strip() if system_messages else ""
        conversation = merge_same_role_runs(
            [message for message in messages if message.get("role") != "system"]
        )
        return {"instructions": system_prompt, "conversation": conversation}

    @staticmethod
    def _history_items(conversation: List[Message]) -> List[Dict[str, object]]:
        items = []
        for message in conversation:
            role = message.get("role")
            content = message.get("content")
            if role not in ("user", "assistant") or not isinstance(content, str) or not content:
                continue
            content_type = "input_text" if role == "user" else "output_text"
            items.append({
                "type": "message",
                "role": role,
                "content": [{"type": content_type, "text": content}],
            })
        return items

    @staticmethod
    def _usage_from_event(params: object) -> Optional[Dict[str, int]]:
        if not isinstance(params, dict):
            return None
        token_usage = params.get("tokenUsage")
        last = token_usage.get("last") if isinstance(token_usage, dict) else None
        if not isinstance(last, dict):
            return None
        mapping = {
            "inputTokens": "input_tokens",
            "cachedInputTokens": "cached_input_tokens",
            "outputTokens": "output_tokens",
            "reasoningOutputTokens": "reasoning_output_tokens",
            "totalTokens": "total_tokens",
        }
        return {
            target: value
            for source, target in mapping.items()
            if isinstance((value := last.get(source)), int)
        }

    @staticmethod
    def _turn_error(params: object) -> str:
        if not isinstance(params, dict):
            return "Codex turn failed"
        turn = params.get("turn")
        error = turn.get("error") if isinstance(turn, dict) else None
        message = error.get("message") if isinstance(error, dict) else None
        return message if isinstance(message, str) and message else "Codex turn failed"

    @staticmethod
    def _decline_server_request(client: CodexAppServerClient, message: Dict[str, object]) -> None:
        method = message.get("method")
        request_id = message.get("id")
        if request_id is None or not isinstance(method, str):
            return
        if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
            client.respond(request_id, {"decision": "decline"})
        elif method in ("execCommandApproval", "applyPatchApproval"):
            client.respond(request_id, {"decision": "abort"})
        elif method == "item/permissions/requestApproval":
            client.respond(request_id, {"permissions": {}})
        elif method == "item/tool/requestUserInput":
            client.respond(request_id, {"answers": {}})
        elif method == "mcpServer/elicitation/request":
            client.respond(request_id, {"action": "decline", "content": None})
        elif method == "item/tool/call":
            client.respond(request_id, {"contentItems": [], "success": False})
        else:
            client.respond_error(request_id, -32601, f"Unsupported server request: {method}")

    @staticmethod
    def _ensure_model_available(client: CodexAppServerClient, model: str) -> Dict[str, object]:
        cursor: Optional[str] = None
        while True:
            params: Dict[str, object] = {"limit": 100, "includeHidden": True}
            if cursor:
                params["cursor"] = cursor
            result = client.request("model/list", params)
            data = result.get("data")
            if isinstance(data, list):
                for entry in data:
                    if not isinstance(entry, dict):
                        continue
                    for key in ("id", "model"):
                        value = entry.get(key)
                        if isinstance(value, str):
                            if value == model:
                                return entry
            next_cursor = result.get("nextCursor")
            if not isinstance(next_cursor, str) or not next_cursor:
                break
            cursor = next_cursor
        raise CodexAppServerError(
            f"Model '{model}' is not available to the signed-in Codex account. "
            "Run `codex` to inspect available models."
        )

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        _api_key: Optional[str],
        model: str,
        _max_tokens: int,
        reasoning_effort: Optional[str],
        _anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        client: Optional[CodexAppServerClient] = None
        try:
            client = CodexAppServerClient()
            client.request("initialize", {
                "clientInfo": {
                    "name": "bike_llm_chat",
                    "title": "Bike LLM Chat",
                    "version": "0.1.0",
                }
            })
            client.notify("initialized")
            model_info = self._ensure_model_available(client, model)

            prepared = self.prepare_messages(messages)
            instructions = prepared["instructions"]
            conversation = prepared["conversation"]
            assert isinstance(instructions, str)
            assert isinstance(conversation, list)
            if not conversation:
                raise CodexAppServerError("No conversation messages were provided to Codex.")

            latest = conversation[-1]
            history = conversation[:-1]
            latest_role = latest.get("role")
            latest_content = latest.get("content")
            if latest_role != "user" or not isinstance(latest_content, str):
                history = conversation
                latest_content = "Continue the conversation."

            developer_instructions = instructions
            if developer_instructions:
                developer_instructions += "\n\n"
            developer_instructions += (
                "Integration constraints: this is a text-only chat. Answer the user's latest message "
                "directly. Do not run commands, inspect files, modify files, call tools, or request approval."
            )

            thread_params: Dict[str, object] = {
                "model": model,
                "ephemeral": True,
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "cwd": tempfile.gettempdir(),
                "serviceName": "bike_llm_chat",
                "developerInstructions": developer_instructions,
            }

            thread_result = client.request("thread/start", thread_params)
            thread = thread_result.get("thread")
            thread_id = thread.get("id") if isinstance(thread, dict) else None
            if not isinstance(thread_id, str):
                raise CodexAppServerError("`thread/start` did not return a thread id.")

            history_items = self._history_items(history)
            if history_items:
                client.request("thread/inject_items", {
                    "threadId": thread_id,
                    "items": history_items,
                })

            turn_params: Dict[str, object] = {
                "threadId": thread_id,
                "input": [{"type": "text", "text": latest_content}],
                "approvalPolicy": "never",
                "sandboxPolicy": {"type": "readOnly"},
            }
            if reasoning_effort:
                options = model_info.get("supportedReasoningEfforts")
                supported = [
                    value for option in options
                    if isinstance(option, dict)
                    and isinstance((value := option.get("reasoningEffort")), str)
                    and value in EFFORT_ORDER
                ] if isinstance(options, list) else []
                if not supported:
                    supported = ["low", "medium", "high", "xhigh"] if model == "gpt-6-astra" else ["none", "low", "medium", "high", "xhigh"]
                turn_params["effort"] = ranked_effort(reasoning_effort, supported)
                if turn_params["effort"] != "none":
                    turn_params["summary"] = "auto"
            turn_result = client.request("turn/start", turn_params)
            turn = turn_result.get("turn")
            turn_id = turn.get("id") if isinstance(turn, dict) else None
            if not isinstance(turn_id, str):
                raise CodexAppServerError("`turn/start` did not return a turn id.")

            item_phases: Dict[str, Optional[str]] = {}
            streamed_item_ids = set()
            streamed_reasoning_item_ids = set()
            writer = OutlineResponseWriter(sessions, session_id, sessions_lock)
            pending_error: Optional[str] = None
            while True:
                message = client.read_message()
                method = message.get("method")
                params = message.get("params")

                if "id" in message and isinstance(method, str):
                    self._decline_server_request(client, message)
                    continue
                if method == "item/started" and isinstance(params, dict):
                    item = params.get("item")
                    if isinstance(item, dict) and item.get("type") == "agentMessage":
                        item_id = item.get("id")
                        phase = item.get("phase")
                        if isinstance(item_id, str):
                            item_phases[item_id] = phase if isinstance(phase, str) else None
                elif method == "item/agentMessage/delta" and isinstance(params, dict):
                    if params.get("turnId") != turn_id:
                        continue
                    item_id = params.get("itemId")
                    delta = params.get("delta")
                    phase = item_phases.get(item_id) if isinstance(item_id, str) else None
                    if isinstance(delta, str) and delta:
                        streamed_item_ids.add(item_id)
                        if phase == "commentary":
                            writer.add_reasoning(delta)
                        else:
                            writer.add_answer(delta)
                elif method in (
                    "item/reasoning/summaryTextDelta",
                    "item/reasoning/textDelta",
                ) and isinstance(params, dict):
                    if params.get("turnId") != turn_id:
                        continue
                    item_id = params.get("itemId")
                    delta = params.get("delta")
                    if isinstance(item_id, str) and isinstance(delta, str) and delta:
                        streamed_reasoning_item_ids.add(item_id)
                        writer.add_reasoning(delta)
                elif method == "item/reasoning/summaryPartAdded" and isinstance(params, dict):
                    if params.get("turnId") == turn_id:
                        writer.start_reasoning_part()
                elif method == "item/completed" and isinstance(params, dict):
                    item = params.get("item")
                    if not isinstance(item, dict):
                        continue
                    if item.get("type") == "reasoning":
                        item_id = item.get("id")
                        if isinstance(item_id, str) and item_id in streamed_reasoning_item_ids:
                            continue
                        summary = item.get("summary")
                        parts = []
                        if isinstance(summary, list):
                            for part in summary:
                                text = part.get("text") if isinstance(part, dict) else part
                                if isinstance(text, str) and text:
                                    parts.append(text)
                        if parts:
                            writer.add_reasoning("\n".join(parts))
                        continue
                    if item.get("type") != "agentMessage":
                        continue
                    item_id = item.get("id")
                    phase = item.get("phase")
                    if not isinstance(phase, str) and isinstance(item_id, str):
                        phase = item_phases.get(item_id)
                    completed_text = item.get("text")
                    if (
                            isinstance(item_id, str)
                            and item_id not in streamed_item_ids
                            and isinstance(completed_text, str)
                            and completed_text
                        ):
                        if phase == "commentary":
                            writer.add_reasoning(completed_text)
                        else:
                            writer.add_answer(completed_text)
                elif method == "thread/tokenUsage/updated":
                    usage = self._usage_from_event(params)
                    if usage:
                        update_session_usage(sessions, session_id, sessions_lock, usage)
                elif method == "error" and isinstance(params, dict):
                    error = params.get("error")
                    message_text = error.get("message") if isinstance(error, dict) else None
                    if isinstance(message_text, str) and message_text:
                        pending_error = message_text
                elif method == "turn/completed" and isinstance(params, dict):
                    completed_turn = params.get("turn")
                    if not isinstance(completed_turn, dict) or completed_turn.get("id") != turn_id:
                        continue
                    status = completed_turn.get("status")
                    if status == "completed":
                        set_session_value(sessions, session_id, sessions_lock, "done", True)
                    else:
                        set_session_error(
                            sessions,
                            session_id,
                            sessions_lock,
                            pending_error or self._turn_error(params),
                        )
                    return
        except Exception as error:
            set_session_error(sessions, session_id, sessions_lock, str(error))
        finally:
            if client is not None:
                client.close()
            set_session_value(sessions, session_id, sessions_lock, "done", True)


providers = {
    "anthropic": AnthropicProvider(),
    "claude": ClaudeSubscriptionProvider(),
    "openai": OpenAIProvider(),
    "openai-codex": OpenAICodexProvider(),
    "openrouter": OpenRouterProvider(),
    # Additional providers can be registered here as new classes.
}


def select_provider(name: str) -> Optional[Provider]:
    return providers.get(name)
