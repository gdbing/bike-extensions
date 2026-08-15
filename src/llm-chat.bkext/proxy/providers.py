import base64
import json
import os
import time
from typing import Dict, Iterator, List, Optional, Tuple, Union
from urllib.error import HTTPError
from urllib.request import Request, urlopen


Message = Dict[str, Union[str, List[Dict[str, object]], Dict[str, object]]]

CODEX_REFRESH_URL = "https://auth.openai.com/oauth/token"
CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"
CODEX_REFRESH_SKEW_SECONDS = 30
UPSTREAM_TIMEOUT_SECONDS = 120


class BorrowCodexKeyError(Exception):
    pass


class StreamProtocolError(Exception):
    pass


def borrow_codex_key() -> Tuple[str, Optional[str]]:
    auth_path = _codex_auth_path()
    data = _read_codex_auth(auth_path)
    tokens = data.get("tokens")
    if not isinstance(tokens, dict) or not tokens.get("access_token"):
        raise BorrowCodexKeyError("No ChatGPT tokens found in Codex auth.json. Run `codex login` first.")

    access_token = tokens["access_token"]
    if not isinstance(access_token, str):
        raise BorrowCodexKeyError("Codex access token is not a string. Run `codex login` to re-authenticate.")
    account_id = tokens.get("account_id")
    expires_at = _jwt_exp(access_token)
    if expires_at is not None and time.time() < (expires_at - CODEX_REFRESH_SKEW_SECONDS):
        return access_token, account_id if isinstance(account_id, str) else None

    refresh_token = tokens.get("refresh_token")
    if not isinstance(refresh_token, str) or not refresh_token:
        raise BorrowCodexKeyError("No Codex refresh token available. Run `codex login` to re-authenticate.")

    new_tokens = _refresh_codex_token(refresh_token)
    access_token = new_tokens.get("access_token")
    if not isinstance(access_token, str) or not access_token:
        raise BorrowCodexKeyError("Codex token refresh did not return an access token.")

    tokens["access_token"] = access_token
    if isinstance(new_tokens.get("id_token"), str):
        tokens["id_token"] = new_tokens["id_token"]
    if isinstance(new_tokens.get("refresh_token"), str):
        tokens["refresh_token"] = new_tokens["refresh_token"]
    data["tokens"] = tokens
    data["last_refresh"] = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
    _write_codex_auth(auth_path, data)

    account_id = tokens.get("account_id")
    return access_token, account_id if isinstance(account_id, str) else None


def _codex_auth_path() -> str:
    codex_home = os.environ.get("CODEX_HOME", os.path.expanduser("~/.codex"))
    path = os.path.join(codex_home, "auth.json")
    if not os.path.exists(path):
        raise BorrowCodexKeyError(f"Codex auth file not found at {path}. Run `codex login` first.")
    return path


def _read_codex_auth(path: str) -> Dict[str, object]:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    tokens = data.get("tokens")
    has_chatgpt_tokens = (
        isinstance(tokens, dict)
        and isinstance(tokens.get("access_token"), str)
        and isinstance(tokens.get("refresh_token"), str)
    )
    auth_mode = data.get("auth_mode")
    if auth_mode not in (None, "chatgpt") or (auth_mode is None and not has_chatgpt_tokens):
        raise BorrowCodexKeyError(
            f"Expected Codex ChatGPT OAuth tokens, got auth_mode '{auth_mode}'. "
            "Run `codex login` with a ChatGPT account."
        )
    return data


def _write_codex_auth(path: str, data: Dict[str, object]) -> None:
    tmp_path = path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2)
    os.replace(tmp_path, path)
    os.chmod(path, 0o600)


def _jwt_exp(token: str) -> Optional[int]:
    try:
        payload = token.split(".")[1]
        payload += "=" * ((4 - len(payload) % 4) % 4)
        decoded = json.loads(base64.urlsafe_b64decode(payload))
        exp = decoded.get("exp")
        return exp if isinstance(exp, int) else None
    except Exception:
        return None


