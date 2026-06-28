"""Thin proxy to a local Ollama server for the "Ask llama" chat.

Uses only the standard library (urllib) so it adds no dependencies. The backend
proxies the request so the browser never talks to Ollama directly (avoids CORS and
keeps the model/endpoint configurable server-side).
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request

from . import config

_TAGS_TIMEOUT = 5      # listing installed models is quick
_CHAT_TIMEOUT = 300    # a local model can take a while to generate

# The app draws accurate chord diagrams itself from a verified database, so the model
# only needs to teach/answer in words and NAME chords clearly.
SYSTEM_PROMPT = (
    "You are an expert guitar tutor helping a player learn songs. Be concise, "
    "practical, and encouraging.\n\n"
    "Refer to chords by their standard name (e.g. \"F#m7\", \"Cmaj7\", \"the IV chord, A\"). "
    "The app automatically draws an accurate fretboard diagram for every chord you name, "
    "so DO NOT try to write out fret numbers, tab, or ASCII chord shapes — just name the "
    "chord and explain how/where to use it (position, fingering tips, why it fits the "
    "song's key, alternatives). When asked for inversions or variations, list the chord "
    "names; the app shows the shapes."
)


def _post(path: str, payload: dict, timeout: int) -> dict:
    req = urllib.request.Request(
        config.OLLAMA_URL.rstrip("/") + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _get(path: str, timeout: int) -> dict:
    req = urllib.request.Request(config.OLLAMA_URL.rstrip("/") + path, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def list_models() -> list[str]:
    """Installed model names, or raise RuntimeError if Ollama is unreachable."""
    try:
        data = _get("/api/tags", _TAGS_TIMEOUT)
    except (urllib.error.URLError, OSError) as e:
        raise RuntimeError(f"Could not reach Ollama at {config.OLLAMA_URL}. Is it running?") from e
    return [m.get("name", "") for m in data.get("models", []) if m.get("name")]


def _pick_model() -> str:
    if config.OLLAMA_MODEL:
        return config.OLLAMA_MODEL
    models = list_models()
    if not models:
        raise RuntimeError("No Ollama models installed. Try: ollama pull llama3.1")
    return models[0]


def _context_message(context: dict | None) -> str | None:
    if not context:
        return None
    key = context.get("key")
    chords = context.get("chords") or []
    bits = []
    if key:
        bits.append(f"the key of {key}")
    if chords:
        bits.append("chords " + ", ".join(chords))
    if not bits:
        return None
    return "Context for this conversation: the current song is in " + "; uses ".join(bits) + "."


def ask(prompt: str, history: list[dict] | None = None, context: dict | None = None) -> str:
    """Send a chat turn to Ollama and return the assistant's reply text."""
    model = _pick_model()

    messages: list[dict] = [{"role": "system", "content": SYSTEM_PROMPT}]
    ctx = _context_message(context)
    if ctx:
        messages.append({"role": "system", "content": ctx})
    for turn in history or []:
        role = turn.get("role")
        content = turn.get("content")
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": content})
    messages.append({"role": "user", "content": prompt})

    try:
        data = _post("/api/chat", {"model": model, "messages": messages, "stream": False}, _CHAT_TIMEOUT)
    except (urllib.error.URLError, OSError) as e:
        raise RuntimeError(f"Could not reach Ollama at {config.OLLAMA_URL}. Is it running?") from e

    return (data.get("message") or {}).get("content", "").strip()
