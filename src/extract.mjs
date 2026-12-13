import {
  extractAssignmentIdFromText,
  extractFromStructuredObject,
  parseTooltipPairs,
  parseWholeDollar,
  validateReport,
} from './parsers.mjs';
import { scanTextForSecrets } from './privacy.mjs';

const X_LABEL_PATTERN =
  /^(?:D\d{1,3}|W\d{1,2}|M\d{1,2}|Q[1-4](?:-\d{2,4})?|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[- ]\d{1,2})$/i;

/**
 * Installs pre-navigation capture hooks BEFORE page.goto(chartUrl).
 * Captures canvas text draws, JSON.parse payloads, and DOM tooltip mutations,
 * plus network JSON/text responses.
 */
export async function installPageCaptureHooks(page) {
  const captureState = {
    responses: [],
  };

  await page.addInitScript(() => {
    const cap = {
      canvasTexts: [],
      parsedJson: [],
      mutations: [],
      pushCanvasText(text, x, y, method) {
        if (typeof text !== 'string') return;
        const trimmed = text.trim();
        if (!trimmed) return;
        this.canvasTexts.push({
          text: trimmed,
          x: Number.isFinite(x) ? Math.round(x) : 0,
          y: Number.isFinite(y) ? Math.round(y) : 0,
          method,
          ts: Date.now(),
        });
        if (this.canvasTexts.length > 8000) {
          this.canvasTexts.splice(0, 2000);
        }
      },
    };
    Object.defineProperty(window, '__GA6_CAPTURE__', {
      value: cap,
      writable: false,
      configurable: false,
    });

    const origFillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function wrappedFillText(text, x, y, ...rest) {
      try {
        cap.pushCanvasText(String(text), x, y, 'fillText');
      } catch {
        // ignore capture errors
      }
      return origFillText.call(this, text, x, y, ...rest);
    };

    const origStrokeText = CanvasRenderingContext2D.prototype.strokeText;
    CanvasRenderingContext2D.prototype.strokeText = function wrappedStrokeText(text, x, y, ...rest) {
      try {
        cap.pushCanvasText(String(text), x, y, 'strokeText');
      } catch {
        // ignore capture errors
      }
      return origStrokeText.call(this, text, x, y, ...rest);
    };

    const origParse = JSON.parse;
    JSON.parse = function wrappedJsonParse(text, reviver) {
      const parsed = origParse.call(this, text, reviver);
      try {
        if (parsed && typeof parsed === 'object' && cap.parsedJson.length < 200) {
          cap.parsedJson.push(parsed);
        }
      } catch {
        // ignore capture errors
      }
      return parsed;
    };

    const startObserver = () => {
      const root = document.body || document.documentElement;
      if (!root) return;
      const obs = new MutationObserver((records) => {
        for (const rec of records) {
          const target = rec.target;
          const el = target?.nodeType === 1 ? target : target?.parentElement;
          const txt = el?.innerText?.trim?.() || target?.textContent?.trim?.() || '';
          if (txt && txt.length <= 400) {
            cap.mutations.push(txt);
            if (cap.mutations.length > 4000) {
              cap.mutations.splice(0, 1000);
            }
          }
        }
      });
      obs.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    } else {
      startObserver();
    }
  });

  page.on('response', async (response) => {
    try {
      const status = response.status();
      if (status < 200 || status >= 400) return;
      const ct = (response.headers()['content-type'] || '').toLowerCase();
      if (!/(json|text|svg|javascript|html)/.test(ct)) return;
      const body = await response.text().catch(() => '');
      if (!body || body.length > 2_000_000) return;
      let json = null;
      if (ct.includes('json') || body.trimStart().startsWith('{') || body.trimStart().startsWith('[')) {
        try {
          json = JSON.parse(body);
        } catch {
          json = null;
        }
      }
      captureState.responses.push({
        status,
        contentType: ct,
        text: json ? '' : body.slice(0, 200_000),
        json,
      });
    } catch {
      // ignore closed/streaming response errors
    }
  });

  return captureState;
}

