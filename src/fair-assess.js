#!/usr/bin/env node
/**
 * AuScope DOI Tracker — F-UJI FAIR assessment
 *
 * Assesses dataset DOIs against a locally running F-UJI server
 * (https://github.com/pangaea-data-publisher/fuji) and stores the scores.
 *
 * Two series can run side by side, each from its own F-UJI release and each
 * with its own files, so one never overwrites the other:
 *
 *   published series (FUJI_SERIES unset)
 *     data/fair-scores.json     canonical store, keyed by normalised DOI
 *     data/fair-history.jsonl   one line per run, per-DOI detail
 *     docs/fair-scores.json     slim feed for the platform pages
 *     docs/fair-history.json    per-run aggregates for fair-trends.html
 *
 *   trial series (FUJI_SERIES=v4)
 *     data/fair-scores-v4.json
 *     data/fair-history-v4.jsonl
 *     (no public score feed: the platform pages stay on the published series)
 *
 * A trial run also rewrites docs/fair-compare.json, the feed behind
 * docs/fair-compare.html: the same records under the two series. The
 * published series never writes it.
 *
 * Roster: data/datasets.json records with a DOI, excluding PhysicalObject
 * (sample records — F-UJI's metrics target data resources).
 *
 * Degrades to a no-op when the server is unreachable, so the step chain
 * never breaks (same philosophy as stats.js).
 *
 * Server: FUJI_SERVER env (default http://localhost:1071), HTTP Basic auth
 * FUJI_USER/FUJI_PASS (defaults are F-UJI's own documented dev credentials).
 *
 * FUJI_VERSION is required and has no default: it is the release of the
 * server this run talks to, e.g. FUJI_VERSION='3.5.0 (docker)'. The server's
 * own software_version is recorded beside it and the run stops if the two
 * disagree (a pip install from a git tag reports 0.0.0, which is ignored;
 * FUJI_VERSION_MISMATCH=warn downgrades the stop to a warning).
 *
 * Usage: FUJI_VERSION='3.5.0 (docker)' node src/fair-assess.js
 *        FUJI_SERIES=v4 FUJI_VERSION='4.0.1 (docker)' node src/fair-assess.js
 *        node src/fair-assess.js --compare     (rebuild docs/fair-compare.json only)
 */

const fs = require('fs');
const path = require('path');
const { normaliseDoi, sleep } = require('./utils');

// FAIR_ROOT points the script at another copy of data/ and docs/ (tests).
const ROOT = process.env.FAIR_ROOT ? path.resolve(process.env.FAIR_ROOT) : path.join(__dirname, '..');
const SERIES = (process.env.FUJI_SERIES || '').trim();
const PUBLISHED = !SERIES;
const TRIAL_SERIES = 'v4';   // the trial series docs/fair-compare.json is drawn from
const storeFile = series => path.join(ROOT, 'data', 'fair-scores' + (series ? '-' + series : '') + '.json');

const DS_FILE = path.join(ROOT, 'data', 'datasets.json');
const STORE_FILE = storeFile(SERIES);
const HISTORY_FILE = path.join(ROOT, 'data', 'fair-history' + (SERIES ? '-' + SERIES : '') + '.jsonl');
const FEED_FILE = path.join(ROOT, 'docs', 'fair-scores.json');       // published series only
const HISTORY_FEED = path.join(ROOT, 'docs', 'fair-history.json');   // published series only
const COMPARE_FEED = path.join(ROOT, 'docs', 'fair-compare.json');

