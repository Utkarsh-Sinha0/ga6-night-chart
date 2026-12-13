import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { extractChartFromPage, installPageCaptureHooks } from './extract.mjs';
import { publishReportCommit, writeFileAtomic } from './git.mjs';
import { parseBestScore } from './parsers.mjs';
import {
  assertGitAuthorSafe,
  assertPublishedFilesSafe,
  redactUrl,
  scanTextForSecrets,
} from './privacy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_DIR = path.resolve(__dirname, '..');

const GA6_URL = 'https://exam.sanand.workers.dev/tds-2026-09-ga6';
const QUESTION_ID = 'q-night-chart-server';
const PROFILE_DIR = path.join(REPO_DIR, '.ga6-profile');
const DEBUG_DIR = path.join(REPO_DIR, '.ga6-debug');
const POLL_MS = Number(process.env.GA6_POLL_MS || 30_000);
const GITHUB_OWNER = process.env.GA6_GITHUB_OWNER || 'Utkarsh-Sinha0';
const GITHUB_REPO = process.env.GA6_GITHUB_REPO || 'ga6-night-chart';

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Windows ignores POSIX mode bits cleanly
  }
}

async function openBrowserSession({ headless }) {
  const cdpUrl = process.env.GA6_CDP_URL;
  if (cdpUrl) {
    console.log(`Connecting via CDP to ${cdpUrl}...`);
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = context.pages()[0] || (await context.newPage());
    return {
      context,
      page,
      close: async () => {
        await browser.close();
      },
    };
  }

  ensurePrivateDir(PROFILE_DIR);
  const launchOpts = {
    headless,
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
    viewport: { width: 1366, height: 900 },
  };

  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      ...launchOpts,
      channel: 'chrome',
    });
  } catch (err) {
    console.warn(`Chrome channel launch failed (${err.message}); falling back to bundled chromium.`);
    context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  }

  const page = context.pages()[0] || (await context.newPage());
  return {
    context,
    page,
    close: async () => {
      await context.close();
    },
  };
}

async function readAuthUser(page) {
  return page.evaluate(() => {
    try {
      const raw = localStorage.getItem('user');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });
}

function buildRuntimeDenylist(user) {
  const list = [];
  if (user?.email) {
    list.push(user.email);
    const localPart = user.email.split('@')[0];
    if (localPart && localPart.length >= 4) list.push(localPart);
  }
  if (user?.quizSign) {
    list.push(user.quizSign);
    const parts = String(user.quizSign).split('.');
    if (parts[2] && parts[2].length >= 8) list.push(parts[2].slice(0, 16));
  }
  return list;
}

async function readQuestionState(page) {
  return page.evaluate((qid) => {
    const statusEl = document.getElementById(`${qid}-status`);
    const historyEl = document.getElementById(`${qid}-history`);
    const controlsEl = document.getElementById(`${qid}-controls`);
    const linkEl = controlsEl?.querySelector('a[href*="/questionData"]');
    const loginBtn = document.getElementById('googleSignInButton');

    return {
      signedIn: !loginBtn && Boolean(statusEl),
      statusText: statusEl?.innerText?.trim() || '',
      historyText: historyEl?.innerText?.trim() || '',
      controlsVisible: Boolean(controlsEl && !controlsEl.hidden),
      chartHref: linkEl?.getAttribute('href') || '',
    };
  }, QUESTION_ID);
}

async function refreshQuestionStatus(page) {
  const refreshBtn = page
    .locator(`details[data-question="${QUESTION_ID}"] button`, { hasText: 'Refresh status' })
    .first();
  if (await refreshBtn.count()) {
    await refreshBtn.click().catch(() => {});
    await page.waitForTimeout(1200);
  }
}

async function runSetup() {
  console.log('Opening GA6 in visible Chrome for one-time Google Sign-In...');
  const session = await openBrowserSession({ headless: false });
  try {
    await session.page.goto(GA6_URL, { waitUntil: 'domcontentloaded' });
    console.log('Please click "Sign in with Google" in the browser window.');
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
      const user = await readAuthUser(session.page).catch(() => null);
      const state = await readQuestionState(session.page).catch(() => null);
      if (user?.email && user?.quizSign && state?.signedIn) {
        console.log('Sign-in verified and Question 2 status is visible.');
        console.log(`Current status: ${state.statusText}`);
        return;
      }
      await session.page.waitForTimeout(1000);
    }
    throw new Error('Timed out waiting for Google Sign-In completion.');
  } finally {
    await session.close();
  }
}

