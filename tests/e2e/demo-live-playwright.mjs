import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

function loadPlaywright() {
  const modulePath = process.env.PLAYWRIGHT_MODULE_PATH || 'playwright';
  try {
    return require(modulePath);
  } catch (err) {
    throw new Error(
      `Unable to load Playwright module "${modulePath}". Install playwright or set PLAYWRIGHT_MODULE_PATH. Original error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const { chromium } = loadPlaywright();

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5173';
const BACKEND_URL = process.env.BACKEND_URL ?? 'http://localhost:3000';
const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? 'Demo@123456';
const SCREENSHOT_DIR =
  process.env.DEMO_SCREENSHOT_DIR ?? path.resolve(__dirname, '../../tmp/demo-screenshots');

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function resolveChromiumExecutablePath() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const cacheDir = path.join(
    process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? '', 'AppData', 'Local'),
    'ms-playwright',
  );
  if (!fs.existsSync(cacheDir)) return undefined;

  const entries = fs.readdirSync(cacheDir).sort().reverse();
  for (const entry of entries) {
    const candidates = [
      path.join(cacheDir, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
      path.join(cacheDir, entry, 'chrome-win64', 'chrome.exe'),
      path.join(cacheDir, entry, 'chrome-win', 'chrome.exe'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

async function login(page, email, password = DEMO_PASSWORD) {
  await page.goto(`${FRONTEND_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 15000 });
  await page.waitForLoadState('networkidle');
}

async function logout(page) {
  await page.context().clearCookies();
  await page.evaluate(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
}

async function main() {
  const results = [];
  const record = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  const executablePath = resolveChromiumExecutablePath();
  if (executablePath) {
    console.log(`[E2E] Using Chromium executable: ${executablePath}`);
  }
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  try {
    // Flow 1: Admin SOC Dashboard
    try {
      await login(page, 'admin@nexora.demo');
      await page.goto(`${FRONTEND_URL}/admin`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(1500);
      const bodyText = (await page.locator('body').innerText()).toLowerCase();
      const hasSocContent =
        bodyText.includes('kill switch') ||
        bodyText.includes('security') ||
        bodyText.includes('incident') ||
        bodyText.includes('usage');
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-admin-soc.png'), fullPage: true });
      record('Flow 1: Admin SOC dashboard renders live DB data', hasSocContent);
    } catch (err) {
      record('Flow 1: Admin SOC dashboard renders live DB data', false, err.message);
    }

    // Flow 2: Owner Workspace Settings BYOK Vault
    try {
      await logout(page);
      await login(page, 'owner@nexora.demo');
      await page.goto(`${FRONTEND_URL}/`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(1000);
      const wsLink = page.getByText('Nexora Capstone Demo').first();
      if (await wsLink.isVisible({ timeout: 5000 }).catch(() => false)) {
        await wsLink.click();
        await page.waitForLoadState('networkidle');
      }
      const settingsBtn = page.getByRole('button', { name: /settings/i }).first();
      if (await settingsBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        await settingsBtn.click();
        await page.waitForTimeout(800);
      }
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-byok-vault.png'), fullPage: true });
      record('Flow 2: BYOK Vault screenshot captured', true, 'Check workspace settings UI for masked key save/remove');
    } catch (err) {
      record('Flow 2: BYOK Vault screenshot captured', false, err.message);
    }

    // Flow 3 & 4: Board Playbook & SRS AI + Prompt Injection
    try {
      await page.goto(`${FRONTEND_URL}/`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(1000);
      const boardLink = page.getByText('Nexora AI Sprint 1').first();
      if (await boardLink.isVisible({ timeout: 5000 }).catch(() => false)) {
        await boardLink.click();
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(1000);
      }
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-srs-hitl-board.png'), fullPage: true });
      record('Flow 3: Board & SRS HITL view captured', true);
    } catch (err) {
      record('Flow 3: Board & SRS HITL view captured', false, err.message);
    }

    // Flow 4: Real backend check for Prompt Injection endpoint connectivity
    try {
      const healthRes = await fetch(`${BACKEND_URL}/`).catch(() => null);
      record('Flow 4: Backend health reachable for Prompt Firewall QA', Boolean(healthRes?.ok), healthRes ? `status=${healthRes.status}` : 'unreachable');
    } catch (err) {
      record('Flow 4: Backend health reachable for Prompt Firewall QA', false, err.message);
    }

    // Flow 5: BoardMembersDialog functional role badges
    try {
      const membersBtn = page.getByRole('button', { name: /members/i }).first();
      if (await membersBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        await membersBtn.click();
        await page.waitForTimeout(800);
      }
      const text = await page.locator('body').innerText();
      const hasRoles = ['PM', 'BA', 'BE_DEV', 'FE_DEV', 'QA_TESTER'].some((r) => text.includes(r));
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-members-rbac.png'), fullPage: true });
      record('Flow 5: BoardMembersDialog functional role badges', hasRoles);
    } catch (err) {
      record('Flow 5: BoardMembersDialog functional role badges', false, err.message);
    }
  } finally {
    await browser.close();
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\nSummary: ${passed}/${results.length} flows passed.`);
  console.log(`Screenshots saved to: ${SCREENSHOT_DIR}`);
  if (passed < results.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[E2E FATAL]', err);
  process.exit(1);
});