const SERVER = process.env.FUJI_SERVER || 'http://localhost:1071';
const AUTH = 'Basic ' + Buffer.from(
  (process.env.FUJI_USER || 'marvel') + ':' + (process.env.FUJI_PASS || 'wonderwoman')
).toString('base64');
const FUJI_VERSION = (process.env.FUJI_VERSION || '').trim();
const HEADLESS = process.env.FUJI_HEADLESS === '1';   // F-UJI 4 only: render pages in its headless browser
const METRIC_VERSION = 'metrics_v0.8';
const SKIP_TYPES = ['PhysicalObject'];
const TIMEOUT_MS = process.env.FUJI_TIMEOUT_MS != null ? Number(process.env.FUJI_TIMEOUT_MS) : 300000;
const PAUSE_MS = process.env.FUJI_PAUSE_MS != null ? Number(process.env.FUJI_PAUSE_MS) : 1000;
const MAX_ATTEMPTS = 3;
const GIVE_UP_AFTER = 10;   // this many failures before one success: the server is the problem

// F-UJI versions score the same record differently, with no change to its
// metadata: 3.5.1 and 3.5.0 differ by a point on 78 of our records. A score
// is kept and compared only within one exact version ("3.5.0 (docker)" and
// "3.5.0" are the same; "3.5.1" and "4.0.1 (docker)" are others) and one
// headless setting. One store holds one of each.
function release(version) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version || ''));
  return m ? m[1] + '.' + m[2] + (m[3] != null ? '.' + m[3] : '') : 'unknown';
}
const sameRun = (version, headless) => release(version) === release(FUJI_VERSION) && !!headless === HEADLESS;
const thisRelease = e => !!e && sameRun(e.fuji_version, e.headless);
const describe = (version, headless) => 'F-UJI ' + version + (headless ? ', headless browser on' : '');

