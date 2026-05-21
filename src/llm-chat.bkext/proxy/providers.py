import base64
import json
import os
import time
from typing import Dict, List, Optional, Tuple, Union
from urllib.error import HTTPError
from urllib.request import Request, urlopen


Message = Dict[str, Union[str, List[Dict[str, object]], Dict[str, object]]]

CODEX_REFRESH_URL = "https://auth.openai.com/oauth/token"
CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"
CODEX_REFRESH_SKEW_SECONDS = 30


class BorrowCodexKeyError(Exception):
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
        with urlopen(req) as response:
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


def merge_assistant_runs(conversation: List[Message]) -> List[Message]:
    merged: List[Message] = []
    for message in conversation:
        role = message.get("role", "").strip()
        content = (message.get("content") or "").strip()
        cache_control = message.get("cacheControl")
        if not content:
            continue

        if (
            merged
            and role == "assistant"
            and merged[-1].get("role") == "assistant"
            and not cache_control
            and not merged[-1].get("cacheControl")
        ):
            merged[-1]["content"] = (merged[-1]["content"].rstrip("\n") + "\n" + content)
        else:
            entry: Message = {"role": role, "content": content}
            if cache_control:
                entry["cacheControl"] = cache_control
            merged.append(entry)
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
        sessions,
        sessions_lock,
    ) -> None:
        raise NotImplementedError


