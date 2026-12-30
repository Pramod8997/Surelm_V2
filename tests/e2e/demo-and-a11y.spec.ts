import { createDecipheriv } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import * as otplib from 'otplib';
import pg from 'pg';

const { Pool } = pg;

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} environment variable is required for Playwright E2E tests.`);
  }
  return value;
}

function decryptTotpSecret(encryptedValue: string, keyHex: string): string {
  const parts = encryptedValue.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted TOTP secret format.');
  }
  const key = Buffer.from(keyHex, 'hex');
  const iv = Buffer.from(parts[1]!, 'base64url');
  const tag = Buffer.from(parts[2]!, 'base64url');
  const ciphertext = Buffer.from(parts[3]!, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

async function generateTotpForAlias(
  pool: pg.Pool,
  alias: string,
  totpKey: string,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.role', 'auth_bootstrap', true)");
    const res = await client.query<{ demo_totp_secret: string | null }>(
      'SELECT demo_totp_secret FROM accounts WHERE alias = $1',
      [alias],
    );
    await client.query('COMMIT');
    const encrypted = res.rows[0]?.demo_totp_secret;
    if (!encrypted) {
      throw new Error(`Missing demo_totp_secret for ${alias}`);
    }
    const secret = decryptTotpSecret(encrypted, totpKey);
    return await otplib.generate({ secret });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function assertWcag22AaClean(page: Page, contextLabel: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();

  const seriousOrCritical = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    seriousOrCritical,
    `WCAG 2.2 AA critical/serious violations on ${contextLabel}: ${JSON.stringify(seriousOrCritical, null, 2)}`,
  ).toEqual([]);
}

async function loginViaUi(
  page: Page,
  pool: pg.Pool,
  totpKey: string,
  alias: string,
  password: string,
): Promise<void> {
  const totp = await generateTotpForAlias(pool, alias, totpKey);
  await page.locator('#login-alias').fill(alias);
  await page.locator('#login-password').fill(password);
  await page.locator('#login-totp').fill(totp);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: `${alias} | Logout` })).toBeVisible();
}

test.describe('Milestone 4: Full 5-Minute Demo Flow, XSS/CSP (Test 25) & WCAG 2.2 AA (Test 74)', () => {
  const databaseUrl = getRequiredEnv('DATABASE_URL');
  const totpKey = getRequiredEnv('DEMO_TOTP_ENCRYPTION_KEY');

  let pool: pg.Pool;

  test.beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  test.afterAll(async () => {
    await pool.end();
  });

  test('completes full 5-minute demo, XSS/CSP verification, cross-cohort 404 (Test 18), and WCAG 2.2 AA audit (Test 74)', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const dialogs: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });

    // 1. Navigate to /login, verify strict CSP header, keyboard nav, and axe-core WCAG 2.2 AA
    const initialRes = await page.goto('/login');
    expect(initialRes).not.toBeNull();
    const cspHeader = initialRes!.headers()['content-security-policy'] ?? '';
    expect(cspHeader).toContain("default-src 'self'");
    expect(cspHeader).toContain("script-src 'self'");
    expect(cspHeader).toContain("style-src 'self'");
    expect(cspHeader).not.toContain("'unsafe-inline'");

    await expect(page.getByRole('heading', { name: /SureLM LearnTrace V2/i })).toBeVisible();
    await assertWcag22AaClean(page, '/login');

    // Keyboard navigation check on /login (Tab reaches inputs and button)
    await page.locator('#login-alias').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#login-password')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#login-totp')).toBeFocused();

    // 2. INST01 signs in and inspects AI101 Review Queue
    await loginViaUi(page, pool, totpKey, 'INST01', 'Demo!Inst01#2026');
    await expect(page.getByRole('heading', { name: 'Review Queue' })).toBeVisible();
    await expect(page.getByText('AI101 / Instructor view / Synthetic data')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Inspect case (L027)' })).toBeVisible();
    await assertWcag22AaClean(page, 'Review Queue');

    // 3. Open L027 Case Detail
    await page.getByRole('button', { name: 'Inspect case (L027)' }).click();
    await expect(page.getByRole('heading', { name: /LEARNER L027/i })).toBeVisible();
    const l027AlertUrl = page.url();

    await expect(page.locator('.kpi-value', { hasText: '14.5%' })).toBeVisible();
    await expect(page.locator('.kpi-value', { hasText: '3 of 4' })).toBeVisible();
    await expect(page.locator('li', { hasText: 'Embeddings:' })).toBeVisible();
    await expect(page.getByText(/Increase chunk overlap/i).first()).toBeVisible();
    await expect(page.getByText('Synthetic', { exact: true })).toBeVisible();

    // Eligible (4) vs Excluded (2) evidence toggle
    const eligibleToggle = page.getByRole('button', { name: /Show Eligible Evidence \(4\)/i });
    const excludedToggle = page.getByRole('button', {
      name: /Show Excluded\/Assisted\/Retakes \(2\)/i,
    });
    await expect(eligibleToggle).toHaveAttribute('aria-pressed', 'true');
    await excludedToggle.click();
    await expect(excludedToggle).toHaveAttribute('aria-pressed', 'true');
    await eligibleToggle.click();

    await assertWcag22AaClean(page, 'Case Detail (L027)');

    // 4. Assign intervention + XSS payload check (Test 25) + Record 7-Day Follow-Up
    const xssPayload = '<img src=x onerror=window.__xss=1> Focus on chunk overlap';
    await page.getByRole('button', { name: 'Assign intervention' }).click();
    const assignDialog = page.getByRole('dialog');
    await expect(assignDialog).toBeVisible();
    await assignDialog.getByLabel('Rationale').fill(xssPayload);
    await assignDialog.getByRole('button', { name: 'Confirm Intervention' }).click();
    await expect(page.getByText('intervention_assigned').first()).toBeVisible();

    // Verify XSS payload rendered strictly as plain text and did NOT execute
    await expect(page.getByText(xssPayload).first()).toBeVisible();
    const xssFlag = await page.evaluate(() => (window as { __xss?: unknown }).__xss);
    expect(xssFlag).toBeUndefined();

    // Record 7-day follow-up outcome
    await page.getByRole('button', { name: 'Record 7-Day Follow-Up' }).click();
    const followUpDialog = page.getByRole('dialog');
    await expect(followUpDialog).toBeVisible();
    await followUpDialog.getByLabel('Outcome Status').selectOption('recovered');
    await followUpDialog.getByLabel('Notes').fill('Passed fresh unassisted retrieval check.');
    await followUpDialog.getByRole('button', { name: 'Save Follow-Up' }).click();
    await expect(page.getByText('7-day follow-up recorded (recovered).')).toBeVisible();

    // 5. Open Demo LMS Simulator -> Replay L027 quiz (200) + Q012 regrade (7/20 -> 8/20)
    await page.getByRole('button', { name: 'Demo LMS Simulator' }).click();
    const simRegion = page.getByRole('region', { name: 'Demo LMS Simulator' });
    await expect(simRegion).toBeVisible();

    await simRegion.getByRole('button', { name: /Replay L027 quiz event \(200\)/i }).click();
    await expect(
      simRegion.getByText(/Idempotent duplicate: 200 OK, single score preserved/i),
    ).toBeVisible();

    await simRegion
      .getByRole('button', { name: /Trigger Q012 regrade \(7\/20 -> 8\/20\)/i })
      .click();
    await expect(
      simRegion.getByText(/Q012 \(FAM_Q012\) regraded: 40\.0% failure across 20 learners/i),
    ).toBeVisible();

    // Return to Review Queue and verify Shared Content Review banner + L001-L003 withheld
    await page.getByRole('button', { name: 'Review Queue', exact: true }).click();
    await expect(page.getByText(/FAM_Q012/i)).toBeVisible();
    await expect(page.getByText(/40\.0% failure across 20 learners/i)).toBeVisible();
    await page.locator('#filter-status').selectOption('withheld_suspect_item');
    await expect(page.getByRole('button', { name: 'Inspect case (L001)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Inspect case (L002)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Inspect case (L003)' })).toBeVisible();

    // 6. Cohort Overview Heatmap + Accessible Table Toggle + axe-core
    await page.getByRole('button', { name: 'Cohort Overview' }).click();
    await expect(page.getByRole('heading', { name: 'Cohort Overview' })).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await assertWcag22AaClean(page, 'Cohort Overview Heatmap');

    const tableToggle = page.getByRole('button', { name: 'Accessible Table View' });
    await tableToggle.click();
    await expect(tableToggle).toHaveAttribute('aria-pressed', 'true');
    await assertWcag22AaClean(page, 'Cohort Overview Accessible Table');

    // 7. Digest Preview + axe-core
    await page.getByRole('button', { name: 'Digest Preview' }).click();
    await expect(page.getByRole('heading', { name: 'Digest Preview' })).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await assertWcag22AaClean(page, 'Digest Preview');

    // 8. Logout -> Sign in as INST02 -> Attempt L027's AI101 alert URL -> Safe 404 Access Denied (Test 18)
    await page.getByRole('button', { name: 'INST01 | Logout' }).click();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();

    await loginViaUi(page, pool, totpKey, 'INST02', 'Demo!Inst02#2026');
    await page.goto(l027AlertUrl);
    await expect(page.getByRole('alert')).toContainText(
      /This record is unavailable or outside your assigned cohorts/i,
    );

    expect(pageErrors).toEqual([]);
    expect(dialogs).toEqual([]);
  });
});
