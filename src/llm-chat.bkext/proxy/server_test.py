from email.message import Message
from io import BytesIO
import json
import unittest

from server import (
    CONFIG,
    MAX_REQUEST_BODY_BYTES,
    ProxyHandler,
    RequestError,
    ThreadingHTTPServer,
    normalize_chat_request,
    validate_config,
)


def valid_config() -> dict:
    return {
        "server": {"protocol": "http", "host": "127.0.0.1", "port": 3033},
        "pollingIntervalMs": 200,
        "requestDefaults": {"model": "test-model", "maxTokens": 4096},
        "models": [{"name": "test-model", "provider": "anthropic"}],
        "ui": {},
    }


class LocalServerTests(unittest.TestCase):
    def test_rejects_non_loopback_config(self) -> None:
        config = valid_config()
        config["server"]["host"] = "0.0.0.0"

        with self.assertRaisesRegex(RuntimeError, "loopback host"):
            validate_config(config)

    def test_uses_threaded_server_without_cors(self) -> None:
        self.assertTrue(ThreadingHTTPServer.daemon_threads)

        handler = ProxyHandler.__new__(ProxyHandler)
        response_headers = {}
        handler.send_response = lambda status: None
        handler.send_header = lambda name, value: response_headers.__setitem__(name, value)
        handler.end_headers = lambda: None
        handler.wfile = BytesIO()

        handler.send_json({"status": "ok"})

        self.assertNotIn("Access-Control-Allow-Origin", response_headers)
        self.assertEqual(json.loads(handler.wfile.getvalue()), {"status": "ok"})

    def test_rejects_oversized_request_before_reading_body(self) -> None:
        handler = ProxyHandler.__new__(ProxyHandler)
        headers = Message()
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = str(MAX_REQUEST_BODY_BYTES + 1)
        handler.headers = headers
        handler.rfile = None

        with self.assertRaisesRegex(RequestError, "too large") as error:
            handler.read_json_object()

        self.assertEqual(error.exception.status, 413)


class ChatRequestValidationTests(unittest.TestCase):
    def test_normalizes_valid_request(self) -> None:
        request = normalize_chat_request({
            "messages": [
                {"role": "user", "content": "Hello"},
                {"role": "assistant", "content": "  "},
            ],
            "model": " test-model ",
            "maxTokens": 100,
            "provider": "anthropic",
            "reasoningEffort": "HIGH",
            "anthropicPromptCaching": True,
            "apiKey": " secret ",
        })

        self.assertEqual(request["messages"], [{"role": "user", "content": "Hello"}])
        self.assertEqual(request["model"], "test-model")
        self.assertEqual(request["max_tokens"], 100)
        self.assertEqual(request["provider_name"], "anthropic")
        self.assertEqual(request["reasoning_effort"], "high")
        self.assertTrue(request["anthropic_prompt_caching"])
        self.assertEqual(request["api_key"], "secret")

    def test_resolves_provider_from_configured_models(self) -> None:
        model = CONFIG["models"][-1]
        request = normalize_chat_request({
            "messages": [{"role": "user", "content": "Hello"}],
            "model": model["name"].upper(),
        })

        self.assertEqual(request["provider_name"], model["provider"])

    def test_rejects_invalid_field_types(self) -> None:
        cases = [
            ({"messages": "hello"}, "messages must be an array"),
            ({"messages": ["hello"]}, r"messages\[0\] must be an object"),
            ({"messages": [{"role": "tool", "content": "hello"}]}, "role must be"),
            ({"messages": [{"role": "user", "content": 1}]}, "content must be a string"),
            ({"messages": [{"role": "user", "content": "hello"}], "maxTokens": True}, "maxTokens"),
            ({"messages": [{"role": "user", "content": "hello"}], "model": "unlisted-model"}, "Unknown model"),
            ({"messages": [{"role": "user", "content": "hello"}], "provider": []}, "provider"),
            ({"messages": [{"role": "user", "content": "hello"}], "apiKey": 123}, "apiKey"),
        ]

        for body, message in cases:
            with self.subTest(body=body):
                with self.assertRaisesRegex(RequestError, message):
                    normalize_chat_request(body)


if __name__ == "__main__":
    unittest.main()
