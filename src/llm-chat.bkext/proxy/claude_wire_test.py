"""Opt-in compatibility test: real Claude CLI, synthetic data, localhost API only.

Run with LLM_CHAT_TEST_CLAUDE_CLI=1. No subscription credentials or quota are used.
This tests the CLI's request construction, not subscription-specific server behavior.
"""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from providers import ClaudeSubscriptionProvider


class LocalMessagesAPI(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.startswith("/v1/messages/count_tokens"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"input_tokens":100}')
            return
        if not self.path.startswith("/v1/messages"):
            self.send_error(404)
            return
        self.server.requests.append(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        events = [
            {"type": "message_start", "message": {
                "id": "msg_local_test", "type": "message", "role": "assistant",
                "model": body["model"], "content": [], "stop_reason": None,
                "stop_sequence": None, "usage": {"input_tokens": 100, "output_tokens": 0},
            }},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "LOCAL_REPLY"}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None},
             "usage": {"output_tokens": 3}},
            {"type": "message_stop"},
        ]
        for event in events:
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
        self.wfile.flush()


@unittest.skipUnless(os.environ.get("LLM_CHAT_TEST_CLAUDE_CLI") == "1", "real Claude CLI wire test is opt-in")
class ClaudeWireTests(unittest.TestCase):
    def test_real_cli_preserves_history_and_sends_only_latest_prompt(self):
        self.assertIsNotNone(shutil.which("claude"), "The configured Claude CLI must already be installed.")
        server = ThreadingHTTPServer(("127.0.0.1", 0), LocalMessagesAPI)
        server.requests = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        history = [
            {"role": "user" if index % 2 == 0 else "assistant",
             "content": f"Turn {index}: café / literal JSON {{\"role\": \"user\"}}"}
            for index in range(24)
        ]
        cases = [history, [dict(history[0], content="Edited first question"), history[1]], []]
        for previous in cases:
            with self.subTest(history_length=len(previous)), tempfile.TemporaryDirectory(prefix="llm-chat-wire-") as cwd:
                provider = ClaudeSubscriptionProvider()
                latest = "Answer only this final question."
                prepared = provider.prepare_messages(previous + [{"role": "user", "content": latest}])
                transcript = provider._write_history(prepared["conversation"][:-1], "haiku", cwd)
                # Never inherit account, endpoint, cloud, or OAuth configuration in this test.
                isolated = {key: os.environ[key] for key in ("PATH", "TMPDIR", "LANG") if key in os.environ}
                with patch.dict(os.environ, isolated, clear=True):
                    environment = provider._environment(512, "none")
                environment.update({
                    "CLAUDE_CONFIG_DIR": os.path.join(cwd, "config"),
                    "ANTHROPIC_API_KEY": "local-test-key-not-a-credential",
                    "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{server.server_port}",
                })
                server.requests.clear()
                result = subprocess.run(
                    provider._command("haiku", provider._system_prompt("Be concise."), transcript),
                    input=latest, text=True, capture_output=True, cwd=cwd, env=environment, timeout=45,
                )
                self.assertEqual(result.returncode, 0, result.stderr + result.stdout[-3000:])
                events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
                results = [event for event in events if event.get("type") == "result"]
                self.assertEqual(len(results), 1)
                self.assertEqual(results[0]["result"], "LOCAL_REPLY")
                self.assertFalse(results[0]["is_error"])
                self.assertEqual(len(server.requests), 1, "Expected one model call, not replayed historical turns")
                body = server.requests[0]
                turns = body["messages"]
                self.assertEqual([turn["role"] for turn in turns], [turn["role"] for turn in previous] + ["user"])
                for sent, original in zip(turns[:-1], previous):
                    self.assertEqual(sent["content"], [{"type": "text", "text": original["content"]}])
                final_text = [block["text"] for block in turns[-1]["content"] if block["type"] == "text"]
                self.assertEqual(final_text[-1], latest)
                self.assertNotIn("Turn 0:", "\n".join(final_text))
                system = "\n".join(block["text"] for block in body["system"])
                self.assertIn("Be concise.", system)
                self.assertNotIn("JSON transcript", system)
                self.assertFalse(body.get("tools"))


if __name__ == "__main__":
    unittest.main()
