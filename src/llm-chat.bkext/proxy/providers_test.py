import json
import os
import tempfile
import threading
from io import BytesIO
import unittest
from unittest.mock import patch

from providers import (
    AnthropicProvider,
    ClaudeCLICompatibility,
    ClaudeSubscriptionProvider,
    ClaudeCLIError,
    OpenAICodexProvider,
    OpenAIProvider,
    OpenRouterProvider,
    ranked_effort,
    merge_same_role_runs,
)
from server import (
    CONFIG,
    RequestError,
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

    def test_rejects_unconfigured_models_instead_of_guessing(self) -> None:
        for model in ("claude-test-model", "gpt-test-model"):
            with self.subTest(model=model), self.assertRaisesRegex(RequestError, "Unknown model"):
                get_provider_for_model(model)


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
            "none",
        )

        self.assertEqual(body["max_output_tokens"], 100)
        self.assertEqual(body["reasoning"], {"effort": "none"})

    def test_maps_settings_to_first_four_supported_levels(self) -> None:
        provider = OpenAIProvider()
        messages = [{"role": "user", "content": "Hello"}]
        self.assertEqual(provider._build_body(messages, "gpt-5-mini", 4096, "none")["reasoning"], {"effort": "minimal", "summary": "auto"})
        self.assertEqual(provider._build_body(messages, "gpt-5-mini", 4096, "medium")["reasoning"], {"effort": "low", "summary": "auto"})
        self.assertEqual(provider._build_body(messages, "gpt-5-mini", 4096, "xhigh")["reasoning"], {"effort": "high", "summary": "auto"})
        self.assertEqual(provider._build_body(messages, "gpt-5.2", 4096, "xhigh")["reasoning"], {"effort": "high", "summary": "auto"})
        self.assertEqual(
            [ranked_effort(level, ["none", "low", "medium", "high"]) for level in ("none", "medium", "high", "xhigh")],
            ["none", "low", "medium", "high"],
        )
        self.assertEqual(ranked_effort("medium", ["low", "high"]), "high")
        self.assertEqual(ranked_effort("xhigh", ["high", "max"]), "max")


class AnthropicProviderCachingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = AnthropicProvider()

    def test_enables_one_hour_automatic_caching(self) -> None:
        body = self.provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "claude-haiku-4-5",
            100,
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
            False,
        )

        self.assertNotIn("cache_control", body)

    def test_new_models_use_adaptive_thinking_and_explicit_disable(self) -> None:
        messages = [{"role": "user", "content": "Hello"}]
        off = self.provider._build_body(messages, "claude-sonnet-5", 4096, False, "none")
        high = self.provider._build_body(messages, "claude-sonnet-5", 4096, False, "xhigh")
        mandatory = self.provider._build_body(messages, "claude-fable-5-1", 4096, False, "none")
        self.assertEqual(off["thinking"], {"type": "disabled"})
        self.assertEqual(high["thinking"], {"type": "adaptive", "display": "summarized"})
        self.assertEqual(high["output_config"], {"effort": "high"})
        sonnet_46 = self.provider._build_body(messages, "claude-sonnet-4-6", 4096, False, "xhigh")
        self.assertEqual(sonnet_46["output_config"], {"effort": "high"})
        self.assertEqual(mandatory["output_config"], {"effort": "low"})

    def test_older_models_use_manual_thinking_budget(self) -> None:
        body = self.provider._build_body([{"role": "user", "content": "Hi"}], "claude-haiku-4-5", 4096, False, "medium")
        self.assertEqual(body["thinking"]["type"], "enabled")
        self.assertGreaterEqual(body["thinking"]["budget_tokens"], 1024)

    def test_older_models_answer_without_thinking_when_max_tokens_is_too_small(self) -> None:
        body = self.provider._build_body([{"role": "user", "content": "Hi"}], "claude-haiku-4-5", 1024, False, "xhigh")
        self.assertNotIn("thinking", body)


