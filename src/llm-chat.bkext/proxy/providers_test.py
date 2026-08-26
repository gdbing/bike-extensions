import threading
import unittest
from unittest.mock import patch

from providers import (
    AnthropicProvider,
    OpenAICodexProvider,
    OpenAIProvider,
    OpenRouterProvider,
    merge_same_role_runs,
)
from server import (
    CONFIG,
    get_provider_for_model,
    get_request_api_key,
    strip_json_comments,
    validate_config,
)


class MergeSameRoleRunsTests(unittest.TestCase):
    def test_merges_consecutive_roles(self) -> None:
        conversation = [
            {"role": "user", "content": "Hello"},
            {"role": "user", "content": "World"},
            {"role": "assistant", "content": "Hi"},
            {"role": "assistant", "content": "Again"},
        ]

        merged = merge_same_role_runs(conversation)

        self.assertEqual(
            merged,
            [
                {"role": "user", "content": "Hello\nWorld"},
                {"role": "assistant", "content": "Hi\nAgain"},
            ],
        )

    def test_skips_empty_content(self) -> None:
        conversation = [
            {"role": "user", "content": "Hello"},
            {"role": "user", "content": ""},
            {"role": "assistant", "content": "Hi"},
            {"role": "assistant", "content": "   "},
        ]

        merged = merge_same_role_runs(conversation)

        self.assertEqual(
            merged,
            [
                {"role": "user", "content": "Hello"},
                {"role": "assistant", "content": "Hi"},
            ],
        )


class ProviderRoutingTests(unittest.TestCase):
    def test_uses_configured_provider_for_every_model(self) -> None:
        for model in CONFIG["models"]:
            with self.subTest(model=model["name"]):
                self.assertEqual(
                    get_provider_for_model(model["name"]),
                    model["provider"],
                )

    def test_preserves_legacy_heuristic_fallback_for_unconfigured_models(self) -> None:
        self.assertEqual(get_provider_for_model("claude-test-model"), "anthropic")
        self.assertEqual(get_provider_for_model("gpt-test-model"), "openai")


class ConfigLoadingTests(unittest.TestCase):
    def test_strips_line_comments_outside_strings(self) -> None:
        text = '{"url": "https://example.com//path", "model": "gpt"} // comment\n'

        self.assertEqual(
            strip_json_comments(text),
            '{"url": "https://example.com//path", "model": "gpt"} \n',
        )

    def test_validates_model_catalog_semantics(self) -> None:
        config = {
            "server": {"protocol": "http", "host": "127.0.0.1", "port": 3033},
            "pollingIntervalMs": 200,
            "requestDefaults": {"model": "missing-default", "maxTokens": 4096},
            "models": [
                {"name": "duplicate", "provider": "anthropic"},
                {"name": "duplicate", "provider": "unsupported"},
            ],
            "ui": {},
        }

        with self.assertRaisesRegex(RuntimeError, "name must be unique") as error:
            validate_config(config)

        message = str(error.exception)
        self.assertIn("provider is not supported", message)
        self.assertIn("requestDefaults.model must appear in models", message)


class RequestApiKeyTests(unittest.TestCase):
    def test_reads_trimmed_request_api_key(self) -> None:
        self.assertEqual(get_request_api_key({"apiKey": " sk-test \n"}), "sk-test")

    def test_ignores_missing_or_empty_request_api_key(self) -> None:
        self.assertIsNone(get_request_api_key({}))
        self.assertIsNone(get_request_api_key({"apiKey": "   "}))
        self.assertIsNone(get_request_api_key({"apiKey": 123}))


class OpenAIProviderTests(unittest.TestCase):
    def test_prepare_messages_uses_last_system_prompt(self) -> None:
        provider = OpenAIProvider()
        messages = [
            {"role": "system", "content": "First system"},
            {"role": "user", "content": "Hello"},
            {"role": "system", "content": "Second system"},
            {"role": "assistant", "content": "Hi"},
        ]

        prepared = provider.prepare_messages(messages)

        self.assertEqual(prepared["instructions"], "Second system")
        self.assertEqual(
            prepared["conversation"],
            [
                {"role": "user", "content": "Hello"},
                {"role": "assistant", "content": "Hi"},
            ],
        )

    def test_prepare_messages_merges_consecutive_roles(self) -> None:
        provider = OpenAIProvider()
        messages = [
            {"role": "user", "content": "Hello"},
            {"role": "user", "content": "Again"},
            {"role": "assistant", "content": "Hi"},
            {"role": "assistant", "content": "More"},
        ]

        prepared = provider.prepare_messages(messages)

        self.assertEqual(
            prepared["conversation"],
            [
                {"role": "user", "content": "Hello\nAgain"},
                {"role": "assistant", "content": "Hi\nMore"},
            ],
        )

    def test_body_includes_max_output_tokens(self) -> None:
        provider = OpenAIProvider()

        body = provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "gpt-5.2",
            100,
            None,
            "none",
        )

        self.assertEqual(body["max_output_tokens"], 100)


class AnthropicProviderCachingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = AnthropicProvider()

    def test_enables_one_hour_automatic_caching(self) -> None:
        body = self.provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "claude-haiku-4-5",
            100,
            None,
            True,
        )

        self.assertEqual(
            body["cache_control"],
            {"type": "ephemeral", "ttl": "1h"},
        )
        self.assertEqual(body["messages"], [{"role": "user", "content": "Hello"}])

    def test_omits_cache_control_when_caching_is_disabled(self) -> None:
        body = self.provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "claude-haiku-4-5",
            100,
            None,
            False,
        )

        self.assertNotIn("cache_control", body)


class OpenRouterProviderTests(unittest.TestCase):
    def test_prepare_messages_uses_last_system_prompt(self) -> None:
        provider = OpenRouterProvider()
        messages = [
            {"role": "system", "content": "First system"},
            {"role": "user", "content": "Hello"},
            {"role": "system", "content": "Second system"},
            {"role": "assistant", "content": "Hi"},
        ]

        prepared = provider.prepare_messages(messages)

        self.assertEqual(prepared["instructions"], "Second system")
        self.assertEqual(
            prepared["conversation"],
            [
                {"role": "user", "content": "Hello"},
                {"role": "assistant", "content": "Hi"},
            ],
        )

    def test_prepare_messages_merges_consecutive_roles(self) -> None:
        provider = OpenRouterProvider()
        messages = [
            {"role": "user", "content": "Hello"},
            {"role": "user", "content": "Again"},
            {"role": "assistant", "content": "Hi"},
            {"role": "assistant", "content": "More"},
        ]

        prepared = provider.prepare_messages(messages)

        self.assertEqual(
            prepared["conversation"],
            [
                {"role": "user", "content": "Hello\nAgain"},
                {"role": "assistant", "content": "Hi\nMore"},
            ],
        )


class FakeCodexAppServerClient:
    def __init__(self, events=None, models=None):
        self.events = list(events or [])
        self.models = models or ["gpt-5.6-sol"]
        self.requests = []
        self.notifications = []
        self.responses = []
        self.response_errors = []
        self.closed = False

    def request(self, method, params=None, timeout=None):
        self.requests.append((method, params or {}))
        if method == "initialize":
            return {}
        if method == "model/list":
            return {
                "data": [{"id": model, "model": model} for model in self.models],
                "nextCursor": None,
            }
        if method == "thread/start":
            return {"thread": {"id": "thread-1"}}
        if method == "thread/inject_items":
            return {}
        if method == "turn/start":
            return {"turn": {"id": "turn-1"}}
        raise AssertionError(f"Unexpected request: {method}")

    def notify(self, method, params=None):
        self.notifications.append((method, params or {}))

    def read_message(self, timeout=None):
        if not self.events:
            raise AssertionError("No fake Codex event available")
        return self.events.pop(0)

    def respond(self, request_id, result):
        self.responses.append((request_id, result))

    def respond_error(self, request_id, code, message):
        self.response_errors.append((request_id, code, message))

    def close(self):
        self.closed = True


def create_codex_session():
    lock = threading.Lock()
    sessions = {
        "test-session": {
            "chunks": [],
            "done": False,
            "error": None,
            "usage": {},
            "last_access": 0,
            "condition": threading.Condition(lock),
        }
    }
    return sessions, lock


