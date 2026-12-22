"""Minimal async client for the Gemini **Interactions API** (POST /v1beta/interactions).

Shapes used (from the official docs, checked 2026-12-01):
- request: {"model", "system_instruction", "input": [content...] | [function_result...],
            "tools": [{"type": "function", "name", "description", "parameters"}],
            "generation_config": {"thinking_level", "max_output_tokens"},
            "previous_interaction_id", "store"}
- content items: {"type": "text", "text"} | {"type": "audio", "data": <b64>, "mime_type"}
- response: {"id", "status", "steps": [{"type": "model_output", "content": [{"type": "text", ...}]},
                                       {"type": "function_call", "id", "name", "arguments"}, ...]}
- function result: {"type": "function_result", "name", "call_id", "result": [{"type": "text", ...}]}
- TTS: model *-tts, "response_format": {"type": "audio"},
       "generation_config": {"speech_config": [{"voice": "Kore"}]}; audio in steps[].content[].data (WAV)
Parsing is defensive because the API is new: unknown step types are ignored.
"""

from __future__ import annotations

import base64
import json
import logging
from typing import Any

import httpx

log = logging.getLogger(__name__)

BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
API_REVISION = "2026-05-20"  # value used by the docs' examples
INPUT_STEP_TYPES = {"user_input", "function_result", "text", "audio"}
STATUS_NETWORK = 599  # pseudo status: connection error before an HTTP response (retryable)
STATUS_TIMEOUT = 598  # pseudo status: timed out (not retried: the user already waited)


class GeminiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"Gemini HTTP {status}: {message}")
        self.status = status
        self.message = message


class GeminiClient:
    """Keeps one HTTP connection pool open (TLS handshakes are slow on a Pi Zero)."""

    def __init__(self, api_key: str, timeout: float = 45.0,
                 transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.api_key = api_key
        self.timeout = timeout
        self.transport = transport
        self._http: httpx.AsyncClient | None = None

    def _client(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(timeout=self.timeout, transport=self.transport,
                                           limits=httpx.Limits(keepalive_expiry=60))
        return self._http

    async def aclose(self) -> None:
        if self._http is not None:
            await self._http.aclose()
            self._http = None

    async def create(self, body: dict[str, Any]) -> dict[str, Any]:
        headers = {"x-goog-api-key": self.api_key, "Content-Type": "application/json",
                   "Api-Revision": API_REVISION}
        try:
            r = await self._client().post(f"{BASE_URL}/interactions", headers=headers, json=body)
        except httpx.TimeoutException as e:
            raise GeminiError(STATUS_TIMEOUT, f"hết thời gian chờ ({type(e).__name__})") from e
        except httpx.TransportError as e:  # connection dropped / refused / DNS ...
            raise GeminiError(STATUS_NETWORK, f"{type(e).__name__}: {e}") from e
        if r.status_code != 200:
            try:
                msg = r.json().get("error", {}).get("message", r.text)
            except ValueError:
                msg = r.text
            raise GeminiError(r.status_code, str(msg)[:500])
        return r.json()


def _new_steps(resp: dict[str, Any]) -> list[dict[str, Any]]:
    """Steps produced after the last input step (the response may echo earlier steps)."""
    steps = resp.get("steps") or []
    last_input = -1
    for i, s in enumerate(steps):
        if s.get("type") in INPUT_STEP_TYPES:
            last_input = i
    return steps[last_input + 1:]


def response_text(resp: dict[str, Any]) -> str:
    parts: list[str] = []
    for s in _new_steps(resp):
        if s.get("type") != "model_output":
            continue
        content = s.get("content") or []
        if isinstance(content, str):
            parts.append(content)
            continue
        for c in content:
            if c.get("type") == "text" and c.get("text"):
                parts.append(c["text"])
    return "".join(parts).strip()


def function_calls(resp: dict[str, Any]) -> list[dict[str, Any]]:
    out = []
    for s in _new_steps(resp):
        if s.get("type") != "function_call":
            continue
        args = s.get("arguments") or {}
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                args = {}
        out.append({"id": s.get("id"), "name": s.get("name"), "arguments": args})
    return out


def response_audio(resp: dict[str, Any]) -> tuple[bytes, str] | None:
    for s in resp.get("steps") or []:
        for c in s.get("content") or []:
            if isinstance(c, dict) and c.get("type") == "audio" and c.get("data"):
                return base64.b64decode(c["data"]), c.get("mime_type") or "audio/wav"
    return None
