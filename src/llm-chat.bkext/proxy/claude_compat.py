"""Check Claude Code's history import against a localhost fake Messages API.

The `claude` provider imports outline history through Claude Code's internal
JSONL transcript format. A format change can make the CLI drop turns without
reporting an error, so each installed CLI build is checked before use. The
check uses synthetic data, a dummy API key, and a private config directory: no
subscription credentials or quota are involved.
"""

import json
import os
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, Iterator, List, Optional, Tuple

LOCAL_REPLY = "LOCAL_REPLY"
CHECK_TIMEOUT_SECONDS = 45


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
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": LOCAL_REPLY}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None},
             "usage": {"output_tokens": 3}},
            {"type": "message_stop"},
        ]
        for event in events:
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
        self.wfile.flush()


@contextmanager
def local_messages_api() -> Iterator[ThreadingHTTPServer]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), LocalMessagesAPI)
    server.requests = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)


def run_against_local_api(
    provider,
    server: ThreadingHTTPServer,
    previous: List[Dict[str, str]],
    latest: str,
    system_prompt: str,
) -> Tuple[subprocess.CompletedProcess, List[Dict[str, object]]]:
    """Run one provider-built CLI request and return the process and API request bodies."""
    with tempfile.TemporaryDirectory(prefix="llm-chat-claude-check-") as cwd:
        prepared = provider.prepare_messages(previous + [{"role": "user", "content": latest}])
        transcript = provider._write_history(prepared["conversation"][:-1], "haiku", cwd)
        # Never inherit account, endpoint, cloud, or OAuth configuration here.
        isolated = {key: os.environ[key] for key in ("PATH", "TMPDIR", "LANG") if key in os.environ}
        environment = provider._environment(512, "none", isolated)
        environment.update({
            "CLAUDE_CONFIG_DIR": os.path.join(cwd, "config"),
            "ANTHROPIC_API_KEY": "local-test-key-not-a-credential",
            "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{server.server_port}",
        })
        server.requests.clear()
        result = subprocess.run(
            provider._command("haiku", provider._system_prompt(system_prompt), transcript),
            input=provider._cli_prompt(latest), text=True, capture_output=True,
            cwd=cwd, env=environment, timeout=CHECK_TIMEOUT_SECONDS,
        )
        return result, list(server.requests)


def conversation_turns(request: Dict[str, object]) -> List[Dict[str, object]]:
    """Return the request's user and assistant turns.

    Newer CLI builds add mid-conversation `system` turns (effort changes,
    environment context). Those carry no outline history, so they are skipped.
    """
    return [turn for turn in request.get("messages", []) if turn.get("role") != "system"]


def text_blocks(turn: Dict[str, object]) -> List[str]:
    """Return a turn's text, whether content is a string or a list of blocks."""
    content = turn.get("content", [])
    if isinstance(content, str):
        return [content]
    return [block.get("text") for block in content if block.get("type") == "text"]


def history_import_problem(provider) -> Optional[str]:
    """Return why outline history would not reach the model intact, or None."""
    previous = [
        {"role": "user", "content": "First question: café {\"role\": \"assistant\"}"},
        {"role": "assistant", "content": "First answer"},
        {"role": "user", "content": "Second question"},
        {"role": "assistant", "content": "Second answer"},
    ]
    latest = "/final question"
    with local_messages_api() as server:
        result, requests = run_against_local_api(provider, server, previous, latest, "Be concise.")
    if result.returncode != 0:
        detail = (result.stderr.strip() or result.stdout.strip())[-500:]
        return f"the CLI exited with status {result.returncode}: {detail}"
    if len(requests) != 1:
        return f"expected one model request, saw {len(requests)}"
    turns = conversation_turns(requests[0])
    expected_roles = [turn["role"] for turn in previous] + ["user"]
    if [turn.get("role") for turn in turns] != expected_roles:
        return f"history roles were {[turn.get('role') for turn in turns]}, expected {expected_roles}"
    for sent, original in zip(turns, previous):
        if sent.get("content") != [{"type": "text", "text": original["content"]}]:
            return "history message content changed during import"
    final_text = text_blocks(turns[-1])
    if not final_text or final_text[-1].strip() != latest:
        return "the latest user message did not reach the model unchanged"
    system = "\n".join(block.get("text", "") for block in requests[0].get("system", []))
    if "Be concise." not in system:
        return "the system prompt did not reach the model"
    if requests[0].get("tools"):
        return "tools were sent despite --tools \"\""
    return None
