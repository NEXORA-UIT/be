import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INFRA_DIR = path.resolve(__dirname, '../..');
const ROOT = path.resolve(INFRA_DIR, '../..');
const CONTAINER_NAME = `nexora-gateway-e2e-${Date.now()}`;

const children = [];
function startProc(cmd, args, cwd, env, name) {
  const proc = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  proc.stdout.on('data', (d) => logs.push(d.toString()));
  proc.stderr.on('data', (d) => logs.push(d.toString()));
  children.push({ proc, name, logs });
  return proc;
}

async function waitForUrl(url, label, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${label} did not respond at ${url} within ${timeoutMs}ms`);
}

try {
  // 1. Start live Backend on port 4001
  startProc(
    'node',
    ['--env-file-if-exists=.env.local', 'dist/server.js'],
    path.join(ROOT, 'backend'),
    { PORT: '4001' },
    'backend',
  );
  await waitForUrl('http://127.0.0.1:4001/api/docs', 'Backend');

  // 2. Start real NGINX Gateway container on 127.0.0.1:8080
  execSync(
    `docker run -d --rm --name ${CONTAINER_NAME} -p 127.0.0.1:8080:8080 ` +
      `-v "${path.join(INFRA_DIR, 'gateway', 'nginx.conf')}:/etc/nginx/nginx.conf:ro" ` +
      `--add-host=host.docker.internal:host-gateway nginx:1.27-alpine`,
    { stdio: 'pipe' },
  );
  await waitForUrl('http://127.0.0.1:8080/gateway/health', 'NGINX Gateway');

  // Test 1: /gateway/health + X-Request-ID propagation
  const healthRes = await fetch('http://127.0.0.1:8080/gateway/health', {
    headers: { 'X-Request-ID': 'nexora-trace-e2e-001' },
  });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-request-id'), 'nexora-trace-e2e-001');
  const healthJson = await healthRes.json();
  assert.equal(healthJson.gateway, 'nexora-nginx');
  console.log('[PASS] GET /gateway/health -> 200 + X-Request-ID propagated');

  // Test 2: /api/docs proxied to live Backend (:4001)
  const docsRes = await fetch('http://127.0.0.1:8080/api/docs/');
  assert.equal(docsRes.status, 200);
  assert.ok(docsRes.headers.get('x-request-id'));
  console.log('[PASS] GET /api/docs/ -> proxied to live Backend :4001');

  // Test 3: /api/v1/ auth guard proxied to live Backend (:4001)
  const unauthRes = await fetch('http://127.0.0.1:8080/api/v1/system-admin/security/overview');
  assert.equal(unauthRes.status, 401);
  console.log('[PASS] GET /api/v1/system-admin/security/overview -> 401 via NGINX -> BE');

  // Test 4: Internal routes are locked down (404 on public edge gateway)
  for (const internalPath of ['/v1/security/health', '/v1/ai-gateway/health', '/v1/vault/api/status']) {
    const res = await fetch(`http://127.0.0.1:8080${internalPath}`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error.code, 'GATEWAY_ROUTE_NOT_FOUND');
  }
  console.log('[PASS] Internal /v1/security/, /v1/ai-gateway/, /v1/vault/ -> 404 locked down');

  // Test 5: Clean JSON 404 on unknown route
  const notFoundRes = await fetch('http://127.0.0.1:8080/unknown-path');
  assert.equal(notFoundRes.status, 404);
  const notFoundJson = await notFoundRes.json();
  assert.equal(notFoundJson.error.code, 'GATEWAY_ROUTE_NOT_FOUND');
  console.log('[PASS] GET /unknown-path -> clean JSON 404 GATEWAY_ROUTE_NOT_FOUND');

  console.log('=== ALL 5 LIVE NGINX GATEWAY E2E TESTS PASSED ===');
} catch (err) {
  console.error('LIVE GATEWAY E2E FAILED:', err);
  for (const c of children) {
    const tail = c.logs.join('').slice(-1000);
    if (tail) console.error(`--- ${c.name} ---\n${tail}`);
  }
  process.exitCode = 1;
} finally {
  try {
    execSync(`docker rm -f ${CONTAINER_NAME}`, { stdio: 'ignore' });
  } catch {
    // ignore
  }
  for (const c of children) {
    try {
      c.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}
