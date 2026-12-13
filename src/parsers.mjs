const PLACEHOLDER_IDS = new Set([
  'YOUR-ID',
  'ID-SHOWN-ON-CHART',
  'EXAMPLE-ID',
  'TEST-ID',
  'N/A',
  'NA',
  'NONE',
  'NULL',
  'UNDEFINED',
]);

const DATE_CODE_PATTERN =
  /\b(?:D\d{1,3}|W\d{1,2}|M\d{1,2}|Q[1-4](?:-\d{2,4})?|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[- ]\d{1,2})\b/i;

/**
 * Parses an exact whole-dollar integer from raw numeric or formatted currency text.
 * Rejects decimals with non-zero cents, percentages, NaN, and Infinity.
 */
export function parseWholeDollar(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) return null;
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('%')) return null;

  let cleaned = trimmed
    .replace(/^(?:USD|US\$|\$)\s*/i, '')
    .replace(/\s*(?:USD)$/i, '')
    .trim();

  if (/^[+-]?\$\s*/.test(cleaned)) {
    cleaned = cleaned.replace(/\$\s*/, '');
  }

  // Reject ungrouped ambiguous spaces or letters
  if (/[^0-9.,+-]/.test(cleaned)) return null;

  // Handle optional .00 decimal suffix
  const dotMatch = cleaned.match(/^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d+))?$/);
  if (!dotMatch) return null;
  const intPart = dotMatch[1].replace(/,/g, '');
  const fracPart = dotMatch[2];
  if (fracPart !== undefined && !/^0+$/.test(fracPart)) return null;

  const value = Number(intPart);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

/**
 * Extracts (dateCode, wholeDollarInt) pairs from tooltip, canvas, or DOM text.
 * Prioritizes explicit currency or revenue-labeled values over bare integers so
 * day numbers, indices, and percentages are ignored.
 */
export function parseTooltipPairs(text, knownDateCodes = []) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const results = new Map();
  const lines = text
    .split(/\r?\n|\s{4,}/)
    .map((l) => l.trim())
    .filter(Boolean);

  const knownSet = new Set(knownDateCodes.map((c) => String(c).trim()).filter(Boolean));

  const findDateInText = (segment) => {
    for (const code of knownSet) {
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`);
      if (re.test(segment)) return code;
    }
    const m = segment.match(DATE_CODE_PATTERN);
    return m ? m[0] : null;
  };

  const findPreferredDollar = (segment, dateToken) => {
    // Priority 1: Explicit currency format ($12,345 or USD 12,345)
    const currencyMatches = [
      ...segment.matchAll(/(?:USD\s*|\$\s*)([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.0+)?)(?!\s*%)/gi),
    ];
    for (const m of currencyMatches) {
      const parsed = parseWholeDollar(`$${m[1]}`);
      if (parsed !== null) return parsed;
    }

    // Priority 2: Labeled revenue/value/amount field
    const labelMatches = [
      ...segment.matchAll(
        /(?:revenue|sales|amount|value|total)\s*[:=]\s*\$?\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.0+)?)(?!\s*%)/gi,
      ),
    ];
    for (const m of labelMatches) {
      const parsed = parseWholeDollar(m[1]);
      if (parsed !== null) return parsed;
    }

    // Priority 3: Delimited key:value or key -> value where numeric token follows separator
    const stripped = dateToken ? segment.replace(dateToken, ' ') : segment;
    const bareMatch = stripped.match(
      /(?:[:=]|->)\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d{2,}))(?:\.0+)?(?=$|\s)/,
    );
    if (bareMatch && !/%/.test(stripped)) {
      const parsed = parseWholeDollar(bareMatch[1]);
      if (parsed !== null) return parsed;
    }
    return null;
  };

  // First try single-line pairs (e.g., "D01: $12,345" or "D01 | Revenue: $12,345")
  for (const line of lines) {
    const dateCode = findDateInText(line);
    if (!dateCode) continue;
    const val = findPreferredDollar(line, dateCode);
    if (val !== null) {
      results.set(dateCode, val);
    }
  }

  // Second try adjacent two-line tooltips ("D01\n$12,345" or "Date: D01\nRevenue: $12,345")
  for (let i = 0; i < lines.length - 1; i += 1) {
    const dateCode = findDateInText(lines[i]);
    if (!dateCode || results.has(dateCode)) continue;
    const val = findPreferredDollar(lines[i + 1], dateCode);
    if (val !== null) {
      results.set(dateCode, val);
    }
  }

  // Third try full-block fallback when only one date code appears in the entire tooltip
  const allDates = [...new Set([...text.matchAll(new RegExp(DATE_CODE_PATTERN.source, 'gi'))].map((m) => m[0]))];
  for (const known of knownSet) {
    if (text.includes(known) && !allDates.includes(known)) allDates.push(known);
  }
  if (allDates.length === 1 && !results.has(allDates[0])) {
    const val = findPreferredDollar(text, allDates[0]);
    if (val !== null) {
      results.set(allDates[0], val);
    }
  }

  return [...results.entries()].map(([dateCode, value]) => ({ dateCode, value }));
}

/**
 * Extracts the chart's assignment ID from page text, headings, or labels.
 * Rejects template placeholders such as YOUR-ID or ID-SHOWN-ON-CHART.
 */
export function extractAssignmentIdFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const patterns = [
    /(?:assignment(?:\s*id)?|chart\s*id|report\s*id|series\s*id)\s*[:=]\s*["'`]?([A-Za-z0-9][A-Za-z0-9._-]{2,63})["'`]?/gi,
    /\bID\s*[:=]\s*["'`]?([A-Za-z0-9][A-Za-z0-9._-]{2,63})["'`]?/g,
  ];

  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const candidate = m[1].trim();
      if (!PLACEHOLDER_IDS.has(candidate.toUpperCase())) {
        return candidate;
      }
    }
  }
  return null;
}

