import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  buildCommitPermalink,
  extractAssignmentIdFromText,
  extractFromStructuredObject,
  parseBestScore,
  parseTooltipPairs,
  parseWholeDollar,
  validateReport,
} from '../src/parsers.mjs';
import {
  assertPublishedFilesSafe,
  redactUrl,
  scanTextForSecrets,
} from '../src/privacy.mjs';
import { buildExtractTxt, stageAndCommitReport } from '../src/git.mjs';
import {
  buildSanitizedOpenCodeEnv,
  extractReportJsonFromText,
  parseOpenCodeJsonl,
} from '../src/opencode.mjs';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('1. parseWholeDollar parses integers and rejects decimals/percentages', () => {
  assert.equal(parseWholeDollar('$12,345'), 12345);
  assert.equal(parseWholeDollar('USD 98,765.00'), 98765);
  assert.equal(parseWholeDollar(42000), 42000);
  assert.equal(parseWholeDollar('$12.34'), null);
  assert.equal(parseWholeDollar('45%'), null);
  assert.equal(parseWholeDollar('NaN'), null);
});

test('2. parseTooltipPairs prioritizes currency over bare indices/percentages', () => {
  const sample = [
    'Day 01 (D01) | Growth: 12% | Revenue: $48,920',
    'D02\nRevenue: $51,105\nRank: 2',
  ].join('\n');
  const pairs = parseTooltipPairs(sample, ['D01', 'D02']);
  assert.deepEqual(pairs, [
    { dateCode: 'D01', value: 48920 },
    { dateCode: 'D02', value: 51105 },
  ]);
});

test('3. extractAssignmentIdFromText finds real IDs and ignores placeholders', () => {
  assert.equal(extractAssignmentIdFromText('Assignment: YOUR-ID'), null);
  assert.equal(extractAssignmentIdFromText('Assignment ID: ID-SHOWN-ON-CHART'), null);
  assert.equal(
    extractAssignmentIdFromText('Night Chart Report\nAssignment ID: GA6-REV-7841\n'),
    'GA6-REV-7841',
  );
});

test('4. extractFromStructuredObject supports Chart.js, ECharts, Plotly, and records', () => {
  const chartJs = extractFromStructuredObject({
    assignmentId: 'CHART-101',
    labels: ['D01', 'D02'],
    datasets: [{ data: [1100, '$2,200'] }],
  });
  assert.deepEqual(chartJs, { assignment: 'CHART-101', values: { D01: 1100, D02: 2200 } });

  const echarts = extractFromStructuredObject({
    id: 'ECH-202',
    xAxis: { data: ['D03', 'D04'] },
    series: [{ data: [{ value: 3300 }, 4400] }],
  });
  assert.deepEqual(echarts, { assignment: 'ECH-202', values: { D03: 3300, D04: 4400 } });

  const plotly = extractFromStructuredObject({
    chartId: 'PLY-303',
    x: ['D05', 'D06'],
    y: [5500, 6600],
  });
  assert.deepEqual(plotly, { assignment: 'PLY-303', values: { D05: 5500, D06: 6600 } });
});

test('5. validateReport & parseBestScore enforce numeric score over Solved trap', () => {
  const valid = validateReport({ assignment: 'REAL-99', values: { D01: 12345 } });
  assert.deepEqual(valid, { assignment: 'REAL-99', values: { D01: 12345 } });

  assert.throws(() => validateReport({ assignment: 'YOUR-ID', values: { D01: 100 } }));
  assert.throws(() => validateReport({ assignment: 'REAL-99', values: { D01: 12.5 } }));

  const uiTrap = '2 The chart without a CSV (1 mark) Solved\nNo chart currently available. Best score: 0';
  assert.equal(parseBestScore(uiTrap), 0);
  assert.equal(parseBestScore('12/12 exact values. Best mark: 1. Saved automatically.'), 1);
});

test('6. buildCommitPermalink enforces 40-char lowercase hex SHA', () => {
  const sha = 'a'.repeat(40);
  assert.equal(
    buildCommitPermalink('Utkarsh-Sinha0', 'ga6-night-chart', sha),
    `https://github.com/Utkarsh-Sinha0/ga6-night-chart/blob/${sha}/report.json`,
  );
  assert.throws(() => buildCommitPermalink('Utkarsh-Sinha0', 'ga6-night-chart', 'main'));
  assert.throws(() => buildCommitPermalink('Utkarsh-Sinha0', 'ga6-night-chart', 'A'.repeat(40)));
});