async function inspectStructuredDomAndGlobals(page) {
  return page.evaluate(() => {
    const candidates = [];
    const pageText = document.body?.innerText || '';
    const title = document.title || '';

    // 1. JSON.parse captures from init script
    const cap = window.__GA6_CAPTURE__;
    if (cap && Array.isArray(cap.parsedJson)) {
      for (const item of cap.parsedJson) {
        candidates.push(item);
      }
    }

    // 2. Inline JSON / script tags
    for (const script of document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__')) {
      try {
        candidates.push(JSON.parse(script.textContent || ''));
      } catch {
        // ignore invalid json
      }
    }

    // 3. Chart.js global or per-canvas instance
    try {
      if (window.Chart?.instances) {
        const list = Array.isArray(window.Chart.instances)
          ? window.Chart.instances
          : Object.values(window.Chart.instances);
        for (const ch of list) {
          if (ch?.data) candidates.push(ch.data);
          if (ch?.config?.data) candidates.push(ch.config.data);
        }
      }
      for (const canvas of document.querySelectorAll('canvas')) {
        if (typeof window.Chart?.getChart === 'function') {
          const ch = window.Chart.getChart(canvas);
          if (ch?.data) candidates.push(ch.data);
        }
        for (const key of Object.getOwnPropertyNames(canvas)) {
          if (key.startsWith('$') || key.toLowerCase().includes('chart')) {
            const val = canvas[key];
            if (val?.data) candidates.push(val.data);
            if (val?.config?.data) candidates.push(val.config.data);
          }
        }
      }
    } catch {
      // ignore
    }

    // 4. ECharts
    try {
      for (const el of document.querySelectorAll('[_echarts_instance_]')) {
        const inst = window.echarts?.getInstanceByDom?.(el);
        if (inst?.getOption) candidates.push(inst.getOption());
      }
    } catch {
      // ignore
    }

    // 5. Plotly
    try {
      for (const el of document.querySelectorAll('.js-plotly-plot')) {
        if (Array.isArray(el.data)) {
          for (const trace of el.data) candidates.push(trace);
        }
      }
    } catch {
      // ignore
    }

    // 6. Highcharts
    try {
      if (Array.isArray(window.Highcharts?.charts)) {
        for (const ch of window.Highcharts.charts) {
          if (!ch) continue;
          const categories = ch.xAxis?.[0]?.categories;
          const series = (ch.series || []).map((s) => ({
            data: (s.data || []).map((pt) => pt.y),
          }));
          if (categories && series.length) {
            candidates.push({ categories, series });
          }
        }
      }
    } catch {
      // ignore
    }

    // 7. D3 __data__ on SVG marks
    const d3Records = [];
    for (const el of document.querySelectorAll('svg rect, svg circle, svg path, svg g')) {
      if (el.__data__ && typeof el.__data__ === 'object') {
        d3Records.push(el.__data__);
      }
    }
    if (d3Records.length > 0) candidates.push(d3Records);

    // 8. SVG titles / aria-labels / data-* attributes
    const svgTexts = [];
    for (const el of document.querySelectorAll('svg title, svg [aria-label], svg [data-value], svg [data-date]')) {
      const pieces = [
        el.textContent?.trim(),
        el.getAttribute?.('aria-label'),
        el.getAttribute?.('data-date'),
        el.getAttribute?.('data-label'),
        el.getAttribute?.('data-value'),
      ].filter(Boolean);
      if (pieces.length) svgTexts.push(pieces.join(' '));
    }

    // 9. HTML tables
    const tablePairs = [];
    for (const row of document.querySelectorAll('table tr')) {
      const cells = [...row.querySelectorAll('th, td')].map((c) => c.innerText.trim());
      if (cells.length >= 2) tablePairs.push(cells.join(' | '));
    }

    // 10. Collect visible x-axis / text labels
    const axisCandidates = new Set();
    for (const el of document.querySelectorAll('svg text, .x-axis *, [class*="axis"] *, th, td')) {
      const t = el.textContent?.trim();
      if (t && t.length <= 24) axisCandidates.add(t);
    }
    if (cap && Array.isArray(cap.canvasTexts)) {
      for (const item of cap.canvasTexts) {
        if (item.text && item.text.length <= 24) axisCandidates.add(item.text);
      }
    }

    return {
      title,
      pageText,
      candidates,
      svgTexts,
      tablePairs,
      axisLabels: [...axisCandidates],
      canvasTexts: cap?.canvasTexts || [],
      mutations: cap?.mutations || [],
    };
  });
}

function collectValuesFromTexts(texts, knownDateCodes) {
  const out = {};
  for (const txt of texts) {
    for (const { dateCode, value } of parseTooltipPairs(txt, knownDateCodes)) {
      out[dateCode] = value;
    }
  }
  return out;
}

