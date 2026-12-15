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
 *   PROBE_METRIC_SETS  F-UJI metric sets, separated by spaces or commas (default
 *                      "0.8", the set both series use). With more than one, every
 *                      target is scored once per set, for example "0.8 0.5 0.5env"
 *                      to set F-UJI's draft earth and environmental sciences
 *                      variant (0.5env) beside the general set it was built on (0.5).
 *                      A name is the part of the server's fuji_server/yaml/metrics_v<name>.yaml
 *                      between "metrics_v" and ".yaml".
 *   PROBE_DETAIL       "1" keeps, for every check, what F-UJI says it found (its
 *                      `output`) and its debug messages. For questions like "which
 *                      tag on this page earned the points?". Larger file, same scores.
 *   PROBE_OUT          output JSON path (default fair-probe.json). Rewritten after
 *                      each identifier with "complete": false, so a run that is cut
 *                      off keeps what it had.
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
const DEFAULT_METRIC_SET = '0.8';
const MAX_METRIC_SETS = 4;
const TIMEOUT_MS = 300000;
const PAUSE_MS = process.env.FUJI_PAUSE_MS != null ? Number(process.env.FUJI_PAUSE_MS) : 1000;
const OUT = process.env.PROBE_OUT || 'fair-probe.json';
const MAX_IDENTIFIERS = 40;

