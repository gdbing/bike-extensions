from pathlib import Path
import threading
import unittest
from unittest.mock import ANY, patch

from providers import (
    AnthropicProvider,
    OpenAIProvider,
    OpenRouterProvider,
    UPSTREAM_TIMEOUT_SECONDS,
)


FIXTURES_PATH = Path(__file__).resolve().parent / "fixtures"


class StreamResponse:
    def __init__(self, content: str):
        self.lines = [line.encode() for line in content.splitlines(keepends=True)]

    @classmethod
    def from_fixture(cls, name: str):
        return cls((FIXTURES_PATH / name).read_text(encoding="utf-8"))

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def __iter__(self):
        return iter(self.lines)


def create_session():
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


class ProviderStreamingTests(unittest.TestCase):
    def stream_fixture(self, provider, fixture_name: str):
        sessions, lock = create_session()
        response = StreamResponse.from_fixture(fixture_name)
        if isinstance(provider, OpenRouterProvider):
            provider._reasoning_metadata = lambda _model, _api_key: None
        with patch("providers.urlopen", return_value=response) as mocked_urlopen:
            provider.stream(
                "test-session",
                [{"role": "user", "content": "Hello"}],
                "test-key",
                "test-model",
                100,
                None,
                "none",
                False,
                sessions,
                lock,
            )

        mocked_urlopen.assert_called_once_with(ANY, timeout=UPSTREAM_TIMEOUT_SECONDS)
        return sessions["test-session"]

    def test_anthropic_success_merges_usage_and_completes(self) -> None:
        session = self.stream_fixture(AnthropicProvider(), "anthropic-success.sse")

        self.assertEqual(session["chunks"], ["Hello", "!"])
        self.assertTrue(session["done"])
        self.assertIsNone(session["error"])
        self.assertEqual(session["usage"], {"input_tokens": 12, "output_tokens": 7})

    def test_anthropic_streams_summarized_thinking_as_reasoning_rows(self) -> None:
        session = self.stream_fixture(AnthropicProvider(), "anthropic-reasoning-success.sse")

        self.assertEqual(
            session["chunks"],
            ["<reasoning>\n", "\tCheck one\n\tCheck two", "\n", "Answer"],
        )

    def test_anthropic_surfaces_mid_stream_error(self) -> None:
        session = self.stream_fixture(AnthropicProvider(), "anthropic-error.sse")

        self.assertTrue(session["done"])
        self.assertEqual(session["error"], "Overloaded (overloaded_error)")
        self.assertEqual(session["usage"], {"input_tokens": 12, "output_tokens": 1})

    def test_openai_success_collects_usage_and_completes(self) -> None:
        session = self.stream_fixture(OpenAIProvider(), "openai-success.sse")

        self.assertEqual(session["chunks"], ["Hello", "!"])
        self.assertTrue(session["done"])
        self.assertIsNone(session["error"])
        self.assertEqual(
            session["usage"],
            {"input_tokens": 9, "output_tokens": 4, "total_tokens": 13},
        )

    def test_openai_streams_reasoning_summary_before_answer(self) -> None:
        session = self.stream_fixture(OpenAIProvider(), "openai-reasoning-success.sse")

        self.assertEqual(
            session["chunks"],
            ["<reasoning>\n", "\tCheck one\n\tCheck two", "\n", "Answer"],
        )

    def test_openai_surfaces_error_event(self) -> None:
        session = self.stream_fixture(OpenAIProvider(), "openai-error.sse")

        self.assertEqual(session["chunks"], ["Partial"])
        self.assertTrue(session["done"])
        self.assertEqual(session["error"], "Generation failed (server_error)")

    def test_openrouter_supports_current_responses_events(self) -> None:
        session = self.stream_fixture(OpenRouterProvider(), "openrouter-success.sse")

        self.assertEqual(session["chunks"], ["Once", " upon"])
        self.assertTrue(session["done"])
        self.assertIsNone(session["error"])
        self.assertEqual(
            session["usage"],
            {"input_tokens": 12, "output_tokens": 45, "total_tokens": 57},
        )

    def test_openrouter_streams_reasoning_summary_before_answer(self) -> None:
        session = self.stream_fixture(OpenRouterProvider(), "openrouter-reasoning-success.sse")

        self.assertEqual(
            session["chunks"],
            ["<reasoning>\n", "\tCheck one\n\tCheck two", "\n", "Answer"],
        )

    def test_openrouter_surfaces_failed_response(self) -> None:
        session = self.stream_fixture(OpenRouterProvider(), "openrouter-error.sse")

        self.assertEqual(session["chunks"], ["Partial"])
        self.assertTrue(session["done"])
        self.assertEqual(
            session["error"],
            "Provider authentication failed (authentication)",
        )

    def test_malformed_event_becomes_protocol_error(self) -> None:
        sessions, lock = create_session()
        response = StreamResponse("data: {not-json}\n\n")
        with patch("providers.urlopen", return_value=response):
            OpenAIProvider().stream(
                "test-session",
                [{"role": "user", "content": "Hello"}],
                "test-key",
                "test-model",
                100,
                None,
                "none",
                False,
                sessions,
                lock,
            )

        session = sessions["test-session"]
        self.assertTrue(session["done"])
        self.assertEqual(session["error"], "Provider stream contained invalid JSON")

    def test_stream_without_terminal_event_becomes_protocol_error(self) -> None:
        sessions, lock = create_session()
        response = StreamResponse(
            'data: {"type":"response.output_text.delta","delta":"Partial"}\n\n'
        )
        with patch("providers.urlopen", return_value=response):
            OpenAIProvider().stream(
                "test-session",
                [{"role": "user", "content": "Hello"}],
                "test-key",
                "test-model",
                100,
                None,
                "none",
                False,
                sessions,
                lock,
            )

        session = sessions["test-session"]
        self.assertEqual(session["chunks"], ["Partial"])
        self.assertTrue(session["done"])
        self.assertEqual(
            session["error"],
            "Provider stream ended before a completion event",
        )


if __name__ == "__main__":
    unittest.main()