async function performHoverSweep(page, expectedLabels, deep = false) {
  const target = await page.evaluate(() => {
    const rects = [];
    for (const el of document.querySelectorAll('canvas, svg')) {
      const r = el.getBoundingClientRect();
      if (r.width >= 120 && r.height >= 80) {
        rects.push({
          tag: el.tagName.toLowerCase(),
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
          area: r.width * r.height,
        });
      }
    }
    rects.sort((a, b) => b.area - a.area);
    return rects[0] || null;
  });

  if (!target) return;

  // Hover individual SVG marks first when present
  const svgMarkBoxes = await page.evaluate(() => {
    const boxes = [];
    for (const el of document.querySelectorAll('svg rect, svg circle, svg path.point, svg [data-value]')) {
      const r = el.getBoundingClientRect();
      if (r.width > 1 && r.height > 1 && r.width < 120 && r.height < 400) {
        boxes.push({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      }
    }
    return boxes.slice(0, 150);
  });

  for (const pt of svgMarkBoxes) {
    await page.mouse.move(pt.x, pt.y);
    await page.waitForTimeout(15);
  }

  const steps = deep ? 320 : 160;
  const bands = deep ? [0.22, 0.38, 0.55, 0.72, 0.86] : [0.3, 0.52, 0.75];
  const padX = Math.min(18, target.width * 0.03);
  const startX = target.x + padX;
  const spanX = Math.max(10, target.width - padX * 2);

  for (const band of bands) {
    const py = target.y + target.height * band;
    for (let i = 0; i <= steps; i += 1) {
      const px = startX + (spanX * i) / steps;
      await page.mouse.move(px, py);
      await page.waitForTimeout(8);
    }
  }

  // Targeted vertical sweep over any x-axis canvas coordinates for expected labels
  if (expectedLabels.length > 0) {
    const xCoords = await page.evaluate((labels) => {
      const cap = window.__GA6_CAPTURE__;
      const hits = [];
      const set = new Set(labels);
      for (const item of cap?.canvasTexts || []) {
        if (set.has(item.text)) hits.push(item.x);
      }
      return [...new Set(hits)];
    }, expectedLabels);

    const canvasBox = await page.evaluate(() => {
      const c = [...document.querySelectorAll('canvas')].sort(
        (a, b) => b.width * b.height - a.width * a.height,
      )[0];
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, attrW: c.width };
    });

    if (canvasBox && xCoords.length > 0) {
      const scale = canvasBox.attrW ? canvasBox.width / canvasBox.attrW : 1;
      for (const rawX of xCoords) {
        const px = canvasBox.left + rawX * scale;
        if (px < canvasBox.left || px > canvasBox.left + canvasBox.width) continue;
        for (const band of [0.2, 0.35, 0.5, 0.65, 0.8]) {
          await page.mouse.move(px, canvasBox.top + canvasBox.height * band);
          await page.waitForTimeout(15);
        }
      }
    }
  }
}

/**
 * Extracts and validates the exact chart report from a loaded chart page.
 * Returns { report, diagnostics } without exposing private URLs or credentials.
 */
export async function extractChartFromPage(page, captureState, options = {}) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('canvas, svg, table, [data-assignment], main, body', {
    timeout: 15_000,
  }).catch(() => {});
  await page.waitForTimeout(1500);

  let domSnap = await inspectStructuredDomAndGlobals(page);
  const allTextsForId = [
    domSnap.title,
    domSnap.pageText,
    ...(domSnap.canvasTexts || []).map((c) => c.text),
    ...(captureState?.responses || []).map((r) => r.text),
  ].join('\n');

  let assignmentId = extractAssignmentIdFromText(allTextsForId);
  const values = {};

  // Pass 1: Structured candidates (network JSON, JSON.parse, Chart.js, ECharts, Plotly, Highcharts, D3)
  const structuredCandidates = [
    ...(captureState?.responses || []).map((r) => r.json).filter(Boolean),
    ...(domSnap.candidates || []),
  ];

  for (const cand of structuredCandidates) {
    const extracted = extractFromStructuredObject(cand);
    if (!extracted) continue;
    if (!assignmentId && extracted.assignment) {
      assignmentId = extracted.assignment;
    }
    Object.assign(values, extracted.values);
  }

  // Known x-axis date codes visible on page/canvas/SVG
  const knownDateCodes = [
    ...new Set(
      (domSnap.axisLabels || []).filter((lbl) => X_LABEL_PATTERN.test(lbl)),
    ),
  ];

  // Parse any SVG aria-labels, titles, and HTML tables
  Object.assign(
    values,
    collectValuesFromTexts([...(domSnap.svgTexts || []), ...(domSnap.tablePairs || [])], knownDateCodes),
  );

  const missingExpected = () => knownDateCodes.filter((c) => values[c] === undefined);

  // Pass 2: Hover sweep if structured pass was incomplete or deep mode requested
  if (Object.keys(values).length === 0 || missingExpected().length > 0 || options.deep) {
    await performHoverSweep(page, missingExpected(), Boolean(options.deep));
    domSnap = await inspectStructuredDomAndGlobals(page);

    if (!assignmentId) {
      assignmentId = extractAssignmentIdFromText(
        [
          domSnap.title,
          domSnap.pageText,
          ...(domSnap.canvasTexts || []).map((c) => c.text),
        ].join('\n'),
      );
    }

    const updatedKnown = [
      ...new Set([
        ...knownDateCodes,
        ...(domSnap.axisLabels || []).filter((lbl) => X_LABEL_PATTERN.test(lbl)),
      ]),
    ];

    const groupedCanvasLines = [];
    const byTimeWindow = [];
    for (const entry of domSnap.canvasTexts || []) {
      byTimeWindow.push(entry.text);
    }
    for (let i = 0; i < byTimeWindow.length; i += 1) {
      groupedCanvasLines.push(byTimeWindow.slice(i, i + 4).join(' | '));
    }

    const hoverTexts = [
      ...(domSnap.mutations || []),
      ...groupedCanvasLines,
      ...(domSnap.svgTexts || []),
    ];
    Object.assign(values, collectValuesFromTexts(hoverTexts, updatedKnown));

    // If still missing expected axis labels, perform a deeper second sweep
    const stillMissing = updatedKnown.filter((c) => values[c] === undefined);
    if (!options.deep && stillMissing.length > 0) {
      await performHoverSweep(page, stillMissing, true);
      domSnap = await inspectStructuredDomAndGlobals(page);
      const retryLines = (domSnap.canvasTexts || []).map((e) => e.text);
      const retryGroups = retryLines.map((_, idx) => retryLines.slice(idx, idx + 4).join(' | '));
      Object.assign(
        values,
        collectValuesFromTexts([...(domSnap.mutations || []), ...retryGroups], updatedKnown),
      );
    }
  }

  // Last-resort check: scan full page text for explicit "D01: $12,345" lines
  if (Object.keys(values).length === 0) {
    Object.assign(values, collectValuesFromTexts([domSnap.pageText], knownDateCodes));
  }

  // Normalize integer values
  for (const [k, v] of Object.entries(values)) {
    const parsed = parseWholeDollar(v);
    if (parsed !== null) values[k] = parsed;
  }

  const report = validateReport({
    assignment: assignmentId,
    values,
  });

  return {
    report,
    diagnostics: {
      knownDateCodes,
      extractedCount: Object.keys(report.values).length,
      canvasTextCount: (domSnap.canvasTexts || []).length,
      mutationCount: (domSnap.mutations || []).length,
      responseCount: (captureState?.responses || []).length,
    },
  };
}