function normalizeValuesMap(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return null;
  const values = {};
  for (const [k, v] of Object.entries(rawObj)) {
    const key = String(k).trim();
    if (!key) continue;
    const parsed = parseWholeDollar(v);
    if (parsed !== null) {
      values[key] = parsed;
    }
  }
  return Object.keys(values).length > 0 ? values : null;
}

/**
 * Extracts { assignment, values } from structured chart objects:
 * direct { assignment, values }, Chart.js, ECharts, Plotly, Highcharts, or record arrays.
 */
export function extractFromStructuredObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;

  let assignment = null;
  for (const key of ['assignment', 'assignmentId', 'chartId', 'id']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      const candidate = obj[key].trim();
      if (!PLACEHOLDER_IDS.has(candidate.toUpperCase())) {
        assignment = candidate;
        break;
      }
    }
  }

  // 1. Direct { assignment, values }
  if (obj.values && typeof obj.values === 'object' && !Array.isArray(obj.values)) {
    const values = normalizeValuesMap(obj.values);
    if (values) return { assignment, values };
  }

  // 2. Chart.js { labels, datasets: [{ data }] }
  if (Array.isArray(obj.labels) && Array.isArray(obj.datasets) && obj.datasets.length > 0) {
    const ds =
      obj.datasets.find((d) => Array.isArray(d?.data) && d.data.length === obj.labels.length) ||
      obj.datasets[0];
    if (ds && Array.isArray(ds.data)) {
      const values = {};
      for (let i = 0; i < obj.labels.length; i += 1) {
        const label = String(obj.labels[i] ?? '').trim();
        const rawVal = ds.data[i];
        const v =
          typeof rawVal === 'object' && rawVal !== null
            ? parseWholeDollar(rawVal.y ?? rawVal.value ?? rawVal.revenue)
            : parseWholeDollar(rawVal);
        if (label && v !== null) values[label] = v;
      }
      if (Object.keys(values).length > 0) return { assignment, values };
    }
  }

  // 3. ECharts { xAxis, series }
  const xData = Array.isArray(obj.xAxis) ? obj.xAxis[0]?.data : obj.xAxis?.data;
  if (Array.isArray(xData) && Array.isArray(obj.series) && obj.series.length > 0) {
    const s = obj.series.find((item) => Array.isArray(item?.data)) || obj.series[0];
    if (s && Array.isArray(s.data)) {
      const values = {};
      for (let i = 0; i < xData.length; i += 1) {
        const label = String(xData[i] ?? '').trim();
        const rawVal = s.data[i];
        const v =
          typeof rawVal === 'object' && rawVal !== null
            ? parseWholeDollar(rawVal.value ?? rawVal.y)
            : parseWholeDollar(rawVal);
        if (label && v !== null) values[label] = v;
      }
      if (Object.keys(values).length > 0) return { assignment, values };
    }
  }

  // 4. Plotly trace/data { x, y } or { data: [{ x, y }] }
  if (Array.isArray(obj.x) && Array.isArray(obj.y) && obj.x.length === obj.y.length) {
    const values = {};
    for (let i = 0; i < obj.x.length; i += 1) {
      const label = String(obj.x[i] ?? '').trim();
      const v = parseWholeDollar(obj.y[i]);
      if (label && v !== null) values[label] = v;
    }
    if (Object.keys(values).length > 0) return { assignment, values };
  }

  // 5. Highcharts { xAxis: { categories }, series: [{ data }] }
  const categories = Array.isArray(obj.xAxis)
    ? obj.xAxis[0]?.categories
    : obj.xAxis?.categories || obj.categories;
  if (Array.isArray(categories) && Array.isArray(obj.series) && obj.series.length > 0) {
    const s = obj.series.find((item) => Array.isArray(item?.data)) || obj.series[0];
    if (s && Array.isArray(s.data)) {
      const values = {};
      for (let i = 0; i < categories.length; i += 1) {
        const label = String(categories[i] ?? '').trim();
        const rawVal = s.data[i];
        const v =
          typeof rawVal === 'object' && rawVal !== null
            ? parseWholeDollar(rawVal.y ?? rawVal.value)
            : parseWholeDollar(rawVal);
        if (label && v !== null) values[label] = v;
      }
      if (Object.keys(values).length > 0) return { assignment, values };
    }
  }

  // 6. Array of row records [{ date/code/label, revenue/value/amount }]
  if (Array.isArray(obj)) {
    const values = {};
    for (const item of obj) {
      if (!item || typeof item !== 'object') continue;
      const label =
        item.date ?? item.code ?? item.label ?? item.day ?? item.period ?? item.x ?? item.name;
      const rawVal = item.revenue ?? item.value ?? item.amount ?? item.total ?? item.sales ?? item.y;
      const v = parseWholeDollar(rawVal);
      if (label !== undefined && label !== null && String(label).trim() && v !== null) {
        values[String(label).trim()] = v;
      }
    }
    if (Object.keys(values).length > 0) return { assignment, values };
  }

  // 7. Nested search across common wrapper keys
  for (const childKey of ['data', 'chart', 'payload', 'config', 'options', 'series']) {
    if (obj[childKey] && typeof obj[childKey] === 'object') {
      const nested = extractFromStructuredObject(obj[childKey], depth + 1);
      if (nested) {
        return {
          assignment: nested.assignment || assignment,
          values: nested.values,
        };
      }
    }
  }

  return null;
}