async function runDryRun() {
  console.log('=== GA6 Night Chart Dry Run ===');
  const author = assertGitAuthorSafe(REPO_DIR);
  console.log(`[PASS] Git author safe: ${author.name} <${author.email}>`);

  assertPublishedFilesSafe(REPO_DIR, ['README.md', 'extract.txt']);
  console.log('[PASS] Published files privacy check passed.');

  execFileSync('git', ['ls-remote', '--heads', 'origin'], {
    cwd: REPO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  console.log('[PASS] Git remote origin reachable.');

  const headless = process.env.GA6_HEADLESS !== '0';
  const session = await openBrowserSession({ headless });
  try {
    await session.page.goto(GA6_URL, { waitUntil: 'domcontentloaded' });
    await session.page
      .waitForSelector(`#${QUESTION_ID}-status, #googleSignInButton`, { timeout: 20_000 })
      .catch(() => {});

    const user = await readAuthUser(session.page);
    if (!user?.email || !user?.quizSign) {
      throw new Error('Not signed in. Run `npm run setup` first.');
    }
    const denylist = buildRuntimeDenylist(user);

    assertPublishedFilesSafe(REPO_DIR, ['README.md', 'extract.txt'], denylist);
    console.log('[PASS] Runtime denylist privacy check passed.');

    await refreshQuestionStatus(session.page);
    const state = await readQuestionState(session.page);
    if (!state.signedIn) {
      throw new Error('Question 2 status not visible on GA6 page.');
    }
    console.log(`[PASS] Signed-in GA6 session active. Status: ${state.statusText}`);
    if (state.historyText) {
      console.log(`[INFO] History:\n${state.historyText}`);
    }

    const probeParams = new URLSearchParams({
      email: user.email,
      quizSign: user.quizSign,
      questionId: QUESTION_ID,
    });
    const probeUrl = `https://exam.sanand.workers.dev/questionData?${probeParams.toString()}`;
    const probeRes = await fetch(probeUrl, { cache: 'no-store' });
    const probeBody = await probeRes.text();
    console.log(
      `[PASS] Chart endpoint probe ${redactUrl(probeUrl)} -> HTTP ${probeRes.status}: ${probeBody.slice(0, 140)}`,
    );

    const bestScore = parseBestScore(state.statusText);
    console.log(`[INFO] Parsed Best score: ${bestScore === null ? 'unknown' : bestScore}`);
    console.log('=== Dry run complete: READY ===');
  } finally {
    await session.close();
  }
}

async function submitAndGradeOnGa6(page, permalink) {
  const input = page.locator(`#${QUESTION_ID}`);
  await input.fill(permalink);

  const submitBtn = page
    .locator(`#${QUESTION_ID}-controls button`, { hasText: 'Submit and grade' })
    .first();
  await submitBtn.click();

  const feedbackEl = page.locator(`#${QUESTION_ID}-feedback`);
  await page
    .waitForFunction(
      (qid) => {
        const el = document.getElementById(`${qid}-feedback`);
        return Boolean(el && el.textContent && el.textContent.trim().length > 0);
      },
      QUESTION_ID,
      { timeout: 30_000 },
    )
    .catch(() => {});

  const feedbackText = (await feedbackEl.innerText().catch(() => '')).trim();
  await page.waitForTimeout(1000);
  const stateAfter = await readQuestionState(page);
  const score = parseBestScore(feedbackText) ?? parseBestScore(stateAfter.statusText) ?? 0;

  return { feedbackText, statusText: stateAfter.statusText, score };
}

async function runWatcher() {
  assertGitAuthorSafe(REPO_DIR);
  ensurePrivateDir(DEBUG_DIR);

  const headless = process.env.GA6_HEADLESS !== '0';
  const session = await openBrowserSession({ headless });
  let deepNext = false;

  try {
    await session.page.goto(GA6_URL, { waitUntil: 'domcontentloaded' });
    await session.page
      .waitForSelector(`#${QUESTION_ID}-status, #googleSignInButton`, { timeout: 20_000 })
      .catch(() => {});

    const user = await readAuthUser(session.page);
    if (!user?.email || !user?.quizSign) {
      throw new Error('GA6 session not signed in. Run `npm run setup` first.');
    }
    const denylist = buildRuntimeDenylist(user);

    while (true) {
      await refreshQuestionStatus(session.page);
      const state = await readQuestionState(session.page);
      const bestScore = parseBestScore(state.statusText);
      const ts = new Date().toISOString();
      console.log(`[${ts}] Status: ${state.statusText}`);

      if (bestScore !== null && bestScore >= 1) {
        console.log(`[${ts}] Target achieved! Best score = ${bestScore} >= 1. Stopping watcher.`);
        return;
      }

      if (state.controlsVisible && state.chartHref) {
        const chartUrl = new URL(state.chartHref, GA6_URL).toString();
        console.log(`[${ts}] Chart window OPEN! Navigating to ${redactUrl(chartUrl)} (deep=${deepNext})`);

        const chartPage = await session.context.newPage();
        try {
          const captureState = await installPageCaptureHooks(chartPage);
          await chartPage.goto(chartUrl, { waitUntil: 'networkidle', timeout: 30_000 }).catch(() =>
            chartPage.goto(chartUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
          );

          const { report, diagnostics } = await extractChartFromPage(chartPage, captureState, {
            deep: deepNext,
          });

          const leakCheck = scanTextForSecrets(JSON.stringify(report), denylist);
          if (leakCheck.length > 0) {
            throw new Error(`Refusing report with privacy risk: ${leakCheck.map((f) => f.reason).join(', ')}`);
          }

          writeFileAtomic(
            path.join(DEBUG_DIR, 'last-diagnostics.json'),
            `${JSON.stringify({ ts, diagnostics, report }, null, 2)}\n`,
          );
          await chartPage.screenshot({
            path: path.join(DEBUG_DIR, 'last-chart.png'),
            fullPage: true,
          }).catch(() => {});

          console.log(
            `[${ts}] Extracted ${diagnostics.extractedCount} values for assignment ${report.assignment}. Publishing commit...`,
          );

          const { sha, permalink } = await publishReportCommit(REPO_DIR, report, {
            owner: GITHUB_OWNER,
            repo: GITHUB_REPO,
            runtimeDenylist: denylist,
          });
          console.log(`[${ts}] Published commit ${sha} -> ${permalink}`);

          const submission = await submitAndGradeOnGa6(session.page, permalink);
          console.log(`[${ts}] Feedback: ${submission.feedbackText}`);
          console.log(`[${ts}] Updated status: ${submission.statusText}`);

          if (submission.score >= 1) {
            console.log(`[${ts}] Full mark achieved (${submission.score})! Exiting 0.`);
            return;
          }
          deepNext = true;
        } catch (err) {
          console.error(`[${ts}] Attempt error: ${err.message}`);
          deepNext = true;
        } finally {
          await chartPage.close().catch(() => {});
        }
      }

      await session.page.waitForTimeout(POLL_MS);
    }
  } finally {
    await session.close();
  }
}

const args = new Set(process.argv.slice(2));
if (args.has('--setup')) {
  await runSetup();
} else if (args.has('--dry-run')) {
  await runDryRun();
} else {
  await runWatcher();
}
