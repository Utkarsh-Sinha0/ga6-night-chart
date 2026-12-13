import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildCommitPermalink, validateReport } from './parsers.mjs';
import {
  assertGitAuthorSafe,
  assertPublishedFilesSafe,
  assertStagedBlobsSafe,
} from './privacy.mjs';

const README_START = '<!-- REPORT_STATUS_START -->';
const README_END = '<!-- REPORT_STATUS_END -->';

/**
 * Atomically writes UTF-8 text via a temporary sibling file and rename.
 */
export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Generates reproducible agent instructions + embedded extraction modules for extract.txt.
 */
export function buildExtractTxt(repoDir) {
  const parsersSrc = fs.readFileSync(path.join(repoDir, 'src', 'parsers.mjs'), 'utf8').trim();
  const extractSrc = fs.readFileSync(path.join(repoDir, 'src', 'extract.mjs'), 'utf8').trim();
  const opencodePath = path.join(repoDir, 'src', 'opencode.mjs');
  const opencodeSrc = fs.existsSync(opencodePath)
    ? fs.readFileSync(opencodePath, 'utf8').trim()
    : '';

  const lines = [
    '# GA6 Q2 ("The chart without a CSV") Reproducible Extraction Guide',
    '',
    '## Overview',
    'This repository automates IITM BS TDS GA6 Question 2 (`q-night-chart-server`) using Playwright, Node.js, and OpenCode Go (`opencode-go/deepseek-v4.1-flash` at `--variant max`):',
    '1. Attach pre-navigation hooks (`installPageCaptureHooks`) before navigating to the chart URL so bundled ES-module chart libraries (Chart.js, ECharts, Plotly, Highcharts, D3, SVG, raw `<canvas>`) are captured via `CanvasRenderingContext2D.prototype.fillText`/`strokeText`, `JSON.parse`, `MutationObserver`, and network JSON responses.',
    '2. Run structured extraction + multi-band hover sweeps (`extractChartFromPage`) and collect a privacy-scrubbed artifact bundle (`chart_page.html`, `capture_summary.json`, `chart.png`), then invoke OpenCode (`opencode-go/deepseek-v4.1-flash` at `max` effort) as the primary extraction/reconciliation solver.',
    '3. Validate `{ "assignment": "<ID>", "values": { "<DATE>": <WHOLE_DOLLAR_INT> } }`, run raw + URL-decoded privacy scans on both working files and staged git blobs (`git show :<file>`), commit `report.json`, `README.md`, and `extract.txt` together, push to `main`, verify HTTP 200 on the 40-character commit permalink, and submit on GA6.',
    '',
    '## Exact Extraction Code (`src/parsers.mjs`)',
    '```js',
    parsersSrc,
    '```',
    '',
    '## Exact Browser Capture Code (`src/extract.mjs`)',
    '```js',
    extractSrc,
    '```',
  ];

  if (opencodeSrc) {
    lines.push('', '## Exact OpenCode Primary Solver (`src/opencode.mjs`)', '```js', opencodeSrc, '```');
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Updates the status section between <!-- REPORT_STATUS_START --> and <!-- REPORT_STATUS_END -->.
 */
export function updateReadmeStatus(repoDir, statusMarkdown) {
  const readmePath = path.join(repoDir, 'README.md');
  const existing = fs.existsSync(readmePath)
    ? fs.readFileSync(readmePath, 'utf8')
    : `# ga6-night-chart\n\n${README_START}\n${README_END}\n`;

  const startIdx = existing.indexOf(README_START);
  const endIdx = existing.indexOf(README_END);
  const block = `${README_START}\n${statusMarkdown.trim()}\n${README_END}`;

  let next;
  if (startIdx >= 0 && endIdx > startIdx) {
    next =
      existing.slice(0, startIdx) +
      block +
      existing.slice(endIdx + README_END.length);
  } else {
    next = `${existing.trimEnd()}\n\n${block}\n`;
  }

  writeFileAtomic(readmePath, next);
}

/**
 * Writes report.json, updates README.md and extract.txt, scans files & staged git blobs,
 * commits, and returns the exact 40-char commit SHA.
 */
export function stageAndCommitReport(repoDir, rawReport, options = {}) {
  const report = validateReport(rawReport);
  const runtimeDenylist = options.runtimeDenylist || [];
  assertGitAuthorSafe(repoDir);

  const publishedFiles = ['report.json', 'README.md', 'extract.txt'];

  writeFileAtomic(
    path.join(repoDir, 'report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  );

  const count = Object.keys(report.values).length;
  const statusMarkdown = [
    `- **Assignment ID:** \`${report.assignment}\``,
    `- **Extracted Dates:** ${count}`,
    `- **Updated (UTC):** ${new Date().toISOString()}`,
  ].join('\n');
  updateReadmeStatus(repoDir, statusMarkdown);
  writeFileAtomic(path.join(repoDir, 'extract.txt'), buildExtractTxt(repoDir));

  assertPublishedFilesSafe(repoDir, publishedFiles, runtimeDenylist);

  execFileSync('git', ['add', '--', ...publishedFiles], {
    cwd: repoDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    assertStagedBlobsSafe(repoDir, publishedFiles, runtimeDenylist);
  } catch (err) {
    execFileSync('git', ['reset', 'HEAD', '--', ...publishedFiles], {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    throw err;
  }

  const commitMsg =
    options.commitMessage || `Publish report for ${report.assignment} (${count} values)`;
  execFileSync('git', ['commit', '-m', commitMsg], {
    cwd: repoDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`Unexpected HEAD SHA: ${sha}`);
  }
  return sha;
}

async function verifyRemotePermalink(owner, repo, sha, expectedReport) {
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/report.json`;
  const blobUrl = buildCommitPermalink(owner, repo, sha, 'report.json');
  const delays = [1500, 3000, 5000, 8000];

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const [rawRes, blobRes] = await Promise.all([
        fetch(rawUrl, { cache: 'no-store' }),
        fetch(blobUrl, { cache: 'no-store' }),
      ]);
      if (rawRes.ok && blobRes.ok) {
        const remoteJson = await rawRes.json();
        if (JSON.stringify(remoteJson) === JSON.stringify(expectedReport)) {
          return blobUrl;
        }
      }
    } catch {
      // retry with backoff
    }
    if (attempt < delays.length) {
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
  throw new Error(`Timed out waiting for GitHub HTTP 200 verification at ${blobUrl}`);
}

/**
 * Commits report.json + README.md + extract.txt, pushes HEAD to origin,
 * and verifies HTTP 200 on both raw and blob 40-char commit URLs.
 */
export async function publishReportCommit(repoDir, rawReport, options = {}) {
  const owner = options.owner || 'Utkarsh-Sinha0';
  const repo = options.repo || 'ga6-night-chart';
  const branch = options.branch || 'main';

  const validated = validateReport(rawReport);
  const sha = stageAndCommitReport(repoDir, validated, options);

  try {
    execFileSync('git', ['pull', '--rebase', 'origin', branch], {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Remote branch may not exist yet on first push
  }

  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  execFileSync('git', ['push', 'origin', `HEAD:${branch}`], {
    cwd: repoDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const permalink = await verifyRemotePermalink(owner, repo, headSha, validated);
  return { sha: headSha, permalink };
}
