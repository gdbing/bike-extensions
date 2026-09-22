import threading
from io import BytesIO
import unittest
from unittest.mock import patch

from providers import (
    AnthropicProvider,
    OpenAICodexProvider,
    OpenAIProvider,
    OpenRouterProvider,
    ranked_effort,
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
        self.assertEqual(body["reasoning"], {"effort": "none"})

    def test_maps_settings_to_first_four_supported_levels(self) -> None:
        provider = OpenAIProvider()
        messages = [{"role": "user", "content": "Hello"}]
        self.assertEqual(provider._build_body(messages, "gpt-5-mini", 4096, None, "none")["reasoning"], {"effort": "minimal", "summary": "auto"})
        self.assertEqual(provider._build_body(messages, "gpt-5-mini", 4096, None, "medium")["reasoning"], {"effort": "low", "summary": "auto"})
        self.assertEqual(provider._build_body(messages, "gpt-5-mini", 4096, None, "xhigh")["reasoning"], {"effort": "high", "summary": "auto"})
        self.assertEqual(provider._build_body(messages, "gpt-5.2", 4096, None, "xhigh")["reasoning"], {"effort": "high", "summary": "auto"})
        self.assertEqual(
            [ranked_effort(level, ["none", "low", "medium", "high"]) for level in ("none", "medium", "high", "xhigh")],
            ["none", "low", "medium", "high"],
        )
        self.assertEqual(ranked_effort("medium", ["low", "high"]), "high")
        self.assertEqual(ranked_effort("xhigh", ["high", "max"]), "max")

    def test_excludes_temperature_when_reasoning_is_active(self) -> None:
        body = OpenAIProvider()._build_body([{"role": "user", "content": "Hi"}], "gpt-5-mini", 4096, 0.5, "none")
        self.assertNotIn("temperature", body)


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

    def test_new_models_use_adaptive_thinking_and_explicit_disable(self) -> None:
        messages = [{"role": "user", "content": "Hello"}]
        off = self.provider._build_body(messages, "claude-sonnet-5", 4096, None, False, "none")
        high = self.provider._build_body(messages, "claude-sonnet-5", 4096, None, False, "xhigh")
        mandatory = self.provider._build_body(messages, "claude-fable-5-1", 4096, 0.5, False, "none")
        self.assertEqual(off["thinking"], {"type": "disabled"})
        self.assertEqual(high["thinking"], {"type": "adaptive", "display": "summarized"})
        self.assertEqual(high["output_config"], {"effort": "high"})
        sonnet_46 = self.provider._build_body(messages, "claude-sonnet-4-6", 4096, None, False, "xhigh")
        self.assertEqual(sonnet_46["output_config"], {"effort": "high"})
        self.assertEqual(mandatory["output_config"], {"effort": "low"})
        self.assertNotIn("temperature", mandatory)

    def test_older_models_use_manual_thinking_budget(self) -> None:
        body = self.provider._build_body([{"role": "user", "content": "Hi"}], "claude-haiku-4-5", 4096, 0.5, False, "medium")
        self.assertEqual(body["thinking"]["type"], "enabled")
        self.assertGreaterEqual(body["thinking"]["budget_tokens"], 1024)
        self.assertNotIn("temperature", body)


class OpenRouterProviderTests(unittest.TestCase):
    def test_reads_model_reasoning_capabilities(self) -> None:
        payload = b'{"data":{"supported_parameters":["reasoning"],"reasoning":{"mandatory":false,"supported_efforts":["high","xhigh"]}}}'
        with patch("providers.urlopen", return_value=BytesIO(payload)) as mocked_urlopen:
            metadata = OpenRouterProvider()._reasoning_metadata("example/model", "test-key")
        self.assertEqual(metadata["reasoning"]["supported_efforts"], ["high", "xhigh"])
        request = mocked_urlopen.call_args.args[0]
        self.assertEqual(request.full_url, "https://openrouter.ai/api/v1/model/example/model")

    def test_explicitly_disables_reasoning_and_maps_deepseek_levels(self) -> None:
        provider = OpenRouterProvider()
        messages = [{"role": "user", "content": "Hello"}]
        def body(effort):
            return provider._build_body(messages, "deepseek/deepseek-v4-pro", 4096, None, effort)
        self.assertEqual(body("none")["reasoning"], {"enabled": False})
        self.assertEqual(body("medium")["reasoning"], {"effort": "high", "summary": "auto"})
        self.assertEqual(body("high")["reasoning"], {"effort": "xhigh", "summary": "auto"})
        self.assertEqual(body("xhigh")["reasoning"], {"effort": "xhigh", "summary": "auto"})

    def test_uses_model_metadata_for_mandatory_and_available_levels(self) -> None:
        provider = OpenRouterProvider()
        messages = [{"role": "user", "content": "Hello"}]
        metadata = {
            "supported_parameters": ["reasoning"],
            "reasoning": {"mandatory": True, "supported_efforts": ["low", "high"]},
        }
        off = provider._build_body(messages, "example/model", 4096, None, "none", metadata)
        medium = provider._build_body(messages, "example/model", 4096, None, "medium", metadata)
        self.assertEqual(off["reasoning"], {"effort": "low", "summary": "auto"})
        self.assertEqual(medium["reasoning"], {"effort": "high", "summary": "auto"})
        metadata["reasoning"]["mandatory"] = False
        disabled = provider._build_body(messages, "example/model", 4096, None, "none", metadata)
        self.assertEqual(disabled["reasoning"], {"enabled": False})

    def test_omits_reasoning_for_non_reasoning_model(self) -> None:
        body = OpenRouterProvider()._build_body(
            [{"role": "user", "content": "Hello"}], "example/model", 4096, None,
            "high", {"supported_parameters": []},
        )
        self.assertNotIn("reasoning", body)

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
                "data": [
                    {"id": model, "model": model} if isinstance(model, str) else model
                    for model in self.models
                ],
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
    def test_uses_model_advertised_reasoning_levels(self) -> None:
        client = FakeCodexAppServerClient(
            events=[{"method": "turn/completed", "params": {"turn": {"id": "turn-1", "status": "completed"}}}],
            models=[{
                "id": "gpt-test", "model": "gpt-test",
                "supportedReasoningEfforts": [
                    {"reasoningEffort": "low"}, {"reasoningEffort": "high"},
                ],
            }],
        )
        sessions, lock = create_codex_session()
        with patch("providers.CodexAppServerClient", return_value=client):
            OpenAICodexProvider().stream(
                "test-session", [{"role": "user", "content": "Hello"}], None,
                "gpt-test", 4096, None, "none", False, sessions, lock,
            )
        self.assertEqual(dict(client.requests)["turn/start"]["effort"], "low")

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

    def test_stream_uses_app_server_and_emits_reasoning_before_final_answer(self) -> None:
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
                "method": "item/reasoning/summaryPartAdded",
                "params": {"turnId": "turn-1", "itemId": "reasoning", "summaryIndex": 0},
            },
            {
                "method": "item/reasoning/summaryTextDelta",
                "params": {"turnId": "turn-1", "itemId": "reasoning", "delta": "Summary."},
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
        self.assertEqual(
            session["chunks"],
            ["<reasoning>\n", "\tWorking...", "\n", "\tSummary.", "\n", "Hello"],
        )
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
        self.assertEqual(requests["turn/start"]["effort"], "medium")
        self.assertEqual(requests["turn/start"]["summary"], "auto")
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