function scrubPrivateStrings(text, runtimeDenylist = []) {
  let out = String(text || '');
  for (const secret of runtimeDenylist) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    out = out.split(secret).join('[REDACTED]');
    try {
      const enc = encodeURIComponent(secret);
      if (enc && enc.length >= 4) out = out.split(enc).join('[REDACTED]');
    } catch {
      // ignore
    }
  }
  out = out.replace(/([?&](?:email|quizSign|token|auth|secret|cookie)=)[^&\s"'`<>]+/gi, '$1[REDACTED]');
  out = out.replace(/\bv\d+\.\d{8,}\.[A-Za-z0-9+/=_-]{20,}/g, '[REDACTED_TOKEN]');
  out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]');
  return out;
}

/**
 * Captures a privacy-scrubbed HTML + JSON artifact bundle for OpenCode AI recovery.
 */
export async function collectSanitizedPageSnapshot(page, captureState, runtimeDenylist = []) {
  const domSnap = await inspectStructuredDomAndGlobals(page).catch(() => ({}));
  const rawHtml = await page.content().catch(() => '');
  const html = scrubPrivateStrings(rawHtml, runtimeDenylist).slice(0, 400_000);

  const summary = {
    title: scrubPrivateStrings(domSnap.title || '', runtimeDenylist),
    pageText: scrubPrivateStrings(domSnap.pageText || '', runtimeDenylist).slice(0, 40_000),
    axisLabels: domSnap.axisLabels || [],
    tablePairs: domSnap.tablePairs || [],
    svgTexts: domSnap.svgTexts || [],
    candidates: domSnap.candidates || [],
    canvasTexts: (domSnap.canvasTexts || []).slice(-3000),
    mutations: (domSnap.mutations || []).slice(-1500),
    responses: (captureState?.responses || []).map((r) => ({
      status: r.status,
      contentType: r.contentType,
      json: r.json,
      text: scrubPrivateStrings(r.text || '', runtimeDenylist).slice(0, 80_000),
    })),
  };

  let summaryJson = scrubPrivateStrings(JSON.stringify(summary, null, 2), runtimeDenylist);
  if (scanTextForSecrets(summaryJson, runtimeDenylist).length > 0) {
    summaryJson = JSON.stringify({ note: 'Summary redacted due to privacy check', axisLabels: domSnap.axisLabels || [] });
  }
  return { html, summaryJson };
}
