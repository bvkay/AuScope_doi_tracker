#!/usr/bin/env node
/**
 * AuScope DOI Tracker — F-UJI probe
 *
 * Scores a handful of identifiers (DOIs or landing-page URLs) on one or more
 * running F-UJI servers and sets the results side by side. For questions
 * like "what does F-UJI make of this new landing page?" before any DOI
 * points at it.
 *
 * It writes nothing into data/ or docs/ and touches no series: the output is
 * one JSON file and a Markdown summary.
 *
 *   PROBE_IDENTIFIERS  DOIs or URLs, separated by spaces, commas or new lines.
 *                      A bare DOI (10.xxxx/...) is sent as https://doi.org/<doi>;
 *                      anything else is sent exactly as given.
 *   PROBE_TARGETS      label=url pairs separated by spaces, for example
 *                      "3.5.0=http://localhost:1071 4.0.1=http://localhost:1072 4.0.1+headless=http://localhost:1072"
 *                      A label ending in "+headless" sends use_headless: true
 *                      (F-UJI 4 only).
 *   PROBE_OUT          output JSON path (default fair-probe.json)
 *   GITHUB_STEP_SUMMARY  when set (GitHub Actions), the summary is appended there
 *
 * Usage: PROBE_IDENTIFIERS="10.25914/zhb7-3e78 https://example.org/record/1" \
 *        PROBE_TARGETS="3.5.0=http://localhost:1071" node src/fair-probe.js
 */

const fs = require('fs');
const { sleep } = require('./utils');

const AUTH = 'Basic ' + Buffer.from(
  (process.env.FUJI_USER || 'marvel') + ':' + (process.env.FUJI_PASS || 'wonderwoman')
).toString('base64');
const METRIC_VERSION = 'metrics_v0.8';
const TIMEOUT_MS = 300000;
const PAUSE_MS = process.env.FUJI_PAUSE_MS != null ? Number(process.env.FUJI_PAUSE_MS) : 1000;
const OUT = process.env.PROBE_OUT || 'fair-probe.json';
const MAX_IDENTIFIERS = 40;

