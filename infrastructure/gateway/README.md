# Nexora Edge API Gateway

Single entry point (`:8080`) built with `nginx:alpine` providing:
- Unified routing across Backend REST, WebSocket realtime, AI SSE streaming, Prompt Firewall, and LiteLLM Gateway
- Per-IP rate limiting (`limit_req_zone`)
- `X-Request-ID` generation and propagation
- Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `X-XSS-Protection`)
- Unbuffered SSE streaming (`proxy_buffering off`, `X-Accel-Buffering no`)

## Route Table

| Path | Upstream | Notes |
| --- | --- | --- |
| `GET /gateway/health` | Local NGINX | Returns `200 {"status":"ok","gateway":"nexora-nginx"}` |
| `/realtime` | `backend:4001` | WebSocket upgrade (`proxy_read_timeout 3600s`) |
| `/api/v1/boards/.*/ai/chat` | `backend:4001` | SSE streaming (`proxy_buffering off`, `120s` timeout) |
| `/api/v1/boards/.*/knowledge-base/ask` | `backend:4001` | SSE streaming (`proxy_buffering off`, `120s` timeout) |
| `/api/v1/` | `backend:4001` | General REST (`30r/s`, burst 60) |
| `/v1/security/` | `prompt-firewall:8090` | Strips `/v1/security/` prefix |
| `/v1/ai-gateway/` | `litellm:4000` | Strips `/v1/ai-gateway/` prefix, unbuffered |

## Local Usage

```bash
# Validate syntax
docker run --rm -v "${PWD}/gateway/nginx.conf:/etc/nginx/nginx.conf:ro" --add-host=host.docker.internal:host-gateway nginx:alpine nginx -t

# Start gateway
docker compose -f gateway/docker-compose.gateway.yaml up -d

# Health check
curl -i http://localhost:8080/gateway/health
```

## Async RAG Ingestion Design (Redis Streams)

To keep document upload latency `< 15s` (and decouple heavy PDF chunking/embedding from the HTTP request thread):

1. **Producer (`backend` or `ai`)**: On `POST /api/v1/boards/:boardId/knowledge-base/documents`, store the raw file in Cloudflare R2, persist the DB record with `status = PROCESSING`, and publish a message to Redis Stream `nexora:rag:ingest`:
   ```json
   { "document_id": "<uuid>", "board_id": "<uuid>", "r2_key": "<key>", "mime_type": "application/pdf", "uploaded_by": "<uuid>" }
   ```
2. **Consumer Group (`rag-workers`)**: Python AI workers read via `XREADGROUP GROUP rag-workers <worker-id> COUNT 5 BLOCK 5000 STREAMS nexora:rag:ingest >`:
   - Download from R2 -> parse & chunk -> scan chunks with `PromptFirewallService.ScanInput` -> embed via LiteLLM (`gemini-embedding-001`) -> upsert into `pgvector` (`document_chunks`).
   - Update DB record `status = READY` (or `FAILED` with error reason) and emit realtime WebSocket event via `/realtime`.
   - `XACK` only after DB commit; dead-letter after 3 retries to `nexora:rag:ingest:dlq`.