const identifiers = [...new Set((process.env.PROBE_IDENTIFIERS || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
const targets = (process.env.PROBE_TARGETS || '').split(/\s+/).filter(Boolean).map(t => {
  const i = t.indexOf('=');
  return i > 0 ? { label: t.slice(0, i), url: t.slice(i + 1).replace(/\/+$/, ''), headless: /\+headless$/.test(t.slice(0, i)) } : null;
});

const metricSets = [...new Set((process.env.PROBE_METRIC_SETS || '').split(/[\s,]+/).map(s => s.trim().replace(/^metrics_v/, '').replace(/\.yaml$/, '')).filter(Boolean))];
if (!metricSets.length) metricSets.push(DEFAULT_METRIC_SET);
const DETAIL = process.env.PROBE_DETAIL === '1' || process.env.PROBE_DETAIL === 'true';
// One column per target and metric set. With a single set the column is the target, as before.
const columns = [];
for (const set of metricSets) for (const t of targets) columns.push({ target: t, set: set, label: (t ? t.label : '') + (metricSets.length > 1 ? ' · v' + set : '') });

function fail(why) { console.error('Stopped: ' + why); process.exit(1); }

async function evaluate(target, identifier, set) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const request = {
      object_identifier: /^10\.\d{4,9}\//.test(identifier) ? 'https://doi.org/' + identifier : identifier,
      test_debug: DETAIL,
      use_datacite: true,
      metric_version: 'metrics_v' + set,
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
      // What the server says it used. Not a reliable label: F-UJI reads only the number from a set's name
      // (0.5env is "0.5" to it) and reports a variant's checks and tests under the general identifiers
      // (FsF-F2-01M-env comes back as FsF-F2-01M). The set this probe asked for is in metric_set; the
      // test names below come from the file the server loaded.
      reported_metric_version: body.metric_version != null ? body.metric_version : null,
      metric_specification: body.metric_specification || null,
      resolved_url: body.resolved_url || null,
      // [identifier, points earned, points available, name, maturity, [[test, status, earned, available, maturity, name], ...]]
      checks: (body.results || []).map(r => [r.metric_identifier, (r.score || {}).earned, (r.score || {}).total, r.metric_name || '',
        r.maturity != null ? r.maturity : null,
        Object.entries(r.metric_tests || {}).map(([tid, t]) => [tid, (t || {}).metric_test_status || null, ((t || {}).metric_test_score || {}).earned, ((t || {}).metric_test_score || {}).total,
          (t || {}).metric_test_maturity != null ? t.metric_test_maturity : null, (t || {}).metric_test_name || ''])]),
      // PROBE_DETAIL only: per check, what F-UJI says it found and its debug messages.
      detail: DETAIL ? Object.fromEntries((body.results || []).map(r => [r.metric_identifier, { output: r.output != null ? r.output : null, debug: r.test_debug || [] }])) : undefined,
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
  const by = (id, label) => results.find(r => r.identifier === id && r.column === label);
  const earned = (r, id) => { const c = r && r.ok ? r.checks.find(x => x[0] === id) : null; return c ? c[1] : null; };
  const head = labels => ['| Identifier | ' + labels.map(cell).join(' | ') + ' |', '|---|' + labels.map(() => '---:').join('|') + '|'];
  const labels = columns.map(c => c.label);
  const lines = ['## F-UJI probe', '', 'Score in per cent. Each cell is one assessment made in this run.', ''];
  // What each metric set held, read from the answers themselves.
  for (const set of metricSets) {
    const shapes = [...new Set(results.filter(r => r.ok && r.metric_set === set).map(r => r.checks.length + ' checks, ' + r.checks.reduce((a, c) => a + (Number(c[2]) || 0), 0) + ' points'))];
    lines.push('- Metric set v' + cell(set) + ': ' + (shapes.length ? shapes.join(' / ') : 'no assessment succeeded'));
  }
  lines.push('', ...head(labels));
  for (const id of identifiers) {
    lines.push('| ' + cell(id) + ' | ' + labels.map(l => { const r = by(id, l); return !r ? '' : r.ok ? r.score : 'failed: ' + cell(r.error); }).join(' | ') + ' |');
  }

  // Within one metric set: check by check, one table per check that differs anywhere; the rest in one line.
  for (const set of metricSets) {
    const mine = results.filter(r => r.metric_set === set);
    const cols = columns.filter(c => c.set === set).map(c => c.label);
    const ids = []; const names = {}; const total = {};
    for (const r of mine) for (const c of (r.checks || [])) { if (!ids.includes(c[0])) ids.push(c[0]); names[c[0]] = c[3]; total[c[0]] = c[2]; }
    const same = [], differ = [];
    for (const id of ids) {
      const vals = new Set(mine.filter(r => r.ok).map(r => earned(r, id)));
      (vals.size > 1 ? differ : same).push(id);
    }
    const of = metricSets.length > 1 ? ', metric set v' + cell(set) : '';
    if (differ.length) {
      lines.push('', '### Checks that differ' + of, '', 'Points earned. A blank cell is an assessment that failed.');
      for (const id of differ) {
        lines.push('', '**' + cell(id) + '** (' + cell(total[id]) + ' points): ' + cell(names[id]), '', ...head(cols));
        for (const idf of identifiers) lines.push('| ' + cell(idf) + ' | ' + cols.map(l => { const v = earned(by(idf, l), id); return v == null ? '' : v; }).join(' | ') + ' |');
      }
    }
    if (same.length) {
      lines.push('', '### Checks with the same points everywhere' + of, '',
        same.map(id => { const any = mine.find(r => r.ok); return cell(id) + ' ' + earned(any, id) + '/' + total[id]; }).join(' · '));
    }
  }

  // Between metric sets, on one target: the checks where a record's points, or the points on offer, are not the same.
  // Checks are paired by the identifier the server reports. A check that one set does not hold at all is listed once.
  if (metricSets.length > 1) {
    lines.push('', '### Between metric sets', '',
      'Points earned of points on offer, per target. Only checks that read differently between the sets on at least one identifier. A blank cell is an assessment that failed.');
    for (const t of targets) {
      const cols = columns.filter(c => c.target === t);
      const held = cols.map(col => { const ids = new Set(); for (const r of results) if (r.ok && r.column === col.label) for (const c of r.checks) ids.add(c[0]); return ids; });
      const back = cols.filter((col, i) => held[i].size > 0);
      if (back.length < 2) {
        lines.push('', '**' + cell(t.label) + '**: not compared. ' + (back.length ? 'Only v' + cell(back[0].set) + ' came back with checks.' : 'No metric set came back with checks.'));
        continue;
      }
      const all = []; for (const ids of held) for (const id of ids) if (!all.includes(id)) all.push(id);
      const read = (idf, col, id) => { const r = by(idf, col.label); if (!r || !r.ok) return null; const c = r.checks.find(x => x[0] === id); return c ? c[1] + '/' + c[2] : 'none'; };
      let shown = 0;
      for (const id of all) {
        const holders = cols.filter((col, i) => held[i].has(id));
        if (holders.length < 2) continue;                      // nothing to pair it with: listed below
        const rows = identifiers.map(idf => holders.map(col => read(idf, col, id)));
        if (!rows.some(row => new Set(row.filter(v => v != null)).size > 1)) continue;
        shown++;
        lines.push('', '**' + cell(id) + '** on ' + cell(t.label), '', ...head(holders.map(c => 'v' + c.set)));
        identifiers.forEach((idf, i) => lines.push('| ' + cell(idf) + ' | ' + rows[i].map(v => v == null ? '' : cell(v)).join(' | ') + ' |'));
      }
      if (!shown) lines.push('', '**' + cell(t.label) + '**: no check that two sets share read differently between them.');
      const only = cols.map((col, i) => ({ set: col.set, ids: [...held[i]].filter(id => cols.filter((c2, j) => held[j].has(id)).length < 2) })).filter(x => x.ids.length);
      if (only.length) lines.push('', 'On ' + cell(t.label) + ', held by one set only: ' + only.map(x => 'v' + cell(x.set) + ': ' + x.ids.map(cell).join(', ')).join('; ') + '.');
    }
  }
  return lines.join('\n') + '\n';
}

async function run() {
  if (!identifiers.length) fail('PROBE_IDENTIFIERS is empty. Give DOIs or URLs separated by spaces.');
  if (identifiers.length > MAX_IDENTIFIERS) fail('PROBE_IDENTIFIERS holds ' + identifiers.length + ' entries; the probe takes at most ' + MAX_IDENTIFIERS + '. For more, use a series.');
  if (!targets.length || targets.some(t => !t || !/^https?:\/\//.test(t.url))) fail('PROBE_TARGETS must be label=http(s)://host:port pairs separated by spaces.');
  if (new Set(targets.map(t => t.label)).size !== targets.length) fail('PROBE_TARGETS labels must be different from one another.');
  for (const id of identifiers) if (!/^10\.\d{4,9}\/\S+$/.test(id) && !/^https?:\/\/\S+$/.test(id)) fail('"' + id + '" is neither a DOI nor an http(s) URL.');
  if (metricSets.length > MAX_METRIC_SETS) fail('PROBE_METRIC_SETS holds ' + metricSets.length + ' sets; the probe takes at most ' + MAX_METRIC_SETS + '.');
  for (const set of metricSets) if (!/^[0-9]+\.[0-9]+[a-z0-9_]*$/.test(set)) fail('"' + set + '" is not a metric set name. Give names such as 0.8, 0.5 or 0.5env.');

  // Every server must answer before the first assessment: a probe with one side missing compares nothing.
  for (const url of [...new Set(targets.map(t => t.url))]) {
    try { const res = await fetch(url + '/fuji/api/v1/ui/', { headers: { Authorization: AUTH } }); if (!res.ok) throw new Error('HTTP ' + res.status); }
    catch (err) { fail('no F-UJI server answered at ' + url + ' (' + err.message + ').'); }
  }

  console.log('F-UJI probe: ' + identifiers.length + ' identifier(s) x ' + targets.length + ' target(s) x ' + metricSets.length + ' metric set(s): ' + metricSets.join(', ') + '\n');
  const results = [];
  const write = complete => fs.writeFileSync(OUT, JSON.stringify({
    generated: new Date().toISOString(),
    complete: complete,
    metric_version: metricSets[0],
    metric_sets: metricSets,
    detail: DETAIL,
    targets: targets.map(t => ({ label: t.label, headless: t.headless })),
    identifiers: identifiers,
    results: results,
  }, null, DETAIL ? 0 : 2));
  for (const id of identifiers) {
    for (const col of columns) {
      const r = await evaluate(col.target, id, col.set);
      results.push(Object.assign({ identifier: id, target: col.target.label, metric_set: col.set, column: col.label, headless: col.target.headless }, r));
      console.log('[' + col.label + '] ' + id + ' — ' + (r.ok ? r.score + '% in ' + r.seconds + 's' : 'FAILED (' + r.error + ')'));
      if (PAUSE_MS > 0) await sleep(PAUSE_MS);
    }
    write(false);   // a run that is cut off keeps the identifiers it finished
  }
  // A set whose file the server does not hold comes back as a pass with no checks in it: say so, loudly.
  for (const set of metricSets) {
    const ok = results.filter(r => r.ok && r.metric_set === set);
    if (ok.length && ok.every(r => !r.checks.length)) console.error('Warning: metric set v' + set + ' came back with no checks. The server may not hold metrics_v' + set + '.yaml.');
  }
  write(true);
  const md = summary(results);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log('\n' + md);
  console.log('Wrote ' + OUT + ' (' + results.filter(r => r.ok).length + ' of ' + results.length + ' assessments succeeded).');
  if (!results.some(r => r.ok)) process.exit(1);
}

if (require.main === module) {
  run().catch(err => { console.error('Fatal: ' + err.message); process.exit(1); });
}
