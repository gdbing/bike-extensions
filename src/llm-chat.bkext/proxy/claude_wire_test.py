"""Opt-in compatibility test: real Claude CLI, synthetic data, localhost API only.

Run with LLM_CHAT_TEST_CLAUDE_CLI=1. No subscription credentials or quota are used.
This tests the CLI's request construction, not subscription-specific server behavior.
The proxy runs the smaller history_import_problem check automatically per CLI build.
"""

import json
import os
import shutil
import unittest

from claude_compat import (
    LOCAL_REPLY,
    conversation_turns,
    history_import_problem,
    local_messages_api,
    run_against_local_api,
    text_blocks,
)
from providers import ClaudeSubscriptionProvider


@unittest.skipUnless(os.environ.get("LLM_CHAT_TEST_CLAUDE_CLI") == "1", "real Claude CLI wire test is opt-in")
class ClaudeWireTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(shutil.which("claude"), "The configured Claude CLI must already be installed.")

    def test_runtime_history_import_check_passes(self):
        self.assertIsNone(history_import_problem(ClaudeSubscriptionProvider()))

    def test_real_cli_preserves_history_and_sends_only_latest_prompt(self):
        history = [
            {"role": "user" if index % 2 == 0 else "assistant",
             "content": f"Turn {index}: café / literal JSON {{\"role\": \"user\"}}"}
            for index in range(24)
        ]
        cases = [
            (history, "Answer only this final question."),
            ([dict(history[0], content="Edited first question"), history[1]], "Answer only this final question."),
            ([], "Answer only this final question."),
            (history[:2], "/compact"),
            ([], "/help me understand this"),
        ]
        provider = ClaudeSubscriptionProvider()
        with local_messages_api() as server:
            for previous, latest in cases:
                with self.subTest(history_length=len(previous), latest=latest):
                    result, requests = run_against_local_api(provider, server, previous, latest, "Be concise.")
                    self.assertEqual(result.returncode, 0, result.stderr + result.stdout[-3000:])
                    events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
                    results = [event for event in events if event.get("type") == "result"]
                    self.assertEqual(len(results), 1)
                    self.assertEqual(results[0]["result"], LOCAL_REPLY)
                    self.assertFalse(results[0]["is_error"])
                    self.assertEqual(len(requests), 1, "Expected one model call, not replayed historical turns")
                    body = requests[0]
                    turns = conversation_turns(body)
                    self.assertEqual([turn["role"] for turn in turns], [turn["role"] for turn in previous] + ["user"])
                    for sent, original in zip(turns[:-1], previous):
                        self.assertEqual(sent["content"], [{"type": "text", "text": original["content"]}])
                    final_text = text_blocks(turns[-1])
                    self.assertEqual(final_text[-1].strip(), latest)
                    self.assertNotIn("Turn 0:", "\n".join(final_text))
                    system = "\n".join(block["text"] for block in body["system"])
                    self.assertIn("Be concise.", system)
                    self.assertNotIn("JSON transcript", system)
                    self.assertFalse(body.get("tools"))


if __name__ == "__main__":
    unittest.main()
