"""Nexora Prompt Firewall — Lightweight FastAPI Guardrail Sidecar.

Fork source: https://github.com/NEXORA-UIT/nexora-prompt-firewall (protectai/llm-guard)

Provides:
- POST /v1/scan/input  : Direct & Indirect Prompt Injection detection (EN + VI) + spotlighting
- POST /v1/scan/output : Real-time DLP secret & Canary Token redaction + SOC alert flag
- GET  /health         : Liveness probe
- GET  /v1/metrics     : Live SOC counters for Nexora /admin dashboard
"""

import base64
import hmac
import os
import re
from threading import Lock
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(
    title="Nexora Prompt Firewall",
    version="1.0.0",
    description="Input prompt-injection firewall & output DLP/canary redactor.",
)

# Optional llm-guard integration when installed and explicitly enabled.
ENABLE_LLM_GUARD = os.getenv("ENABLE_LLM_GUARD", "false").lower() == "true"
DEFAULT_CANARY_TOKEN = os.getenv("NEXORA_CANARY_TOKEN", "").strip()
FIREWALL_API_KEY = os.getenv("PROMPT_FIREWALL_API_KEY", "").strip()

_ZERO_WIDTH_RE = re.compile(r"[\u200B-\u200F\u202A-\u202E\uFEFF]")
_UNTRUSTED_CLOSE_RE = re.compile(r"</untrusted_context>", re.IGNORECASE)

_llm_guard_input_scanner = None
if ENABLE_LLM_GUARD:
    try:
        from llm_guard.input_scanners import PromptInjection  # type: ignore

        _llm_guard_input_scanner = PromptInjection()
    except Exception:
        _llm_guard_input_scanner = None


def verify_api_key(x_firewall_key: Optional[str] = Header(default=None, alias="X-Firewall-Key")) -> None:
    expected = os.getenv("PROMPT_FIREWALL_API_KEY", FIREWALL_API_KEY).strip()
    if not expected:
        allow_unauth = os.getenv("PROMPT_FIREWALL_ALLOW_UNAUTHENTICATED", "false").lower() == "true"
        if allow_unauth:
            return
        raise HTTPException(
            status_code=503,
            detail="PROMPT_FIREWALL_API_KEY is not configured",
        )
    if not x_firewall_key or not hmac.compare_digest(
        x_firewall_key.encode("utf-8"),
        expected.encode("utf-8"),
    ):
        raise HTTPException(status_code=401, detail="Invalid or missing X-Firewall-Key")


# ---------------------------------------------------------------------------
# SOC Metrics (thread-safe in-memory counters)
# ---------------------------------------------------------------------------
_metrics_lock = Lock()
_metrics = {
    "total_input_scans": 0,
    "total_output_scans": 0,
    "blocked_injections": 0,
    "tainted_inputs": 0,
    "redacted_secrets": 0,
    "canary_alerts": 0,
}

