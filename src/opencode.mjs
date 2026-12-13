import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { validateReport } from './parsers.mjs';
import { scanTextForSecrets } from './privacy.mjs';

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SYSTEMROOT',
  'COMSPEC',
];

/**
 * Builds an isolated environment for OpenCode containing ONLY OS basics
 * and OPENCODE_API_KEY (never GA6_EMAIL, GA6_QUIZ_SIGN, DEPLOY_KEY, or GitHub tokens).
 */
export function buildSanitizedOpenCodeEnv(apiKey) {
  const env = {};
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (apiKey) env.OPENCODE_API_KEY = String(apiKey).trim();
  return env;
}

/**
 * Parses `opencode run --format json` JSONL output into combined text and errors.
 */
export function parseOpenCodeJsonl(stdoutText) {
  const chunks = [];
  const errors = [];
  let eventCount = 0;

  for (const rawLine of String(stdoutText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      chunks.push(line);
      continue;
    }
    eventCount += 1;
    if (!ev || typeof ev !== 'object') continue;
    if (String(ev.type || '').toLowerCase() === 'error') {
      errors.push(JSON.stringify(ev.error || ev.message || ev));
      continue;
    }
    if (ev.part?.type === 'text' && typeof ev.part.text === 'string') {
      chunks.push(ev.part.text);
    } else if (typeof ev.text === 'string') {
      chunks.push(ev.text);
    } else if (typeof ev.content === 'string') {
      chunks.push(ev.content);
    } else if (typeof ev.message?.content === 'string') {
      chunks.push(ev.message.content);
    }
  }

  return {
    text: chunks.join('\n').trim(),
    errors,
    eventCount,
  };
}

/**
 * Extracts and validates {"assignment": "...", "values": {...}} from model text.
 */
export function extractReportJsonFromText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const candidates = [];
  for (const m of raw.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/gi)) {
    candidates.push(m[1]);
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    candidates.push(raw);
  }

  const lastBrace = raw.lastIndexOf('}');
  if (lastBrace !== -1) {
    let depth = 0;
    for (let i = lastBrace; i >= 0; i -= 1) {
      if (raw[i] === '}') depth += 1;
      else if (raw[i] === '{') {
        depth -= 1;
        if (depth === 0) {
          candidates.push(raw.slice(i, lastBrace + 1));
          break;
        }
      }
    }
  }

  for (const cand of candidates.reverse()) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && parsed.assignment && parsed.values) {
        return validateReport(parsed);
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function runOpenCodeCli({ bin, model, variant, prompt, cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const args = ['run', '--model', model, '--variant', variant, '--format', 'json', prompt];
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, error: `spawn_error:${err.message}`, stdout: '', stderr: '' });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve({ ok: false, error: `opencode_timeout_${timeoutMs}ms`, stdout, stderr });
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err.message, stdout, stderr });
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, exitCode: code, stdout, stderr });
      }
    });
  });
}

/**
 * Uses OpenCode Go (DeepSeek V4.1 Flash 1017 @ max effort with fallbacks)
 * on sanitized captured page artifacts when deterministic extraction is incomplete
 * or scored < 1. Returns validated { report, model } or null.
 */
export async function solveChartWithOpenCode({
  workdir,
  priorFeedback = '',
  partialReport = null,
  runtimeDenylist = [],
  timeoutMs = 110_000,
}) {
  const apiKey = (process.env.OPENCODE_API_KEY || '').trim();
  if (!apiKey) return null;

  const bin = (process.env.OPENCODE_BIN || 'opencode').trim() || 'opencode';
  const variant = (process.env.OPENCODE_VARIANT || 'max').trim() || 'max';
  const models = [
    process.env.OPENCODE_MODEL || 'opencode-go/deepseek-v4.1-flash',
    process.env.OPENCODE_FALLBACK_MODEL || 'opencode-go/deepseek-v4-pro',
    process.env.OPENCODE_US_FALLBACK_MODEL || 'opencode-go/gpt-6-luna',
  ]
    .map((m) => m.trim())
    .filter((m, i, arr) => m && arr.indexOf(m) === i);

  fs.mkdirSync(workdir, { recursive: true });
  const env = buildSanitizedOpenCodeEnv(apiKey);

  const feedbackLine = priorFeedback ? `\nPrevious submission feedback: ${priorFeedback}` : '';
  const partialLine = partialReport
    ? `\nPartial deterministic report (verify/fix missing or wrong values): ${JSON.stringify(partialReport)}`
    : '';

  const prompt = [
    'You are extracting exact chart data in the current working directory.',
    'Inspect the files in this directory: `capture_summary.json`, `chart_page.html`, and `chart.png` (if present).',
    'Prefer exact programmatic data from `capture_summary.json` (captured JSON responses, JSON.parse payloads, canvas fillText/strokeText, DOM tooltip mutations, SVG text) and `chart_page.html` scripts over visual estimation.',
    'You may run quick Python or Node commands on these local files to parse or verify every date code and exact whole-dollar integer.',
    feedbackLine,
    partialLine,
    'Output ONLY a single valid JSON object matching:',
    '{"assignment":"<EXACT-ID-ON-CHART>","values":{"D01":12345}}',
    'Rules: exact whole-dollar JSON integers (no $ signs, commas, strings, or decimals), all date codes present, and never use placeholder YOUR-ID.',
  ]
    .filter(Boolean)
    .join('\n');

  for (const model of models) {
    const res = await runOpenCodeCli({
      bin,
      model,
      variant,
      prompt,
      cwd: workdir,
      env,
      timeoutMs,
    });
    const parsed = parseOpenCodeJsonl(res.stdout);
    if (!res.ok) {
      console.warn(
        `[OpenCode] Model ${model} failed: ${parsed.errors.join('; ') || res.error || res.stderr.slice(0, 200)}`,
      );
      continue;
    }

    const report = extractReportJsonFromText(parsed.text);
    if (!report) {
      console.warn(`[OpenCode] Model ${model} returned unparseable report output.`);
      continue;
    }

    const leaks = scanTextForSecrets(JSON.stringify(report), runtimeDenylist);
    if (leaks.length > 0) {
      console.warn(`[OpenCode] Rejected report from ${model} due to privacy scan.`);
      continue;
    }

    return { report, model };
  }

  return null;
}