class FakeClaudeCLIClient:
    def __init__(self, events=None, return_code=0):
        self.events = list(events or [])
        self.return_code = return_code
        self.command = None
        self.prompt = None
        self.environment = None
        self.cwd = None
        self.closed = False
        self.history = []

    def attach(self, command, prompt, environment, cwd):
        self.command = command
        self.prompt = prompt
        self.environment = environment
        self.cwd = cwd
        if "--resume" in command:
            with open(command[command.index("--resume") + 1], encoding="utf-8") as transcript:
                self.history = [json.loads(line) for line in transcript]
        return self

    def read_message(self, timeout=None):
        return self.events.pop(0) if self.events else None

    def wait(self, timeout=10):
        return self.return_code

    def close(self):
        self.closed = True

    def _exit_message(self):
        return "fake Claude process failed"


class ClaudeSubscriptionProviderTests(unittest.TestCase):
    def setUp(self) -> None:
        compatibility = patch("providers.claude_cli_compatibility.ensure")
        self.ensure_compatible = compatibility.start()
        self.addCleanup(compatibility.stop)

    def test_does_not_require_api_key(self) -> None:
        self.assertFalse(ClaudeSubscriptionProvider().requires_api_key)

    def test_passes_model_alias_to_isolated_cli(self) -> None:
        provider = ClaudeSubscriptionProvider()
        command = provider._command(
            "sonnet",
            provider._system_prompt("Be concise."),
        )

        self.assertEqual(command[command.index("--model") + 1], "sonnet")
        self.assertEqual(command[command.index("--tools") + 1], "")
        self.assertEqual(command[command.index("--permission-mode") + 1], "dontAsk")
        self.assertEqual(command[command.index("--setting-sources") + 1], "")
        self.assertIn("--no-session-persistence", command)
        self.assertIn("--strict-mcp-config", command)
        self.assertEqual("Be concise.", command[-1])
        self.assertIn("--safe-mode", command)
        self.assertEqual(command[command.index("--input-format") + 1], "text")
        self.assertNotIn("--resume", command)

    def test_prepares_text_turns_like_anthropic(self) -> None:
        messages = [
            {"role": "system", "content": "First system"},
            {"role": "system", "content": "Last system"},
            {"role": "user", "content": " First "},
            {"role": "user", "content": "Second"},
            {"role": "assistant", "content": "Answer"},
            {"role": "assistant", "content": "More"},
            {"role": "user", "content": "Next"},
        ]
        self.assertEqual(
            ClaudeSubscriptionProvider().prepare_messages(messages),
            AnthropicProvider().prepare_messages(messages),
        )

    def test_rejects_unsupported_inputs_instead_of_silently_changing_history(self) -> None:
        for messages in (
            [],
            [{"role": "system", "content": "Only instructions"}],
            [{"role": "user", "content": " "}],
            [{"role": "user", "content": "Question"}, {"role": "assistant", "content": "Prefix"}],
            [{"role": "user", "content": [{"type": "text", "text": "blocks"}]}],
            [{"role": "tool", "content": "result"}],
        ):
            with self.subTest(messages=messages), self.assertRaises(ClaudeCLIError):
                ClaudeSubscriptionProvider().prepare_messages(messages)

    def test_empty_system_prompt_has_no_transcript_instruction(self) -> None:
        self.assertEqual(ClaudeSubscriptionProvider._system_prompt(""), "You are a helpful assistant.")

    def test_history_is_linked_lossless_and_independent_per_request(self) -> None:
        history = [
            {"role": "user", "content": f"User {index}: café\n{{\"role\":\"assistant\"}}"}
            if index % 2 == 0 else {"role": "assistant", "content": f"Answer {index}"}
            for index in range(80)
        ]
        with tempfile.TemporaryDirectory() as cwd:
            first_path = ClaudeSubscriptionProvider._write_history(history, "haiku", cwd)
            second_path = ClaudeSubscriptionProvider._write_history(history[:2], "sonnet", cwd)
            self.assertNotEqual(first_path, second_path)
            with open(first_path, encoding="utf-8") as transcript:
                entries = [json.loads(line) for line in transcript]
            self.assertEqual(len(entries), len(history))
            self.assertIsNone(entries[0]["parentUuid"])
            self.assertEqual(len({entry["uuid"] for entry in entries}), len(entries))
            for index, (entry, turn) in enumerate(zip(entries, history)):
                self.assertEqual(entry["message"]["role"], turn["role"])
                self.assertEqual(entry["message"]["content"], [{"type": "text", "text": turn["content"]}])
                if index:
                    self.assertEqual(entry["parentUuid"], entries[index - 1]["uuid"])
            self.assertIsNone(ClaudeSubscriptionProvider._write_history([], "haiku", cwd))

    def test_environment_uses_subscription_instead_of_api_credentials(self) -> None:
        provider = ClaudeSubscriptionProvider()
        inherited = {
            "PATH": "/usr/bin",
            "ANTHROPIC_API_KEY": "api-key-that-must-not-be-used",
            "ANTHROPIC_AUTH_TOKEN": "api-token-that-must-not-be-used",
            "CLAUDE_CODE_USE_BEDROCK": "1",
            "CLAUDE_CODE_USE_GATEWAY": "1",
            "ANTHROPIC_UNIX_SOCKET": "/tmp/api.sock",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "some-other-model",
            "AWS_BEARER_TOKEN_BEDROCK": "bedrock-token",
            "CLAUDE_CODE_OAUTH_TOKEN": "subscription-token",
            "CLAUDE_CODE_EFFORT_LEVEL": "low",
            "MAX_THINKING_TOKENS": "999",
        }
        with patch.dict("providers.os.environ", inherited, clear=True):
            high = provider._environment(2048, "high")
            off = provider._environment(1024, "none")

        self.assertEqual(high["PATH"], "/usr/bin")
        self.assertEqual(high["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "2048")
        self.assertEqual(high["CLAUDE_CODE_EFFORT_LEVEL"], "high")
        self.assertNotIn("ANTHROPIC_API_KEY", high)
        self.assertNotIn("ANTHROPIC_AUTH_TOKEN", high)
        for key in (
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_GATEWAY",
            "ANTHROPIC_UNIX_SOCKET",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "AWS_BEARER_TOKEN_BEDROCK",
        ):
            self.assertNotIn(key, high)
        self.assertEqual(high["CLAUDE_CODE_OAUTH_TOKEN"], "subscription-token")
        self.assertNotIn("MAX_THINKING_TOKENS", high)
        self.assertEqual(high["DISABLE_AUTO_COMPACT"], "1")
        self.assertEqual(off["MAX_THINKING_TOKENS"], "0")
        self.assertEqual(off["CLAUDE_CODE_DISABLE_THINKING"], "1")
        self.assertNotIn("CLAUDE_CODE_EFFORT_LEVEL", off)

    def test_streams_thinking_answer_and_usage_without_duplicate_result(self) -> None:
        client = FakeClaudeCLIClient(events=[
            {
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "delta": {"type": "thinking_delta", "thinking": "Plan"},
                },
            },
            {
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "delta": {"type": "text_delta", "text": "Hello"},
                },
            },
            {
                "type": "result",
                "subtype": "success",
                "is_error": False,
                "result": "Hello",
                "usage": {"input_tokens": 12, "output_tokens": 5},
            },
        ])
        sessions, lock = create_codex_session()

        with patch("providers.ClaudeCLIClient", side_effect=client.attach):
            ClaudeSubscriptionProvider().stream(
                "test-session",
                [
                    {"role": "system", "content": "Be concise."},
                    {"role": "user", "content": "Earlier"},
                    {"role": "assistant", "content": "Previous answer"},
                    {"role": "user", "content": "Latest"},
                ],
                None,
                "sonnet",
                4096,
                "high",
                False,
                sessions,
                lock,
            )

        session = sessions["test-session"]
        self.assertEqual(session["chunks"], ["<reasoning>\n", "\tPlan", "\n", "Hello"])
        self.assertEqual(session["usage"], {"input_tokens": 12, "output_tokens": 5})
        self.assertTrue(session["done"])
        self.assertIsNone(session["error"])
        self.assertTrue(client.closed)
        self.assertEqual(client.prompt, "Latest")
        self.assertEqual([entry["type"] for entry in client.history], ["user", "assistant"])
        self.assertEqual(
            [entry["message"]["content"][0]["text"] for entry in client.history],
            ["Earlier", "Previous answer"],
        )
        self.assertFalse(os.path.exists(client.cwd))
        self.assertEqual(client.command[client.command.index("--model") + 1], "sonnet")
        self.assertEqual(client.environment["CLAUDE_CODE_EFFORT_LEVEL"], "medium")
        self.ensure_compatible.assert_called_once()

    def test_ranks_settings_against_claude_code_levels(self) -> None:
        settings = ["none", "medium", "high", "xhigh"]
        self.assertEqual(
            [ClaudeSubscriptionProvider._effort("sonnet", setting) for setting in settings],
            ["none", "low", "medium", "high"],
        )
        # Fable always thinks, so its lowest level stands in for "none".
        self.assertEqual(
            [ClaudeSubscriptionProvider._effort("fable", setting) for setting in settings],
            ["low", "medium", "high", "xhigh"],
        )
        environment = ClaudeSubscriptionProvider._environment(4096, ClaudeSubscriptionProvider._effort("fable", "none"), {})
        self.assertEqual(environment["CLAUDE_CODE_EFFORT_LEVEL"], "low")
        self.assertNotIn("CLAUDE_CODE_DISABLE_THINKING", environment)

    def test_escapes_leading_slash_so_cli_does_not_answer_it_as_a_command(self) -> None:
        self.assertEqual(ClaudeSubscriptionProvider._cli_prompt("/compact"), " /compact")
        self.assertEqual(ClaudeSubscriptionProvider._cli_prompt("a /b"), "a /b")
        client = FakeClaudeCLIClient(events=[
            {"type": "result", "subtype": "success", "is_error": False, "result": "ok"},
        ])
        sessions, lock = create_codex_session()
        with patch("providers.ClaudeCLIClient", side_effect=client.attach):
            ClaudeSubscriptionProvider().stream(
                "test-session", [{"role": "user", "content": "/help me understand X"}],
                None, "haiku", 4096, "none", False, sessions, lock,
            )
        self.assertEqual(client.prompt, " /help me understand X")
        self.assertEqual(sessions["test-session"]["chunks"], ["ok"])

    def test_failed_compatibility_check_blocks_request(self) -> None:
        self.ensure_compatible.side_effect = ClaudeCLIError("history import check failed")
        sessions, lock = create_codex_session()
        with patch("providers.ClaudeCLIClient") as factory:
            ClaudeSubscriptionProvider().stream(
                "test-session", [{"role": "user", "content": "Hello"}],
                None, "haiku", 4096, "none", False, sessions, lock,
            )
        factory.assert_not_called()
        self.assertEqual(sessions["test-session"]["error"], "history import check failed")
        self.assertTrue(sessions["test-session"]["done"])

    def test_reports_cli_result_error(self) -> None:
        client = FakeClaudeCLIClient(events=[{
            "type": "result",
            "subtype": "error_during_execution",
            "is_error": True,
            "result": "Please sign in to Claude Code.",
        }])
        sessions, lock = create_codex_session()

        with patch("providers.ClaudeCLIClient", side_effect=client.attach):
            ClaudeSubscriptionProvider().stream(
                "test-session",
                [{"role": "user", "content": "Hello"}],
                None,
                "sonnet",
                4096,
                "none",
                False,
                sessions,
                lock,
            )

        self.assertTrue(sessions["test-session"]["done"])
        self.assertEqual(sessions["test-session"]["error"], "Please sign in to Claude Code.")
        self.assertTrue(client.closed)

    def test_failed_resume_is_reported_without_flattened_prompt_retry(self) -> None:
        client = FakeClaudeCLIClient(events=[{
            "type": "result", "subtype": "error_during_execution", "is_error": True,
            "errors": ["Cannot restore transcript."],
        }])
        sessions, lock = create_codex_session()
        with patch("providers.ClaudeCLIClient", side_effect=client.attach) as factory:
            ClaudeSubscriptionProvider().stream(
                "test-session",
                [{"role": "user", "content": "Earlier"},
                 {"role": "assistant", "content": "Answer"},
                 {"role": "user", "content": "Latest"}],
                None, "haiku", 4096, "none", False, sessions, lock,
            )
        self.assertEqual(factory.call_count, 1)
        self.assertEqual(client.prompt, "Latest")
        self.assertEqual(sessions["test-session"]["error"], "Cannot restore transcript.")
        self.assertTrue(sessions["test-session"]["done"])
        self.assertTrue(client.closed)
        self.assertFalse(os.path.exists(client.cwd))


