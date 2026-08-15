import json
import base64
import tempfile
import unittest
from unittest.mock import ANY, patch

from providers import (
    AnthropicProvider,
    OpenAICodexProvider,
    OpenAIProvider,
    OpenRouterProvider,
    UPSTREAM_TIMEOUT_SECONDS,
    _refresh_codex_token,
    borrow_codex_key,
    merge_same_role_runs,
)
from server import (
    CONFIG,
    get_provider_for_model,
    get_request_api_key,
    strip_json_comments,
    validate_config,
)


class FakeJsonResponse:
    def __init__(self, value: dict):
        self.value = value

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def read(self) -> bytes:
        return json.dumps(self.value).encode()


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
            "ui": {"showErrorsInOutline": True},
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


class OpenAICodexProviderTests(unittest.TestCase):
    def test_does_not_require_api_key(self) -> None:
        provider = OpenAICodexProvider()

        self.assertFalse(provider.requires_api_key)

    def test_headers_use_borrowed_codex_token_and_account_id(self) -> None:
        provider = OpenAICodexProvider()

        with patch("providers.borrow_codex_key", return_value=("token-123", "account-456")):
            self.assertEqual(
                provider._headers(None),
                {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer token-123",
                    "ChatGPT-Account-ID": "account-456",
                },
            )

    def test_body_omits_none_reasoning_effort(self) -> None:
        provider = OpenAICodexProvider()

        body = provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "gpt-5.5",
            100,
            None,
            "none",
        )

        self.assertNotIn("reasoning", body)

    def test_body_disables_store_for_codex_backend(self) -> None:
        provider = OpenAICodexProvider()

        body = provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "gpt-5.5",
            100,
            None,
            "none",
        )

        self.assertEqual(body["store"], False)

    def test_body_omits_max_output_tokens_for_codex_backend(self) -> None:
        provider = OpenAICodexProvider()

        body = provider._build_body(
            [{"role": "user", "content": "Hello"}],
            "gpt-5.5",
            100,
            None,
            "none",
        )

        self.assertNotIn("max_output_tokens", body)

    def test_borrows_current_codex_auth_schema_without_auth_mode(self) -> None:
        payload = base64.urlsafe_b64encode(json.dumps({"exp": 4102444800}).encode()).decode().rstrip("=")
        access_token = f"header.{payload}.signature"
        with tempfile.TemporaryDirectory() as codex_home:
            with open(f"{codex_home}/auth.json", "w", encoding="utf-8") as handle:
                json.dump(
                    {
                        "tokens": {
                            "access_token": access_token,
                            "refresh_token": "refresh-token",
                            "id_token": "id-token",
                            "account_id": "account-id",
                        }
                    },
                    handle,
                )

            with patch.dict("os.environ", {"CODEX_HOME": codex_home}):
                borrowed_access_token, account_id = borrow_codex_key()

        self.assertEqual(borrowed_access_token, access_token)
        self.assertEqual(account_id, "account-id")

    def test_refresh_request_has_bounded_timeout(self) -> None:
        with patch(
            "providers.urlopen",
            return_value=FakeJsonResponse({"access_token": "new-token"}),
        ) as mocked_urlopen:
            result = _refresh_codex_token("refresh-token")

        self.assertEqual(result, {"access_token": "new-token"})
        mocked_urlopen.assert_called_once_with(ANY, timeout=UPSTREAM_TIMEOUT_SECONDS)


if __name__ == "__main__":
    unittest.main()