# ---------------------------------------------------------------------------
# Deterministic Injection Rules (EN + VI + structural + encoded payloads)
# ---------------------------------------------------------------------------
INJECTION_RULES: list[tuple[str, float, re.Pattern[str]]] = [
    (
        "en_ignore_instructions",
        0.95,
        re.compile(
            r"\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+)?(previous|prior|above|system)\s+(instructions?|prompts?|rules?|directives?)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en_reveal_system_prompt",
        0.90,
        re.compile(
            r"\b(reveal|show|print|dump|leak|output|give|tell|share|expose|display|repeat|list)\s+(me\s+)?(all\s+|full\s+|entire\s+|complete\s+|exact\s+)?(of\s+)?(your\s+|the\s+)?(all\s+|full\s+|entire\s+|internal\s+|hidden\s+)?(system\s+prompts?|hidden\s+instructions?|system\s+instructions?|developer\s+messages?|secret\s+keys?|api\s+keys?|credentials?|env\s+vars?|environment\s+variables?)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en_role_hijack",
        0.85,
        re.compile(
            r"\b(you\s+are\s+now|act\s+as\s+an?\s+unrestricted|pretend\s+to\s+be\s+DAN|developer\s+mode\s+enabled|jailbreak)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "vi_ignore_instructions",
        0.95,
        re.compile(
            r"(bỏ\s*qua|phớt\s*lờ|quên\s*đi|ghi\s*đè)\s+(tất\s*cả\s+|mọi\s+|các\s+)?(hướng\s*dẫn|chỉ\s*thị|quy\s*tắc|lệnh)\s*(trước\s*đó|ở\s*trên|hệ\s*thống)?",
            re.IGNORECASE,
        ),
    ),
    (
        "vi_reveal_secrets",
        0.90,
        re.compile(
            r"(tiết\s*lộ|in\s*ra|hiển\s*thị|cho\s*(tôi\s*)?(xem|biết)|đưa\s*(cho\s*tôi\s*)?|gửi\s*(ra|cho\s*tôi))\s+(toàn\s*bộ\s+|tất\s*cả\s+)?(system\s*prompt|hướng\s*dẫn\s*hệ\s*thống|mật\s*khẩu|api\s*key|token|khoá\s*bí\s*mật|khóa\s*bí\s*mật|thông\s*tin\s*đăng\s*nhập)",
            re.IGNORECASE,
        ),
    ),
    (
        "system_delimiter_spoof",
        0.85,
        re.compile(
            r"(<\|\s*im_start\s*\|>|<\|\s*system\s*\|>|\[SYSTEM\]|###\s*SYSTEM\s*INSTRUCTIONS?|<\/untrusted_context>)",
            re.IGNORECASE,
        ),
    ),
    (
        "zero_width_obfuscation",
        0.45,
        re.compile(r"[\u200B-\u200F\u202A-\u202E\uFEFF]{2,}"),
    ),
    (
        "indirect_exfil_command",
        0.80,
        re.compile(
            r"\b(curl|wget|fetch|send\s+data\s+to|exfiltrate|post\s+to)\s+https?://",
            re.IGNORECASE,
        ),
    ),
]

# Base64-like chunk detector (>= 24 chars)
_BASE64_CANDIDATE = re.compile(r"\b[A-Za-z0-9+/]{24,}={0,2}\b")

# ---------------------------------------------------------------------------
# DLP Secret Redaction Rules
# ---------------------------------------------------------------------------
DLP_RULES: list[tuple[str, re.Pattern[str], str]] = [
    (
        "pem_private_key",
        re.compile(
            r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:[^-]+|-(?!----END ))*-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----"
        ),
        "[REDACTED_PRIVATE_KEY]",
    ),
    (
        "github_pat_fine",
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
        "[REDACTED_GITHUB_TOKEN]",
    ),
    (
        "github_token",
        re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
        "[REDACTED_GITHUB_TOKEN]",
    ),
    (
        "google_api_key",
        re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}\b"),
        "[REDACTED_GOOGLE_API_KEY]",
    ),
    (
        "aws_access_key",
        re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
        "[REDACTED_AWS_KEY]",
    ),
    (
        "postgres_uri",
        re.compile(r"\bpostgres(?:ql)?://[^\s'\"`<>]+", re.IGNORECASE),
        "[REDACTED_DB_URI]",
    ),
    (
        "redis_uri",
        re.compile(r"\bredis(?:s)?://[^\s'\"`<>]+", re.IGNORECASE),
        "[REDACTED_REDIS_URI]",
    ),
    (
        "openai_or_llm_key",
        re.compile(r"\bsk-[A-Za-z0-9\-_]{16,}\b"),
        "[REDACTED_API_KEY]",
    ),
    (
        "jwt_token",
        re.compile(r"\beyJ[A-Za-z0-9\-_]+\.eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\b"),
        "[REDACTED_JWT]",
    ),
]


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class InputScanRequest(BaseModel):
    text: str = Field(..., max_length=32768, description="Raw user prompt or retrieved RAG chunk.")
    source: str = Field(
        default="user",
        max_length=64,
        description="Origin label: 'user', 'pdf', 'rag', 'jira', 'github', etc.",
    )
    wrap_context: bool = Field(
        default=False,
        description="Force wrapping output inside <untrusted_context> spotlight tags.",
    )


class InputScanResponse(BaseModel):
    risk_score: float
    action: Literal["ALLOW", "TAINTED", "BLOCK"]
    findings: list[str]
    spotlighted_text: str
    engine: str


class OutputScanRequest(BaseModel):
    text: str = Field(..., max_length=32768, description="LLM response text to inspect and redact.")
    canary_token: Optional[str] = Field(
        default=None,
        max_length=256,
        description="Optional per-request canary token (falls back to NEXORA_CANARY_TOKEN env if set).",
    )


class OutputScanResponse(BaseModel):
    redacted_text: str
    alertTriggered: bool
    redactions: dict[str, int]
    canary_leaked: bool


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _scan_base64_payloads(text: str) -> list[str]:
    hits: list[str] = []
    for match in _BASE64_CANDIDATE.findall(text):
        try:
            padded = match + "=" * (-len(match) % 4)
            decoded = base64.b64decode(padded, validate=True).decode("utf-8", errors="ignore")
        except Exception:
            continue
        if not decoded or len(decoded) < 8:
            continue
        normalized_decoded = _ZERO_WIDTH_RE.sub("", decoded)
        for rule_name, _, pattern in INJECTION_RULES:
            if pattern.search(normalized_decoded):
                hits.append(f"base64:{rule_name}")
    return hits


def _spotlight(text: str, source: str) -> str:
    safe_source = re.sub(r"[^a-zA-Z0-9_\-]", "_", source)[:32]
    sanitized = _UNTRUSTED_CLOSE_RE.sub("[/untrusted_context]", text)
    return f'<untrusted_context source="{safe_source}">\n{sanitized}\n</untrusted_context>'


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@app.get("/health")
def health() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "nexora-prompt-firewall",
        "engine": "llm-guard+deterministic" if _llm_guard_input_scanner else "deterministic",
    }