test('7. scanTextForSecrets catches raw, %40, %2540, quizSign, and denylist; redactUrl hides secrets', () => {
  const fakeEmail = ['student99', 'example.edu'].join('@');
  const fakeSig = `v2.1795934065.${'AbCdEf1234567890'.repeat(2)}`;

  assert.ok(scanTextForSecrets(`email=${fakeEmail}`).length > 0);
  assert.ok(scanTextForSecrets(`email=${encodeURIComponent(fakeEmail)}`).length > 0);
  assert.ok(scanTextForSecrets(`email=${encodeURIComponent(encodeURIComponent(fakeEmail))}`).length > 0);
  assert.ok(scanTextForSecrets(`quizSign=${fakeSig}`).length > 0);
  assert.ok(scanTextForSecrets('custom-secret-phrase', ['custom-secret-phrase']).length > 0);

  const rawUrl = `https://exam.sanand.workers.dev/questionData?email=${encodeURIComponent(fakeEmail)}&quizSign=${encodeURIComponent(fakeSig)}&questionId=q-night-chart-server`;
  const cleanUrl = redactUrl(rawUrl);
  assert.equal(cleanUrl.includes('example.edu'), false);
  assert.equal(cleanUrl.includes('AbCdEf'), false);
  assert.equal(cleanUrl.includes('questionId=q-night-chart-server'), true);
});

test('8. stageAndCommitReport commits clean blobs and blocks leaks or unsafe git author', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga6-test-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.copyFileSync(path.join(REPO_DIR, 'src', 'parsers.mjs'), path.join(tmpDir, 'src', 'parsers.mjs'));
    fs.copyFileSync(path.join(REPO_DIR, 'src', 'extract.mjs'), path.join(tmpDir, 'src', 'extract.mjs'));
    fs.copyFileSync(path.join(REPO_DIR, 'README.md'), path.join(tmpDir, 'README.md'));

    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', '12345+test@users.noreply.github.com'], { cwd: tmpDir });

    const sha = stageAndCommitReport(tmpDir, {
      assignment: 'NIGHT-CHART-01',
      values: { D01: 10000, D02: 20000 },
    });
    assert.match(sha, /^[0-9a-f]{40}$/);

    // Reject secret in runtime denylist
    assert.throws(() =>
      stageAndCommitReport(
        tmpDir,
        { assignment: 'LEAK-TOKEN-XYZ', values: { D01: 100 } },
        { runtimeDenylist: ['LEAK-TOKEN-XYZ'] },
      ),
    );

    // Reject non-noreply git author
    execFileSync('git', ['config', 'user.email', ['bad', 'example.edu'].join('@')], { cwd: tmpDir });
    assert.throws(() =>
      stageAndCommitReport(tmpDir, { assignment: 'NIGHT-CHART-02', values: { D01: 100 } }),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. repository files and generated extract.txt pass privacy self-scan', () => {
  const extractContent = buildExtractTxt(REPO_DIR);
  assert.equal(scanTextForSecrets(extractContent).length, 0);
  assertPublishedFilesSafe(REPO_DIR, ['README.md', 'extract.txt', 'src/parsers.mjs', 'src/extract.mjs', 'src/opencode.mjs', 'src/privacy.mjs', 'src/git.mjs', 'src/agent.mjs']);
});

test('10. opencode env sanitization, JSONL parsing, report extraction, and oc_sk_ blocking', () => {
  process.env.GA6_EMAIL = 'private@example.edu';
  process.env.GA6_QUIZ_SIGN = 'v2.99999999.secret';
  const fakeOcKey = 'oc_sk_' + 'TestKey0'.repeat(3);
  const env = buildSanitizedOpenCodeEnv(fakeOcKey);
  assert.equal(env.OPENCODE_API_KEY, fakeOcKey);
  assert.equal(env.GA6_EMAIL, undefined);
  assert.equal(env.GA6_QUIZ_SIGN, undefined);
  delete process.env.GA6_EMAIL;
  delete process.env.GA6_QUIZ_SIGN;

  assert.ok(scanTextForSecrets(`key=${fakeOcKey}`).some((f) => f.reason === 'OpenCode API key'));

  const jsonl = [
    JSON.stringify({ type: 'step_start' }),
    JSON.stringify({
      type: 'text',
      part: { type: 'text', text: '```json\n{"assignment":"GA6-LIVE-1","values":{"D01":12345,"D02":67890}}\n```' },
    }),
  ].join('\n');
  const parsed = parseOpenCodeJsonl(jsonl);
  assert.equal(parsed.eventCount, 2);
  const report = extractReportJsonFromText(parsed.text);
  assert.deepEqual(report, { assignment: 'GA6-LIVE-1', values: { D01: 12345, D02: 67890 } });
});