class AnthropicProvider(Provider):
    name = "anthropic"

    def _apply_prompt_caching(self, conversation: List[Message], max_cached_users: int = 4) -> List[Message]:
        last_one_hour_index: Optional[int] = None
        for index, message in enumerate(conversation):
            cache_control = message.get("cacheControl")
            if (
                isinstance(cache_control, dict)
                and cache_control.get("type") == "ephemeral"
                and cache_control.get("ttl") == "1h"
            ):
                last_one_hour_index = index

        recent_user_indices: List[int] = []
        for index, message in enumerate(conversation):
            if message.get("role") == "user" and (message.get("content") or "").strip():
                recent_user_indices.append(index)
        recent_user_indices = recent_user_indices[-max_cached_users:]

        candidates: List[Dict[str, Union[int, str, bool]]] = []
        seen_indices = set()

        if last_one_hour_index is not None:
            candidates.append({"index": last_one_hour_index, "ttl": "1h", "explicit": True})
            seen_indices.add(last_one_hour_index)

        for index in recent_user_indices:
            if index in seen_indices:
                continue
            ttl = "5m"
            if last_one_hour_index is not None and index <= last_one_hour_index:
                ttl = "1h"
            candidates.append({"index": index, "ttl": ttl, "explicit": False})
            seen_indices.add(index)

        candidates.sort(key=lambda item: item["index"])  # type: ignore[arg-type]

        while len(candidates) > 4:
            drop_index = None
            for idx, candidate in enumerate(candidates):
                if not candidate.get("explicit"):
                    drop_index = idx
                    break
            if drop_index is None:
                drop_index = 0
            candidates.pop(drop_index)

        remaining_one_hour = [c for c in candidates if c.get("ttl") == "1h"]
        if remaining_one_hour:
            last_one_hour_index = max(c["index"] for c in remaining_one_hour)  # type: ignore[misc]
            for candidate in candidates:
                if candidate["index"] <= last_one_hour_index:
                    candidate["ttl"] = "1h"

        cache_plan: Dict[int, str] = {c["index"]: str(c["ttl"]) for c in candidates}  # type: ignore[misc]

        updated: List[Message] = []
        for index, message in enumerate(conversation):
            role = message.get("role")
            content = (message.get("content") or "").strip()
            ttl = cache_plan.get(index)
            if content and ttl:
                control = {"type": "ephemeral"}
                if ttl == "1h":
                    control["ttl"] = "1h"
                updated.append({
                    "role": role,
                    "content": [{
                        "type": "text",
                        "text": content,
                        "cache_control": control
                    }]
                })
                continue

            updated.append(message)

        return updated

    def prepare_messages(self, messages: List[Message]) -> Dict[str, Union[str, List[Message]]]:
        # Keep only last system prompt
        system_messages = [m for m in messages if m.get("role") == "system"]
        system_prompt = system_messages[-1].get("content", "").strip() if system_messages else ""

        # Non-system conversation with Anthropic-specific assistant merging
        conversation = [m for m in messages if m.get("role") != "system"]
        merged_conversation = merge_assistant_runs(conversation)
        cached_conversation = self._apply_prompt_caching(merged_conversation)

        return {"system": system_prompt, "conversation": cached_conversation}

    def stream(
        self,
        session_id: str,
        messages: List[Message],
        api_key: str,
        model: str,
        max_tokens: int,
        temperature: Optional[float],
        reasoning_effort: Optional[str],
        sessions,
        sessions_lock,
    ) -> None:
        prepared = self.prepare_messages(messages)
        system_prompt = prepared["system"]
        conversation = prepared["conversation"]

        body = {
            "model": model,
            "messages": [{"role": m["role"], "content": m["content"]} for m in conversation],
            "stream": True,
            "max_tokens": max_tokens
        }
        if system_prompt:
            body["system"] = system_prompt
        if temperature is not None:
            body["temperature"] = temperature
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
            with urlopen(req) as response:
                buffer = ""
                for chunk in response:
                    buffer += chunk.decode("utf-8")

                    # Process complete lines
                    while "\n" in buffer:
                        line, buffer = buffer.split("\n", 1)
                        line = line.strip()

                        if line.startswith("data: "):
                            data = line[6:]
                            if data == "[DONE]":
                                with sessions_lock:
                                    if session_id in sessions:
                                        sessions[session_id]["done"] = True
                                return

                            try:
                                parsed = json.loads(data)
                                if parsed.get("type") == "content_block_delta":
                                    delta = parsed.get("delta", {})
                                    if delta.get("type") == "text_delta":
                                        text = delta.get("text", "")
                                        if text:
                                            def add_chunk(session):
                                                session["chunks"].append(text)

                                            touch_session(sessions, session_id, sessions_lock, add_chunk)
                                if parsed.get("type") == "message_start":
                                    usage = (parsed.get("message") or {}).get("usage")
                                    if isinstance(usage, dict):
                                        set_session_value(
                                            sessions,
                                            session_id,
                                            sessions_lock,
                                            "usage",
                                            usage
                                        )
                                if parsed.get("type") == "message_delta":
                                    usage = parsed.get("usage")
                                    if isinstance(usage, dict):
                                        set_session_value(
                                            sessions,
                                            session_id,
                                            sessions_lock,
                                            "usage",
                                            usage
                                        )
                                if parsed.get("type") == "message_stop":
                                    usage = parsed.get("usage")
                                    if isinstance(usage, dict):
                                        set_session_value(
                                            sessions,
                                            session_id,
                                            sessions_lock,
                                            "usage",
                                            usage
                                        )
                            except json.JSONDecodeError:
                                pass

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
            with urlopen(req) as response:
                buffer = ""
                for chunk in response:
                    buffer += chunk.decode("utf-8")
                    while "\n" in buffer:
                        line, buffer = buffer.split("\n", 1)
                        line = line.strip()
                        if not line:
                            continue
                        if line.startswith("data: "):
                            data = line[6:]
                            if data == "[DONE]":
                                with sessions_lock:
                                    if session_id in sessions:
                                        sessions[session_id]["done"] = True
                                return
                            try:
                                parsed = json.loads(data)
                                event_type = parsed.get("type")
                                if event_type == "response.output_text.delta":
                                    text = parsed.get("delta") or ""
                                    if text:
                                        def add_chunk(session):
                                            session["chunks"].append(text)

                                        touch_session(sessions, session_id, sessions_lock, add_chunk)
                                if event_type == "response.error":
                                    error_info = parsed.get("error") or {}
                                    message = error_info.get("message") or str(error_info) or "Unknown error"
                                    def set_error(session):
                                        session["error"] = message
                                        session["done"] = True

                                    touch_session(sessions, session_id, sessions_lock, set_error)
                                    return
                                if event_type == "response.completed":
                                    error_info = (parsed.get("response") or {}).get("error")
                                    if error_info:
                                        message = error_info.get("message") or str(error_info) or "Unknown error"
                                        def set_error(session):
                                            session["error"] = message
                                            session["done"] = True

                                        touch_session(sessions, session_id, sessions_lock, set_error)
                                        return
                                    set_session_value(
                                        sessions,
                                        session_id,
                                        sessions_lock,
                                        "done",
                                        True
                                    )
                                    return
                            except json.JSONDecodeError:
                                pass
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