class OpenAICodexProviderTests(unittest.TestCase):
    def test_does_not_require_api_key(self) -> None:
        provider = OpenAICodexProvider()

        self.assertFalse(provider.requires_api_key)

    def test_prepares_last_system_message_and_conversation(self) -> None:
        provider = OpenAICodexProvider()
        prepared = provider.prepare_messages([
            {"role": "system", "content": "First"},
            {"role": "user", "content": "Hello"},
            {"role": "system", "content": "Second"},
            {"role": "assistant", "content": "Hi"},
        ])

        self.assertEqual(prepared["instructions"], "Second")
        self.assertEqual(prepared["conversation"], [
            {"role": "user", "content": "Hello"},
            {"role": "assistant", "content": "Hi"},
        ])

    def test_stream_uses_app_server_and_emits_only_final_answer(self) -> None:
        events = [
            {
                "method": "item/started",
                "params": {"item": {"id": "commentary", "type": "agentMessage", "phase": "commentary"}},
            },
            {
                "method": "item/agentMessage/delta",
                "params": {"turnId": "turn-1", "itemId": "commentary", "delta": "Working..."},
            },
            {
                "method": "item/started",
                "params": {"item": {"id": "answer", "type": "agentMessage", "phase": "final_answer"}},
            },
            {
                "method": "item/agentMessage/delta",
                "params": {"turnId": "turn-1", "itemId": "answer", "delta": "Hello"},
            },
            {
                "method": "thread/tokenUsage/updated",
                "params": {
                    "tokenUsage": {
                        "last": {
                            "inputTokens": 12,
                            "cachedInputTokens": 2,
                            "outputTokens": 5,
                            "reasoningOutputTokens": 1,
                            "totalTokens": 17,
                        }
                    }
                },
            },
            {"method": "turn/completed", "params": {"turn": {"id": "turn-1", "status": "completed"}}},
        ]
        client = FakeCodexAppServerClient(events=events)
        sessions, lock = create_codex_session()

        with patch("providers.CodexAppServerClient", return_value=client):
            OpenAICodexProvider().stream(
                "test-session",
                [
                    {"role": "system", "content": "Be concise."},
                    {"role": "user", "content": "Earlier"},
                    {"role": "assistant", "content": "Previous answer"},
                    {"role": "user", "content": "Latest"},
                ],
                None,
                "gpt-5.6-sol",
                100,
                0.5,
                "high",
                False,
                sessions,
                lock,
            )

        session = sessions["test-session"]
        self.assertEqual(session["chunks"], ["Hello"])
        self.assertEqual(
            session["usage"],
            {
                "input_tokens": 12,
                "cached_input_tokens": 2,
                "output_tokens": 5,
                "reasoning_output_tokens": 1,
                "total_tokens": 17,
            },
        )
        self.assertTrue(session["done"])
        self.assertIsNone(session["error"])
        self.assertTrue(client.closed)
        self.assertEqual(client.notifications, [("initialized", {})])

        requests = dict(client.requests)
        self.assertTrue(requests["thread/start"]["developerInstructions"].startswith("Be concise.\n\n"))
        self.assertIn("text-only chat", requests["thread/start"]["developerInstructions"])
        self.assertNotIn("baseInstructions", requests["thread/start"])
        self.assertTrue(requests["thread/start"]["ephemeral"])
        self.assertEqual(requests["thread/start"]["approvalPolicy"], "never")
        self.assertEqual(requests["thread/start"]["sandbox"], "read-only")
        self.assertTrue(requests["thread/start"]["cwd"])
        self.assertEqual(
            requests["thread/inject_items"]["items"],
            [
                {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "Earlier"}],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Previous answer"}],
                },
            ],
        )
        self.assertEqual(requests["turn/start"]["input"], [{"type": "text", "text": "Latest"}])
        self.assertEqual(requests["turn/start"]["effort"], "high")
        self.assertNotIn("maxTokens", requests["turn/start"])
        self.assertNotIn("temperature", requests["turn/start"])

    def test_declines_server_requests_without_granting_permissions(self) -> None:
        client = FakeCodexAppServerClient()
        provider = OpenAICodexProvider()

        provider._decline_server_request(client, {
            "id": 7,
            "method": "item/commandExecution/requestApproval",
        })
        provider._decline_server_request(client, {
            "id": 8,
            "method": "item/permissions/requestApproval",
        })
        provider._decline_server_request(client, {
            "id": 9,
            "method": "account/chatgptAuthTokens/refresh",
        })

        self.assertEqual(client.responses, [
            (7, {"decision": "decline"}),
            (8, {"permissions": {}}),
        ])
        self.assertEqual(
            client.response_errors,
            [(9, -32601, "Unsupported server request: account/chatgptAuthTokens/refresh")],
        )

    def test_unavailable_model_becomes_session_error(self) -> None:
        client = FakeCodexAppServerClient(models=["gpt-other"])
        sessions, lock = create_codex_session()

        with patch("providers.CodexAppServerClient", return_value=client):
            OpenAICodexProvider().stream(
                "test-session",
                [{"role": "user", "content": "Hello"}],
                None,
                "gpt-missing",
                100,
                None,
                "none",
                False,
                sessions,
                lock,
            )

        self.assertTrue(sessions["test-session"]["done"])
        self.assertIn("not available", sessions["test-session"]["error"])
        self.assertTrue(client.closed)


if __name__ == "__main__":
    unittest.main()
