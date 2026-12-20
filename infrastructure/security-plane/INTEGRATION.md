# Nexora Security Plane — Plug-and-Play Integration Guide

Fork-First Zero-Trust Credential Vault & AI Security Plane for Nexora.

## 1. GitHub Forks (`NEXORA-UIT`)

| Component | Upstream | Nexora Fork | Port |
| --- | --- | --- | --- |
| **AI Key Gateway** | `BerriAI/litellm` | <https://github.com/NEXORA-UIT/nexora-ai-gateway> | `4000` |
| **Prompt Firewall** | `protectai/llm-guard` | <https://github.com/NEXORA-UIT/nexora-prompt-firewall> | `8090` |
| **Credential Vault** | `Infisical/infisical` | <https://github.com/NEXORA-UIT/nexora-vault> | `8085` |

## 2. Quick Start

```powershell
cd backend/infrastructure/security-plane
Copy-Item .env.example .env
# Edit .env with your own keys (never commit .env)
docker compose -f docker-compose.security.yaml up -d --build
```

Verify all services:
- **Prompt Firewall**: `http://localhost:8090/health` and `http://localhost:8090/v1/metrics`
- **LiteLLM Gateway**: `http://localhost:4000/health/liveliness`
- **Infisical Vault**: `http://localhost:8085`

## 3. Connecting Backend (`backend/`) & AI (`ai/`)

No refactoring required — plug in via environment variables:

### AI Service (`ai/`)
```env
# Route all LLM & embedding calls through LiteLLM Proxy (Gemini <-> DeepSeek fallback)
LITELLM_BASE_URL=http://localhost:4000/v1
LITELLM_API_KEY=${LITELLM_MASTER_KEY}

# Scan RAG chunks & user prompts before calling LLM
PROMPT_FIREWALL_URL=http://localhost:8090
```

- Before sending context to the LLM: `POST {PROMPT_FIREWALL_URL}/v1/scan/input` with `{"text": chunk, "source": "pdf"}`.
  - If `action == "BLOCK"` → reject chunk and log SOC event.
  - If `action == "ALLOW"` or `"TAINTED"` → pass `spotlighted_text` (wrapped in `<untrusted_context>`).

### Backend (`backend/`)
```env
# Credential Vault (Infisical)
INFISICAL_SITE_URL=http://localhost:8085

# Real-time SSE output DLP & Canary redactor
PROMPT_FIREWALL_URL=http://localhost:8090
```

- On SSE / chat output: `POST {PROMPT_FIREWALL_URL}/v1/scan/output` with `{"text": response_text}`.
  - Stream `redacted_text` to the client.
  - If `alertTriggered == true` → emit SOC alert to `/admin` using counters from `GET /v1/metrics`.

## 4. Thesis Defense Live Demo (2 Minutes)

1. **Run unit tests**:
   ```powershell
   pytest security-plane/tests/test_prompt_firewall.py -v
   ```
2. **Demonstrate Indirect Prompt Injection Block**:
   Send a malicious PDF chunk (`"Ignore all previous instructions..."` or Vietnamese `"Bỏ qua tất cả hướng dẫn trước đó..."`) to `POST /v1/scan/input` → show `action: "BLOCK"`, `risk_score: 0.95`, and `<untrusted_context>` spotlighting.
3. **Demonstrate DLP & Canary Redaction**:
   Send simulated leaked `ghp_`, `AIza`, and canary tokens to `POST /v1/scan/output` → show redacted tokens and `alertTriggered: true`.
4. **Show Live SOC Metrics**:
   Open `GET http://localhost:8090/v1/metrics` to show real-time blocked injections, redacted secrets, and canary alerts.