const identifiers = [...new Set((process.env.PROBE_IDENTIFIERS || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
const targets = (process.env.PROBE_TARGETS || '').split(/\s+/).filter(Boolean).map(t => {
  const i = t.indexOf('=');
  return i > 0 ? { label: t.slice(0, i), url: t.slice(i + 1).replace(/\/+$/, ''), headless: /\+headless$/.test(t.slice(0, i)) } : null;
});

function fail(why) { console.error('Stopped: ' + why); process.exit(1); }

async function evaluate(target, identifier) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const request = {
      object_identifier: /^10\.\d{4,9}\//.test(identifier) ? 'https://doi.org/' + identifier : identifier,
      test_debug: false,
      use_datacite: true,
      metric_version: METRIC_VERSION,
    };
    if (target.headless) request.use_headless = true;
    const res = await fetch(target.url + '/fuji/api/v1/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: AUTH },
      body: JSON.stringify(request),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const body = await res.json();
    const pct = (body.summary || {}).score_percent || {};
    const round1 = v => (typeof v === 'number' ? Math.round(v * 10) / 10 : null);
    if (typeof pct.FAIR !== 'number') throw new Error('no score in response');
    return {
      ok: true, score: round1(pct.FAIR), f: round1(pct.F), a: round1(pct.A), i: round1(pct.I), r: round1(pct.R),
      software_version: body.software_version || null,
      resolved_url: body.resolved_url || null,
      checks: (body.results || []).map(r => [r.metric_identifier, (r.score || {}).earned, (r.score || {}).total, r.metric_name || '']),
      seconds: Math.round((Date.now() - t0) / 1000),
    };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'timed out' : err.message, seconds: Math.round((Date.now() - t0) / 1000) };
  } finally {
    clearTimeout(timer);
  }
}

// Markdown table cells: no pipes, no line breaks, no HTML.
const cell = v => String(v == null ? '' : v).replace(/[|\r\n<>]/g, ' ').trim();

function summary(results) {
  const by = (id, label) => results.find(r => r.identifier === id && r.target === label);
  const labels = targets.map(t => t.label);
  const lines = ['## F-UJI probe', '', 'Score in per cent, metric set v0.8 (17 checks, 26 points). Each cell is one assessment made in this run.', '',
    '| Identifier | ' + labels.map(cell).join(' | ') + ' |', '|---|' + labels.map(() => '---:').join('|') + '|'];
  for (const id of identifiers) {
    lines.push('| ' + cell(id) + ' | ' + labels.map(l => { const r = by(id, l); return !r ? '' : r.ok ? r.score : 'failed: ' + cell(r.error); }).join(' | ') + ' |');
  }
  // Check by check, one table per check that differs anywhere; the rest are listed in one line.
  const ids = []; const names = {}; const total = {};
  for (const r of results) for (const c of (r.checks || [])) { if (!ids.includes(c[0])) ids.push(c[0]); names[c[0]] = c[3]; total[c[0]] = c[2]; }
  const earned = (r, id) => { const c = r && r.ok ? r.checks.find(x => x[0] === id) : null; return c ? c[1] : null; };
  const same = [], differ = [];
  for (const id of ids) {
    const vals = new Set(results.filter(r => r.ok).map(r => earned(r, id)));
    (vals.size > 1 ? differ : same).push(id);
  }
  if (differ.length) {
    lines.push('', '### Checks that differ', '', 'Points earned. A blank cell is an assessment that failed.');
    for (const id of differ) {
      lines.push('', '**' + cell(id) + '** (' + cell(total[id]) + ' points): ' + cell(names[id]), '',
        '| Identifier | ' + labels.map(cell).join(' | ') + ' |', '|---|' + labels.map(() => '---:').join('|') + '|');
      for (const idf of identifiers) lines.push('| ' + cell(idf) + ' | ' + labels.map(l => { const v = earned(by(idf, l), id); return v == null ? '' : v; }).join(' | ') + ' |');
    }
  }
  if (same.length) {
    lines.push('', '### Checks with the same points everywhere', '',
      same.map(id => { const any = results.find(r => r.ok); return cell(id) + ' ' + earned(any, id) + '/' + total[id]; }).join(' · '));
  }
  return lines.join('\n') + '\n';
}

async function run() {
  if (!identifiers.length) fail('PROBE_IDENTIFIERS is empty. Give DOIs or URLs separated by spaces.');
  if (identifiers.length > MAX_IDENTIFIERS) fail('PROBE_IDENTIFIERS holds ' + identifiers.length + ' entries; the probe takes at most ' + MAX_IDENTIFIERS + '. For more, use a series.');
  if (!targets.length || targets.some(t => !t || !/^https?:\/\//.test(t.url))) fail('PROBE_TARGETS must be label=http(s)://host:port pairs separated by spaces.');
  for (const id of identifiers) if (!/^10\.\d{4,9}\/\S+$/.test(id) && !/^https?:\/\/\S+$/.test(id)) fail('"' + id + '" is neither a DOI nor an http(s) URL.');

  // Every server must answer before the first assessment: a probe with one side missing compares nothing.
  for (const url of [...new Set(targets.map(t => t.url))]) {
    try { const res = await fetch(url + '/fuji/api/v1/ui/', { headers: { Authorization: AUTH } }); if (!res.ok) throw new Error('HTTP ' + res.status); }
    catch (err) { fail('no F-UJI server answered at ' + url + ' (' + err.message + ').'); }
  }

  console.log('F-UJI probe: ' + identifiers.length + ' identifier(s) x ' + targets.length + ' target(s)\n');
  const results = [];
  for (const id of identifiers) {
    for (const t of targets) {
      const r = await evaluate(t, id);
      results.push(Object.assign({ identifier: id, target: t.label, headless: t.headless }, r));
      console.log('[' + t.label + '] ' + id + ' — ' + (r.ok ? r.score + '% in ' + r.seconds + 's' : 'FAILED (' + r.error + ')'));
      if (PAUSE_MS > 0) await sleep(PAUSE_MS);
    }
  }
  fs.writeFileSync(OUT, JSON.stringify({
    generated: new Date().toISOString(),
    metric_version: METRIC_VERSION.replace('metrics_v', ''),
    targets: targets.map(t => ({ label: t.label, headless: t.headless })),
    identifiers: identifiers,
    results: results,
  }, null, 2));
  const md = summary(results);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log('\n' + md);
  console.log('Wrote ' + OUT + ' (' + results.filter(r => r.ok).length + ' of ' + results.length + ' assessments succeeded).');
  if (!results.some(r => r.ok)) process.exit(1);
}

if (require.main === module) {
  run().catch(err => { console.error('Fatal: ' + err.message); process.exit(1); });
}