def _refresh_codex_token(refresh_token: str) -> Dict[str, object]:
    body = json.dumps({
        "client_id": CODEX_CLIENT_ID,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
    }).encode()
    req = Request(
        CODEX_REFRESH_URL,
        data=body,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urlopen(req, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
            return json.loads(response.read())
    except HTTPError as e:
        error_body = e.read().decode("utf-8", errors="replace")
        try:
            error_data = json.loads(error_body)
            error_code = error_data.get("error")
        except json.JSONDecodeError:
            error_code = None
        if error_code in ("refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"):
            raise BorrowCodexKeyError(
                f"Codex refresh token is no longer valid ({error_code}). Run `codex login` to re-authenticate."
            ) from None
        raise BorrowCodexKeyError(f"Codex token refresh failed (HTTP {e.code}): {error_body}") from None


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
        temperature: Optional[float],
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
        temperature: Optional[float],
        prompt_caching: bool,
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
        if temperature is not None:
            body["temperature"] = temperature
        if prompt_caching:
            body["cache_control"] = {"type": "ephemeral", "ttl": "1h"}
        return body

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        api_key: str,
        model: str,
        max_tokens: int,
        temperature: Optional[float],
        reasoning_effort: Optional[str],
        anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        body = self._build_body(
            messages,
            model,
            max_tokens,
            temperature,
            anthropic_prompt_caching,
        )
        # Anthropic does not support reasoning effort; ignore if provided

        req = Request(
            "https://api.anthropic.com/v1/messages",
            data=json.dumps(body).encode(),
            headers={
                "Content-Type": "application/json",
                "anthropic-version": "2023-06-01",
                "x-api-key": api_key
            }
        )

        try:
            with urlopen(req, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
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
                        if isinstance(delta, dict) and delta.get("type") == "text_delta":
                            text = delta.get("text")
                            if not isinstance(text, str):
                                raise StreamProtocolError("Anthropic text delta must be a string")
                            if text:
                                def add_chunk(session):
                                    session["chunks"].append(text)

                                touch_session(sessions, session_id, sessions_lock, add_chunk)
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
        temperature: Optional[float],
        reasoning_effort: Optional[str],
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
        if temperature is not None:
            body["temperature"] = temperature
        if reasoning_effort and reasoning_effort != "none":
            body["reasoning"] = {"effort": reasoning_effort}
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

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        api_key: Optional[str],
        model: str,
        max_tokens: int,
        temperature: Optional[float],
        reasoning_effort: Optional[str],
        _anthropic_prompt_caching: bool,
        sessions,
        sessions_lock,
    ) -> None:
        try:
            body = self._build_body(messages, model, max_tokens, temperature, reasoning_effort)
            req = Request(
                self.responses_url,
                data=json.dumps(body).encode(),
                headers=self._headers(api_key),
            )
            with urlopen(req, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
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
                        if text:
                            def add_chunk(session):
                                session["chunks"].append(text)

                            touch_session(sessions, session_id, sessions_lock, add_chunk)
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


class OpenAICodexProvider(OpenAIProvider):
    name = "openai-codex"
    requires_api_key = False
    responses_url = f"{CODEX_BASE_URL}/responses"

    def _build_body(
        self,
        messages: List[Message],
        model: str,
        max_tokens: int,
        temperature: Optional[float],
        reasoning_effort: Optional[str],
    ) -> Dict[str, object]:
        body = super()._build_body(messages, model, max_tokens, temperature, reasoning_effort)
        body["store"] = False
        body.pop("max_output_tokens", None)
        return body

    def _headers(self, api_key: Optional[str]) -> Dict[str, str]:
        access_token, account_id = borrow_codex_key()
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {access_token}",
        }
        if account_id:
            headers["ChatGPT-Account-ID"] = account_id
        return headers


providers = {
    "anthropic": AnthropicProvider(),
    "openai": OpenAIProvider(),
    "openai-codex": OpenAICodexProvider(),
    "openrouter": OpenRouterProvider(),
    # Additional providers can be registered here as new classes.
}


def select_provider(name: str) -> Optional[Provider]:
    return providers.get(name)