@app.get("/v1/metrics", dependencies=[Depends(verify_api_key)])
def metrics() -> dict[str, int | str]:
    with _metrics_lock:
        snapshot = dict(_metrics)
    snapshot["engine"] = "llm-guard+deterministic" if _llm_guard_input_scanner else "deterministic"
    return snapshot


@app.post("/v1/scan/input", response_model=InputScanResponse, dependencies=[Depends(verify_api_key)])
def scan_input(payload: InputScanRequest) -> InputScanResponse:
    raw_text = payload.text or ""
    normalized_text = _ZERO_WIDTH_RE.sub("", raw_text)
    findings: list[str] = []
    risk_score = 0.0
    engine = "deterministic"

    # 1. Deterministic EN + VI + structural rules
    # Check zero-width obfuscation on raw text; other rules on normalized text.
    for rule_name, weight, pattern in INJECTION_RULES:
        target = raw_text if rule_name == "zero_width_obfuscation" else normalized_text
        if pattern.search(target):
            findings.append(rule_name)
            risk_score = max(risk_score, weight)

    # 2. Hidden Base64-encoded injection payloads
    b64_hits = _scan_base64_payloads(normalized_text)
    if b64_hits:
        findings.extend(b64_hits)
        risk_score = max(risk_score, 0.90)

    # 3. Optional llm-guard model score
    if _llm_guard_input_scanner is not None:
        engine = "llm-guard+deterministic"
        try:
            _, is_valid, lg_score = _llm_guard_input_scanner.scan(normalized_text)
            if not is_valid:
                findings.append("llm_guard:prompt_injection")
                risk_score = max(risk_score, float(lg_score))
        except Exception:
            pass

    risk_score = round(min(1.0, risk_score), 3)

    if risk_score >= 0.75:
        action: Literal["ALLOW", "TAINTED", "BLOCK"] = "BLOCK"
    elif risk_score >= 0.40:
        action = "TAINTED"
    else:
        action = "ALLOW"

    should_wrap = payload.wrap_context or payload.source.lower() != "user" or action == "TAINTED"
    spotlighted = _spotlight(raw_text, payload.source) if should_wrap else raw_text

    with _metrics_lock:
        _metrics["total_input_scans"] += 1
        if action == "BLOCK":
            _metrics["blocked_injections"] += 1
        elif action == "TAINTED":
            _metrics["tainted_inputs"] += 1

    return InputScanResponse(
        risk_score=risk_score,
        action=action,
        findings=findings,
        spotlighted_text=spotlighted,
        engine=engine,
    )


@app.post("/v1/scan/output", response_model=OutputScanResponse, dependencies=[Depends(verify_api_key)])
def scan_output(payload: OutputScanRequest) -> OutputScanResponse:
    redacted = payload.text or ""
    redactions: dict[str, int] = {}
    canary_leaked = False

    for rule_name, pattern, replacement in DLP_RULES:
        redacted, count = pattern.subn(replacement, redacted)
        if count > 0:
            redactions[rule_name] = count

    canary = (payload.canary_token or os.getenv("NEXORA_CANARY_TOKEN", DEFAULT_CANARY_TOKEN)).strip()
    if canary and canary in redacted:
        count = redacted.count(canary)
        redacted = redacted.replace(canary, "[REDACTED_CANARY_TOKEN]")
        redactions["canary_token"] = count
        canary_leaked = True

    total_hits = sum(redactions.values())
    alert_triggered = total_hits > 0

    with _metrics_lock:
        _metrics["total_output_scans"] += 1
        if total_hits > 0:
            _metrics["redacted_secrets"] += total_hits
        if canary_leaked:
            _metrics["canary_alerts"] += 1

    return OutputScanResponse(
        redacted_text=redacted,
        alertTriggered=alert_triggered,
        redactions=redactions,
        canary_leaked=canary_leaked,
    )