async function evaluate(doi) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const request = {
      object_identifier: 'https://doi.org/' + doi,
      test_debug: false,
      use_datacite: true,
      metric_version: METRIC_VERSION,
    };
    if (HEADLESS) request.use_headless = true;
    const res = await fetch(SERVER + '/fuji/api/v1/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: AUTH },
      body: JSON.stringify(request),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function extract(doi, platform, body) {
  const s = body.summary || {};
  const pct = s.score_percent || {};
  const round1 = v => (typeof v === 'number' ? Math.round(v * 10) / 10 : null);
  return {
    doi,
    platform,
    assessed: new Date().toISOString().slice(0, 10),
    score: round1(pct.FAIR),
    f: round1(pct.F), a: round1(pct.A), i: round1(pct.I), r: round1(pct.R),
    maturity: (s.maturity || {}).FAIR != null ? s.maturity.FAIR : null,
    passed: (s.status_passed || {}).FAIR != null ? s.status_passed.FAIR : null,
    total: (s.status_total || {}).FAIR != null ? s.status_total.FAIR : null,
    fuji_version: FUJI_VERSION,
    headless: HEADLESS,
    metric_version: String(body.metric_version || ''),
    // [metric id, earned, total, status, maturity] per metric
    checks: (body.results || []).map(r => [
      r.metric_identifier,
      (r.score || {}).earned != null ? r.score.earned : null,
      (r.score || {}).total != null ? r.score.total : null,
      r.test_status || null,
      r.maturity != null ? r.maturity : null,
    ]),
    attempts: 1,
    last_error: null,
  };
}

function metricNames(body) {
  const names = {};
  for (const r of body.results || []) names[r.metric_identifier] = r.metric_name || '';
  return names;
}

// Stop before anything is written: nothing is published, no history line is
// added and no retries are used up.
function stop(why) {
  console.error('\nStopped: ' + why + '\nNothing was written.');
  process.exit(1);
}

async function run() {
  console.log('AuScope FAIR Assessment (F-UJI)' + (SERIES ? ' — trial series ' + SERIES : ''));
  console.log('===============================\n');

  if (SERIES && !/^[a-z0-9]+$/.test(SERIES)) {
    stop('FUJI_SERIES must be lower-case letters and digits (for example v4), got "' + SERIES + '".');
  }
  if (!FUJI_VERSION || release(FUJI_VERSION) === 'unknown') {
    stop('set FUJI_VERSION to the release of the F-UJI server this run uses, '
      + "for example FUJI_VERSION='3.5.0 (docker)'. It has no default: a score stored "
      + 'under the wrong release cannot be told apart afterwards.');
  }

  if (!Number.isFinite(TIMEOUT_MS) || TIMEOUT_MS <= 0) stop('FUJI_TIMEOUT_MS must be a number of milliseconds above 0, got "' + process.env.FUJI_TIMEOUT_MS + '".');
  if (!Number.isFinite(PAUSE_MS) || PAUSE_MS < 0) stop('FUJI_PAUSE_MS must be a number of milliseconds, 0 or more, got "' + process.env.FUJI_PAUSE_MS + '".');

  // Health check — absent server degrades to a no-op.
  try {
    const res = await fetch(SERVER + '/fuji/api/v1/ui/', { headers: { Authorization: AUTH } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  } catch (err) {
    console.warn('F-UJI server unreachable at ' + SERVER + ' (' + err.message + ') — skipping FAIR assessment.');
    process.exit(0);
  }

  const dsData = JSON.parse(fs.readFileSync(DS_FILE, 'utf8'));
  // One assessment per DOI: the same DOI listed twice (or in another letter
  // case) would be scored and counted twice.
  const seen = new Set();
  const roster = (dsData.records || []).filter(r => {
    if (!r.doi || SKIP_TYPES.includes(r.type)) return false;
    const k = normaliseDoi(r.doi);
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
  console.log('Roster: ' + roster.length + ' DOIs (of ' + (dsData.records || []).length + ' records)');
  console.log('Series: ' + (SERIES || 'published') + ' · F-UJI ' + FUJI_VERSION
    + (HEADLESS ? ' · headless browser on' : '') + ' -> ' + path.basename(STORE_FILE) + '\n');

  let store = { metadata: {}, scores: {} };
  if (fs.existsSync(STORE_FILE)) {
    // An unreadable store is not an empty one: starting fresh here would
    // overwrite every score it holds.
    try { store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); }
    catch (e) { stop(path.basename(STORE_FILE) + ' exists but cannot be read as JSON (' + e.message + ').'); }
  }
  store.scores = store.scores || {};
  store.metadata = store.metadata || {};

  // One store holds one F-UJI version and one headless setting. Anything
  // else goes to its own series (FUJI_SERIES), unless the switch is
  // deliberate. Read from the entries as well as the metadata: a store
  // without metadata still says what made its scores.
  const held = new Map();   // identity -> how to describe it
  const note = (version, headless) => { if (version) held.set(release(version) + (headless ? '+h' : ''), describe(version, headless)); };
  note(store.metadata.fuji_version, store.metadata.headless);
  for (const e of Object.values(store.scores)) if (e && e.score != null) note(e.fuji_version, e.headless);
  const mine = release(FUJI_VERSION) + (HEADLESS ? '+h' : '');
  const others = [...held.keys()].filter(k => k !== mine).map(k => held.get(k));
  const switching = others.length > 0;
  const before = others.join(' and ');
  if (switching && process.env.FUJI_ALLOW_RELEASE_CHANGE !== '1') {
    stop(path.basename(STORE_FILE) + ' holds scores from ' + before + ' and this run is ' + describe(FUJI_VERSION, HEADLESS) + '.\n'
      + 'Scores from two versions or two headless settings are never mixed in one store. To trial another beside this one, '
      + 'set FUJI_SERIES (for example FUJI_SERIES=v4). To switch this series on purpose, '
      + 'set FUJI_ALLOW_RELEASE_CHANGE=1: no score from ' + before + ' is then carried over.');
  }
  let names = store.metadata.metric_names || {};
  if (switching) {
    console.log('Switching this store from ' + before + ' to ' + describe(FUJI_VERSION, HEADLESS)
      + '. This run starts a new series in it; no earlier score is carried over.\n');
    names = {};   // the new version may word its metric names differently
  }

  let ok = 0, failed = 0, reported = null;
  const assessedNow = [];          // DOIs scored by THIS run, whatever the clock says
  const runDate = new Date().toISOString().slice(0, 10);

  for (let idx = 0; idx < roster.length; idx++) {
    const rec = roster[idx];
    const key = normaliseDoi(rec.doi);
    const prev = store.scores[key];
    const tag = '[' + (idx + 1) + '/' + roster.length + '] ' + key;
    // Retries are counted per release: a DOI that kept failing on another
    // release gets a fresh start.
    if (thisRelease(prev) && prev.last_error && (prev.attempts || 0) >= MAX_ATTEMPTS) {
      console.log(tag + ' — skipped (failed ' + prev.attempts + 'x)');
      continue;
    }
    try {
      const t0 = Date.now();
      const body = await evaluate(key);
      const entry = extract(key, rec.platform, body);
      if (entry.score == null) throw new Error('no score in response');
      if (!entry.checks.length) throw new Error('no checks in response');
      // The label is ours; the server also says what it is. If it names a
      // different version, every score in this run would be filed wrongly.
      if (body.software_version) {
        const said = String(body.software_version);
        if (reported != null && said !== reported) {
          stop('the server reported F-UJI ' + reported + ' and then F-UJI ' + said + ' within one run.');
        }
        if (reported == null) {
          reported = said;
          const rel = release(said);
          if (rel !== 'unknown' && !/^0\.0(\.0)?$/.test(rel) && rel !== release(FUJI_VERSION)) {
            const why = 'the server reports F-UJI ' + said + ' but this run is labelled F-UJI ' + FUJI_VERSION + '.';
            // FUJI_VERSION_MISMATCH=warn records the disagreement and carries on
            // (for an image whose self-reported version is known to be off).
            if (process.env.FUJI_VERSION_MISMATCH === 'warn') console.warn('WARNING: ' + why + ' Continuing under the label.');
            else stop(why + ' Set FUJI_VERSION to the version that is actually running.');
          }
        }
      }
      store.scores[key] = entry;   // a fresh success also resets the retry counter
      assessedNow.push(key);
      if (!Object.keys(names).length) names = metricNames(body);
      ok++;
      console.log(tag + ' — ' + entry.score + '% (F ' + entry.f + ' / A ' + entry.a + ' / I ' + entry.i + ' / R ' + entry.r + ') in ' + Math.round((Date.now() - t0) / 1000) + 's');
    } catch (err) {
      failed++;
      if (thisRelease(prev) && prev.score != null) {
        prev.last_error = err.message;
        prev.attempts = (prev.attempts || 1) + 1;
        console.warn(tag + ' — FAILED (' + err.message + '), kept previous score ' + prev.score + '%');
      } else {
        // No score from this release to fall back on. A score from another
        // release is not kept: it would be published as if this one made it.
        store.scores[key] = {
          doi: key, platform: rec.platform, score: null, fuji_version: FUJI_VERSION, headless: HEADLESS,
          attempts: (thisRelease(prev) ? (prev.attempts || 0) : 0) + 1, last_error: err.message,
        };
        console.warn(tag + ' — FAILED (' + err.message + ')');
      }
      // A run that fails from the start says the server is wrong, not the records.
      if (ok === 0 && failed >= GIVE_UP_AFTER) {
        stop('the first ' + failed + ' assessments all failed. Check the F-UJI server (its release, its log, its network) and run again.');
      }
    }
    if (PAUSE_MS > 0) await sleep(PAUSE_MS); // politeness toward the hosts F-UJI crawls on our behalf
  }

  if (failed > ok) {
    stop(failed + ' of ' + (ok + failed) + ' assessments failed. Check the F-UJI server (its release, its log, its network) and run again.');
  }
  // Nothing scored (every DOI skipped after repeated failures, or an empty
  // roster): the store is left exactly as it was, date stamp included.
  if (ok === 0) {
    console.log('\nNothing was assessed this run; no file was written.');
    return;
  }

  // Only on a deliberate switch: whatever is left from the old version (a
  // DOI no longer on the roster) goes too, so the store holds one version. The old scores stay in the history file. A trial series never
  // reaches this: it has its own store.
  if (switching) {
    for (const key of Object.keys(store.scores)) {
      if (!thisRelease(store.scores[key])) delete store.scores[key];
    }
  }

  const now = new Date().toISOString();
  store.metadata = {
    type: 'fair-scores',
    series: SERIES || 'published',
    last_updated: now,
    fuji_version: FUJI_VERSION,
    // What the server said it was; kept from the last run that heard it.
    reported_version: reported != null ? reported : (switching ? null : (store.metadata.reported_version || null)),
    headless: HEADLESS,
    metric_version: METRIC_VERSION.replace('metrics_v', ''),
    metric_names: names,
    assessed: Object.values(store.scores).filter(e => e.score != null).length,
    errors: Object.values(store.scores).filter(e => e.score == null).length,
  };
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));

  if (PUBLISHED) {
    // Slim page feed: drop bookkeeping fields, keep the breakdown.
    const feedScores = {};
    for (const [key, e] of Object.entries(store.scores)) {
      if (e.score == null) continue;
      feedScores[key] = {
        s: e.score, f: e.f, a: e.a, i: e.i, r: e.r,
        m: e.maturity, p: e.passed, t: e.total, d: e.assessed,
        checks: e.checks,
      };
    }
    fs.writeFileSync(FEED_FILE, JSON.stringify({
      generated: now,
      fuji_version: FUJI_VERSION,
      metric_version: store.metadata.metric_version,
      metric_names: names,
      scores: feedScores,
    }));
  }

  // ── History: one line per run, full granularity ──
  // The score store is a REPLACE store: each run overwrites last month's
  // per-metric detail, so score trajectories would be unrecoverable. Every
  // run appends a dated measurement record carrying, per DOI assessed THIS
  // run, the total, the F/A/I/R split, maturity and the per-metric earned
  // score AND verdict. Verdicts are stored separately from scores because
  // F-UJI awards partial credit on failed metrics (earned 0.5, status fail)
  // — one is not derivable from the other.
  // The line is dated by when the run started and lists exactly the DOIs
  // this run scored: a run that crosses midnight UTC is still one line.
  appendHistory(store, runDate, ok, null, assessedNow);
  if (PUBLISHED) writeHistoryFeed();

  // The comparison belongs to the trial: it pairs this trial run with the
  // published scores as they stand. A published run leaves it alone.
  if (SERIES === TRIAL_SERIES) writeCompareFeed();

  console.log('\nDone: ' + ok + ' assessed, ' + failed + ' failed this run; ' + store.metadata.assessed + ' scores in ' + path.basename(STORE_FILE) + '.');

  const byPlatform = {};
  for (const e of Object.values(store.scores)) {
    if (e.score == null) continue;
    const p = e.platform || '?';
    byPlatform[p] = byPlatform[p] || { n: 0, sum: 0 };
    byPlatform[p].n++; byPlatform[p].sum += e.score;
  }
  for (const [p, v] of Object.entries(byPlatform)) {
    console.log('  ' + p + ': avg ' + Math.round(v.sum / v.n) + '% over ' + v.n);
  }
}

// Append one measurement line dated `date`. With `keys` (the DOIs a run
// scored) the line holds exactly those; without, the entries whose own
// `assessed` date equals `date` (the backfill path). `note` marks
// non-routine lines (the backfilled baseline).
function appendHistory(store, date, expected, note, keys) {
  const entries = keys
    ? keys.map(k => store.scores[k]).filter(e => e && e.score != null)
    : Object.values(store.scores).filter(e => e.score != null && e.assessed === date);
  if (!entries.length) { console.log('History: no entries for ' + date); return; }

  // One shared metric-id order per line keeps the per-DOI rows to two
  // parallel arrays instead of 17 repeated identifiers each.
  const withChecks = entries.find(e => (e.checks || []).length);
  const metricIds = withChecks ? withChecks.checks.map(c => c[0]) : [];

  const records = {};
  for (const e of entries) {
    const byId = {};
    for (const c of (e.checks || [])) byId[c[0]] = c;
    records[e.doi] = {
      p: e.platform || '',
      s: e.score, f: e.f, a: e.a, i: e.i, r: e.r,
      m: e.maturity, pd: e.passed,
      e: metricIds.map(id => (byId[id] ? byId[id][1] : null)),
      v: metricIds.map(id => (byId[id] ? (byId[id][3] === 'pass' ? 'p' : 'f') : 'x')).join(''),
    };
  }
  const line = {
    date: date,
    fuji_version: FUJI_VERSION || (store.metadata || {}).fuji_version || '',
    metric_version: METRIC_VERSION.replace('metrics_v', ''),
    assessed: entries.length,
    metrics: metricIds,
  };
  if (note) line.note = note;
  line.records = records;
  fs.appendFileSync(HISTORY_FILE, JSON.stringify(line) + '\n');
  console.log('History: appended ' + entries.length + ' scores for ' + date
    + ' -> ' + path.basename(HISTORY_FILE));
}

// Slim same-origin aggregate feed for the FAIR-trends page: per run, the
// overall and per-platform averages plus each metric's pass rate. The
// per-DOI detail stays in the jsonl; a page charting trends never needs to
// download it. Published series only.
function writeHistoryFeed() {
  if (!fs.existsSync(HISTORY_FILE)) return;
  const runs = [];
  for (const raw of fs.readFileSync(HISTORY_FILE, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let l; try { l = JSON.parse(raw); } catch (e) { continue; }
    const recs = Object.values(l.records || {});
    if (!recs.length) continue;
    const platforms = {};
    let sum = 0;
    const passCounts = l.metrics.map(() => 0);
    const rateable = l.metrics.map(() => 0);
    for (const r of recs) {
      sum += r.s;
      const p = r.p || '?';
      platforms[p] = platforms[p] || { n: 0, sum: 0 };
      platforms[p].n++; platforms[p].sum += r.s;
      (r.v || '').split('').forEach((ch, i) => {
        if (ch === 'x') return;
        rateable[i]++;
        if (ch === 'p') passCounts[i]++;
      });
    }
    const metricPass = {};
    l.metrics.forEach((id, i) => {
      if (rateable[i]) metricPass[id] = Math.round(passCounts[i] / rateable[i] * 1000) / 10;
    });
    for (const p of Object.keys(platforms)) {
      platforms[p] = { n: platforms[p].n, avg: Math.round(platforms[p].sum / platforms[p].n * 10) / 10 };
    }
    runs.push({
      date: l.date, assessed: recs.length,
      fuji_version: l.fuji_version, metric_version: l.metric_version,
      avg: Math.round(sum / recs.length * 10) / 10,
      platforms: platforms,
      metric_pass_pct: metricPass,
    });
  }
  fs.writeFileSync(HISTORY_FEED, JSON.stringify({
    generated: new Date().toISOString(),
    note: 'Per-run aggregates derived from data/fair-history.jsonl. Scores are '
      + 'comparable only within one metric_version and one F-UJI release '
      + '(major.minor of fuji_version).',
    runs: runs,
  }));
  console.log('History feed: ' + runs.length + ' run(s) -> ' + path.basename(HISTORY_FEED));
}

// docs/fair-compare.json: the same records under the two series, check by
// check. Like for like only: a record is listed when each series holds a
// score from its LATEST assessment of it. A score kept from an earlier run
// because the latest assessment failed is left out and counted (stale_a,
// stale_b), not compared.
//   a = published series, b = trial series
//   records[doi] = { p: platform, a: { s, d, e }, b: { s, d, e } }
//   e = points earned per check, in the order of `metrics`
//   points = points available per check in a; points_b the same in b;
//   mismatch = checks whose points differ between the two or that only one has
// Returns 'written', 'removed' (a store is gone, so the old feed went too),
// 'absent' (nothing to do) or 'unreadable'.
function writeCompareFeed() {
  const aFile = storeFile(''), bFile = storeFile(TRIAL_SERIES);
  if (!fs.existsSync(aFile) || !fs.existsSync(bFile)) {
    if (fs.existsSync(COMPARE_FEED)) {
      fs.unlinkSync(COMPARE_FEED);
      console.log('Compare feed: one of the two stores is gone, so ' + path.basename(COMPARE_FEED) + ' was removed.');
      return 'removed';
    }
    return 'absent';
  }
  let A, B;
  try { A = JSON.parse(fs.readFileSync(aFile, 'utf8')); B = JSON.parse(fs.readFileSync(bFile, 'utf8')); }
  catch (e) { console.warn('Compare feed: a store could not be read (' + e.message + '), feed left as it was.'); return 'unreadable'; }
  const all = st => Object.values((st && st.scores) || {}).filter(e => e && e.score != null);
  const fresh = list => list.filter(e => !e.last_error);
  const as = fresh(all(A)), bs = fresh(all(B));
  const bByDoi = {}; for (const e of bs) bByDoi[e.doi] = e;

  // Check order: the published series' own order, then anything only the trial has.
  const metrics = [], pa = {}, pb = {};
  for (const e of as) for (const c of (e.checks || [])) { if (!(c[0] in pa)) { if (!metrics.includes(c[0])) metrics.push(c[0]); pa[c[0]] = c[2]; } }
  for (const e of bs) for (const c of (e.checks || [])) { if (!(c[0] in pb)) { if (!metrics.includes(c[0])) metrics.push(c[0]); pb[c[0]] = c[2]; } }
  const mismatch = metrics.filter(id => !(id in pa) || !(id in pb) || pa[id] !== pb[id]);
  const earned = e => { const byId = {}; for (const c of (e.checks || [])) byId[c[0]] = c[1]; return metrics.map(id => (id in byId ? byId[id] : null)); };

  const records = {};
  for (const a of as) {
    const b = bByDoi[a.doi];
    if (!b) continue;
    records[a.doi] = {
      p: a.platform || b.platform || '',
      a: { s: a.score, d: a.assessed || null, e: earned(a) },
      b: { s: b.score, d: b.assessed || null, e: earned(b) },
    };
  }
  const both = Object.keys(records).length;
  const side = (st, list) => ({
    scored: list.length,
    fuji_version: (st.metadata || {}).fuji_version || null,
    reported_version: (st.metadata || {}).reported_version || null,
    headless: !!(st.metadata || {}).headless,
    metric_version: (st.metadata || {}).metric_version || null,
    last_updated: (st.metadata || {}).last_updated || null,
  });
  fs.writeFileSync(COMPARE_FEED, JSON.stringify({
    generated: new Date().toISOString(),
    note: 'The same records scored by two F-UJI versions. Only records whose latest assessment succeeded in both are listed.',
    a: Object.assign({ series: 'published' }, side(A, as)),
    b: Object.assign({ series: TRIAL_SERIES }, side(B, bs)),
    compared: both,
    only_a: as.length - both,
    only_b: bs.length - both,
    stale_a: all(A).length - as.length,
    stale_b: all(B).length - bs.length,
    metrics: metrics,
    points: metrics.map(id => (id in pa ? pa[id] : null)),
    points_b: metrics.map(id => (id in pb ? pb[id] : null)),
    mismatch: mismatch,
    metric_names: Object.assign({}, (B.metadata || {}).metric_names || {}, (A.metadata || {}).metric_names || {}),
    records: records,
  }));
  console.log('Compare feed: ' + both + ' record(s) scored by both series -> ' + path.basename(COMPARE_FEED));
  return 'written';
}

module.exports = { appendHistory, writeHistoryFeed, writeCompareFeed, release };

if (require.main === module) {
  if (process.argv.includes('--compare')) {
    const did = writeCompareFeed();
    if (did === 'absent') console.log('Compare feed: needs both ' + path.basename(storeFile('')) + ' and ' + path.basename(storeFile(TRIAL_SERIES)) + '; nothing written.');
    if (did === 'unreadable') process.exit(1);
  } else {
    run().catch(err => { console.error('Fatal: ' + err.message); process.exit(1); });
  }
}