/**
 * Validates the exact GA6 report.json schema.
 */
export function validateReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Report must be a JSON object.');
  }
  if (typeof report.assignment !== 'string' || !report.assignment.trim()) {
    throw new Error('Report assignment must be a non-empty string.');
  }
  const trimmedId = report.assignment.trim();
  if (PLACEHOLDER_IDS.has(trimmedId.toUpperCase())) {
    throw new Error(`Report assignment cannot be a placeholder (${trimmedId}).`);
  }
  if (!report.values || typeof report.values !== 'object' || Array.isArray(report.values)) {
    throw new Error('Report values must be a non-null plain object.');
  }
  const entries = Object.entries(report.values);
  if (entries.length === 0) {
    throw new Error('Report values must contain at least one date entry.');
  }
  for (const [k, v] of entries) {
    if (!k || typeof k !== 'string' || !k.trim()) {
      throw new Error('Report values keys must be non-empty strings.');
    }
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
      throw new Error(`Value for ${k} must be an exact safe integer, got ${String(v)}.`);
    }
  }
  return {
    assignment: trimmedId,
    values: Object.fromEntries(entries),
  };
}

/**
 * Extracts numeric best score from GA6 status/feedback text.
 * Never relies on the "Solved" badge alone.
 */
export function parseBestScore(statusText) {
  if (typeof statusText !== 'string') return null;
  const m = statusText.match(/Best\s+(?:score|mark)\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) ? num : null;
}

/**
 * Builds and validates a 40-character commit permalink to GitHub.
 */
export function buildCommitPermalink(owner, repo, sha, filePath = 'report.json') {
  if (!owner || !repo) {
    throw new Error('GitHub owner and repo are required.');
  }
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`Expected 40-character lowercase hex commit SHA, got: ${String(sha)}`);
  }
  const cleanPath = String(filePath).replace(/^\/+/, '');
  return `https://github.com/${owner}/${repo}/blob/${sha}/${cleanPath}`;
}