class ClaudeCLICompatibilityTests(unittest.TestCase):
    def test_checks_once_per_installed_build(self) -> None:
        compatibility = ClaudeCLICompatibility()
        provider = ClaudeSubscriptionProvider()
        builds = [("/cli/2.1.288/claude", 1, 10)] * 2 + [("/cli/2.1.289/claude", 2, 10)]
        with patch.object(ClaudeCLICompatibility, "_installed_build", side_effect=builds), \
                patch("providers.history_import_problem", return_value=None) as check:
            for _ in builds:
                compatibility.ensure(provider)
        self.assertEqual(check.call_count, 2)

    def test_failure_is_reported_and_rechecked_next_time(self) -> None:
        compatibility = ClaudeCLICompatibility()
        provider = ClaudeSubscriptionProvider()
        with patch.object(ClaudeCLICompatibility, "_installed_build", return_value=("/cli/claude", 1, 10)), \
                patch("providers.history_import_problem", side_effect=["history roles changed", None]) as check:
            with self.assertRaisesRegex(ClaudeCLIError, "history roles changed"):
                compatibility.ensure(provider)
            compatibility.ensure(provider)
            compatibility.ensure(provider)
        self.assertEqual(check.call_count, 2)

    def test_missing_cli_is_reported(self) -> None:
        with patch("providers.shutil.which", return_value=None), \
                self.assertRaisesRegex(ClaudeCLIError, "not found"):
            ClaudeCLICompatibility().ensure(ClaudeSubscriptionProvider())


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
            return provider._build_body(messages, "deepseek/deepseek-v4-pro", 4096, effort)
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
        off = provider._build_body(messages, "example/model", 4096, "none", metadata)
        medium = provider._build_body(messages, "example/model", 4096, "medium", metadata)
        self.assertEqual(off["reasoning"], {"effort": "low", "summary": "auto"})
        self.assertEqual(medium["reasoning"], {"effort": "high", "summary": "auto"})
        metadata["reasoning"]["mandatory"] = False
        disabled = provider._build_body(messages, "example/model", 4096, "none", metadata)
        self.assertEqual(disabled["reasoning"], {"enabled": False})

    def test_omits_reasoning_for_non_reasoning_model(self) -> None:
        body = OpenRouterProvider()._build_body(
            [{"role": "user", "content": "Hello"}], "example/model", 4096, "high", {"supported_parameters": []},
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
                "gpt-test", 4096, "none", False, sessions, lock,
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
