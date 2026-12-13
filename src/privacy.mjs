import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SENSITIVE_QUERY_KEYS = new Set([
  'email',
  'quizsign',
  'token',
  'auth',
  'key',
  'secret',
  'cookie',
  'session',
  'code',
  'state',
  'signature',
  'sig',
]);

const DEFAULT_PATTERNS = [
  {
    reason: 'student or personal email address',
    regex: /[A-Z0-9._%+-]+@(?!users\.noreply\.github\.com)[A-Z0-9.-]+\.[A-Z]{2,}/gi,
  },
  {
    reason: 'academic domain reference',
    regex: /\bds\.study\.[a-z0-9.-]+\b|\biitm\.ac\.in\b/gi,
  },
  {
    reason: 'signed quiz token (v2.<ts>.<sig>)',
    regex: /\bv\d+\.\d{8,}\.[A-Za-z0-9+/=_-]{20,}/g,
  },
  {
    reason: 'sensitive query parameter',
    regex: /(?:^|[?&\s"'`])(email|quizSign|token|cookie|session|secret|auth)=([^&\s"'`<>]+)/gi,
  },
  {
    reason: 'Authorization Bearer token',
    regex: /\bBearer\s+[A-Za-z0-9._+/=-]{12,}/gi,
  },
  {
    reason: 'GitHub personal access token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  },
  {
    reason: 'OpenCode API key',
    regex: /\boc_sk_[A-Za-z0-9_-]{16,}/g,
  },
];

/**
 * Generates raw and iteratively URL-decoded variants (up to 3 passes) so
 * percent-encoded secrets (e.g. %40, %2540) cannot bypass scanning.
 */
function buildScanVariants(text) {
  const variants = [];
  let current = String(text ?? '');
  variants.push(current);
  for (let i = 0; i < 3; i += 1) {
    let next = current;
    try {
      next = decodeURIComponent(current.replace(/\+/g, ' '));
    } catch {
      next = current.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
    if (next === current) break;
    variants.push(next);
    current = next;
  }
  return variants;
}

/**
 * Scans text (raw and URL-decoded) for private emails, tokens, query secrets,
 * or any caller-supplied runtime denylist strings. Never returns secret values.
 */
export function scanTextForSecrets(text, runtimeDenylist = []) {
  const variants = buildScanVariants(text);
  const findings = [];
  const seen = new Set();

  const addFinding = (reason) => {
    if (!seen.has(reason)) {
      seen.add(reason);
      findings.push({ reason });
    }
  };

  for (const variant of variants) {
    for (const { reason, regex } of DEFAULT_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(variant)) {
        addFinding(reason);
      }
    }
    for (const secret of runtimeDenylist) {
      if (typeof secret !== 'string' || secret.trim().length < 4) continue;
      for (const secretVariant of buildScanVariants(secret)) {
        if (secretVariant.length >= 4 && variant.includes(secretVariant)) {
          addFinding('runtime denylist match');
        }
      }
    }
  }

  return findings;
}

/**
 * Redacts sensitive query parameter values from URLs before logging.
 * Keeps `questionId` readable while masking all other query values.
 */
export function redactUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  try {
    const parsed = new URL(urlStr, 'https://placeholder.local');
    const isRelative = !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(urlStr);
    const outParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (k === 'questionId') {
        outParams.append(k, v);
      } else if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) || v.length > 0) {
        outParams.append(k, '[REDACTED]');
      }
    }
    const qs = outParams.toString();
    if (isRelative) {
      return `${parsed.pathname}${qs ? `?${qs}` : ''}`;
    }
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return String(urlStr).replace(/([?&][^=&]+=)[^&\s]+/g, '$1[REDACTED]');
  }
}

/**
 * Verifies that none of the published files on disk contain secret leaks.
 */
export function assertPublishedFilesSafe(
  repoDir,
  files = ['report.json', 'README.md', 'extract.txt'],
  runtimeDenylist = [],
) {
  for (const relPath of files) {
    const absPath = path.join(repoDir, relPath);
    if (!fs.existsSync(absPath)) continue;
    const content = fs.readFileSync(absPath, 'utf8');
    const findings = scanTextForSecrets(content, runtimeDenylist);
    if (findings.length > 0) {
      const reasons = findings.map((f) => f.reason).join('; ');
      throw new Error(`Privacy scan failed on file ${relPath}: ${reasons}`);
    }
  }
}

/**
 * Verifies that the exact staged git blobs (`git show :<file>`) contain no leaks.
 */
export function assertStagedBlobsSafe(
  repoDir,
  files = ['report.json', 'README.md', 'extract.txt'],
  runtimeDenylist = [],
) {
  for (const relPath of files) {
    let blob = '';
    try {
      blob = execFileSync('git', ['show', `:${relPath}`], {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      continue;
    }
    const findings = scanTextForSecrets(blob, runtimeDenylist);
    if (findings.length > 0) {
      const reasons = findings.map((f) => f.reason).join('; ');
      throw new Error(`Privacy scan failed on staged blob :${relPath}: ${reasons}`);
    }
  }
}

/**
 * Ensures git commit author uses a GitHub noreply email and non-empty name.
 */
export function assertGitAuthorSafe(repoDir) {
  const name = execFileSync('git', ['config', 'user.name'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const email = execFileSync('git', ['config', 'user.email'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  if (!name) {
    throw new Error('git user.name is empty; refusing to commit.');
  }
  if (!email.toLowerCase().endsWith('@users.noreply.github.com')) {
    throw new Error(
      'git user.email must end with @users.noreply.github.com to protect student privacy.',
    );
  }
  return { name, email };
}
