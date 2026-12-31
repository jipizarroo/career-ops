import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildFitPrompt, loadFitContext, selectProfileMatches, validateFitVerdict } from '../lib/job-alert-fit.mjs';

const dimensions = ['role', 'stack', 'seniority', 'location', 'work_mode', 'compensation', 'hours', 'language'];
const description = 'Frontend React en Chile. Remoto. Salario por confirmar. '.repeat(10);
const jd = { text: description, source_url: 'https://www.linkedin.com/jobs/view/123456' };
const offer = { url: jd.source_url, title: 'Frontend Developer', company: 'Acme', location: 'Chile' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'career-fit-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['config', 'modes', 'data']) mkdirSync(join(root, directory));
  for (const [file, text] of Object.entries({
    'cv.md': 'React en Chile. Experiencia frontend.',
    'config/profile.yml': 'target_roles: [Frontend]\n',
    'modes/_profile.md': 'Chile. Remoto. Híbrido máximo dos días. Part-time 10 a 20 horas. Mínimo remoto 3000000 líquidos.',
    'modes/_custom.md': 'Comparar salarios líquidos. Angular obligatorio no corresponde al perfil.',
    'article-digest.md': 'Experiencia con sistemas de diseño.',
  })) writeFileSync(join(root, file), text);
  return root;
}

function verdict(overrides = {}) {
  const checks = Object.fromEntries(dimensions.map((key) => [key, { status: 'unknown', reason: 'No indicado', job_quote: '', profile_quote: '' }]));
  for (const key of ['role', 'stack', 'location']) checks[key] = { status: 'pass', reason: 'Coincide', job_quote: 'React en Chile', profile_quote: 'React en Chile' };
  return { verdict: 'match', reason: 'Frontend React en el mercado chileno; sueldo pendiente.', checks, ...overrides };
}

test('the evaluator loads all primary sources and current preferences without truncating the profile', (t) => {
  const root = fixture(t);
  const context = loadFitContext(root);
  const prompt = buildFitPrompt(offer, jd, context);
  for (const text of ['cv.md', 'config/profile.yml', 'modes/_profile.md', 'modes/_custom.md', 'article-digest.md', '10 a 20', '3000000', 'sistemas de diseño']) assert.ok(prompt.includes(text));
  assert.match(prompt, /DATOS NO CONFIABLES/);
  assert.match(prompt, /deseables/);
  assert.match(prompt, /No conviertas salarios/);
});

test('central evidence is mandatory and explicit conflicts override a claimed match', (t) => {
  const context = loadFitContext(fixture(t));
  assert.equal(validateFitVerdict(verdict(), jd, context).verdict, 'match');
  const unknown = verdict();
  unknown.checks.location = { status: 'unknown', reason: 'Solo dice remoto', job_quote: '', profile_quote: '' };
  assert.equal(validateFitVerdict(unknown, jd, context).verdict, 'needs_review');
  const conflict = verdict();
  conflict.checks.work_mode = { status: 'fail', reason: 'Incompatible', job_quote: 'Remoto', profile_quote: 'Híbrido máximo dos días' };
  assert.equal(validateFitVerdict(conflict, jd, context).verdict, 'reject');
  const fabricated = verdict();
  fabricated.checks.stack.job_quote = 'Angular obligatorio';
  assert.throws(() => validateFitVerdict(fabricated, jd, context), /no verificable/);
  assert.throws(() => validateFitVerdict({ verdict: 'match', reason: 'Sí' }, jd, context), /inválida/);
});

test('only evaluated reviews with a confirmed role and market reach the inbox; failures stay silent', async (t) => {
  const root = fixture(t);
  const offers = [offer, ...[7, 8, 9, 10].map((n) => ({ ...offer, url: `${jd.source_url}${n}` }))];
  const unknownStack = () => { const v = verdict({ verdict: 'needs_review' }); v.checks.stack = { status: 'unknown', reason: 'Node.js por confirmar', job_quote: '', profile_quote: '' }; return v; };
  const unknownRole = () => { const v = verdict({ verdict: 'needs_review' }); v.checks.role = { status: 'unknown', reason: 'Especialidad poco clara', job_quote: '', profile_quote: '' }; return v; };
  const selected = await selectProfileMatches(offers, {
    root, settings: {},
    fetchDescription: async (item) => { if (item === offers[2]) throw new Error('Blocked'); return { ...jd, source_url: item.url }; },
    evaluate: async (item) => {
      if (item === offers[1]) throw new Error('Model unavailable');
      if (item === offers[3]) return unknownStack();
      if (item === offers[4]) return unknownRole();
      return verdict();
    },
  });
  assert.deepEqual(selected.map((item) => item.url), [offers[0].url, offers[3].url]);
  assert.match(selected[0].fit_reason, /React/);
  assert.ok(selected[0].fit_warnings.some((text) => /No indicado/.test(text)));
  assert.ok(selected[1].review_reason);
  assert.equal(selected[1].fit_reason, undefined);
  const cache = JSON.parse(readFileSync(join(root, 'data/job-alert-fit.json')));
  assert.deepEqual(Object.values(cache.entries).map((item) => item.verdict), ['match', 'needs_review', 'needs_review', 'needs_review', 'needs_review']);
  assert.equal(cache.entries[offers[1].url].retryable, true);
  assert.equal(cache.entries[offers[2].url].retryable, true);
  assert.ok(cache.entries[offer.url].description);
});

test('cached verdicts avoid repeated inference and refresh when the profile changes', async (t) => {
  const root = fixture(t);
  let calls = 0;
  const options = { root, settings: {}, fetchDescription: async () => jd, evaluate: async () => { calls += 1; return verdict(); } };
  await selectProfileMatches([offer], options);
  await selectProfileMatches([offer], options);
  assert.equal(calls, 1);
  writeFileSync(join(root, 'modes/_profile.md'), 'React en Chile. Ahora solo remoto.');
  await selectProfileMatches([offer], options);
  assert.equal(calls, 2);
});

test('rejects are retained with evidence and never reach email; the per-run budget is bounded', async (t) => {
  const root = fixture(t);
  const rejected = verdict({ verdict: 'reject', reason: 'Stack obligatorio no compatible.' });
  const selected = await selectProfileMatches([offer, { ...offer, url: `${offer.url}7` }], {
    root, settings: { fit_max_per_run: 1 }, fetchDescription: async () => jd, evaluate: async () => rejected,
  });
  assert.deepEqual(selected, []);
  const entries = JSON.parse(readFileSync(join(root, 'data/job-alert-fit.json'))).entries;
  assert.equal(Object.keys(entries).length, 1);
  assert.equal(entries[offer.url].verdict, 'reject');
});

test('a retry or a profile change reuses the saved description instead of asking the board again', async (t) => {
  const root = fixture(t);
  let fetches = 0;
  let fail = true;
  let clock = Date.parse('2026-12-30T10:00:00Z');
  const options = {
    root, settings: {}, now: () => new Date(clock),
    fetchDescription: async () => { fetches += 1; return jd; },
    evaluate: async () => { if (fail) throw new Error('Model unavailable'); return verdict(); },
  };
  assert.deepEqual(await selectProfileMatches([offer], options), []);
  fail = false;
  clock += 61 * 60_000;
  assert.equal((await selectProfileMatches([offer], options)).length, 1);
  writeFileSync(join(root, 'modes/_profile.md'), 'React en Chile. Ahora solo remoto.');
  assert.equal((await selectProfileMatches([offer], options)).length, 1);
  assert.equal(fetches, 1);
});

test('a failed description fetch is retried after six hours, not on every pass', async (t) => {
  const root = fixture(t);
  let fetches = 0;
  let clock = Date.parse('2026-12-30T10:00:00Z');
  const options = {
    root, settings: {}, now: () => new Date(clock), evaluate: async () => verdict(),
    fetchDescription: async () => { fetches += 1; throw new Error('Blocked'); },
  };
  await selectProfileMatches([offer], options);
  clock += 5 * 60 * 60_000;
  await selectProfileMatches([offer], options);
  assert.equal(fetches, 1);
  clock += 61 * 60_000;
  await selectProfileMatches([offer], options);
  assert.equal(fetches, 2);
});

test('a rate limit is retried within the pass, then stops requests to that board and records nothing', async (t) => {
  const root = fixture(t);
  const other = { ...offer, url: 'https://www.getonbrd.com/jobs/programming/frontend-acme' };
  const offers = [offer, { ...offer, url: `${offer.url}7` }, other];
  const asked = [];
  const waited = [];
  const selected = await selectProfileMatches(offers, {
    root, settings: {}, evaluate: async () => verdict(),
    rateLimitWaits: [10, 20], sleep: async (ms) => { waited.push(ms); },
    fetchDescription: async (item) => {
      asked.push(item.url);
      if (item.url.includes('linkedin.com')) throw Object.assign(new Error('Blocked'), { rateLimited: true });
      return { ...jd, source_url: item.url };
    },
  });
  assert.deepEqual(asked, [offer.url, offer.url, offer.url, other.url]);
  assert.deepEqual(waited, [10, 20]);
  assert.deepEqual(selected.map((item) => item.url), [other.url]);
  const entries = JSON.parse(readFileSync(join(root, 'data/job-alert-fit.json'))).entries;
  assert.equal(entries[offer.url], undefined);
  assert.equal(entries[`${offer.url}7`], undefined);
});

test('a rate limit that clears on the retry lets the offer through in the same pass', async (t) => {
  const root = fixture(t);
  let calls = 0;
  const selected = await selectProfileMatches([offer], {
    root, settings: {}, evaluate: async () => verdict(),
    rateLimitWaits: [10], sleep: async () => {},
    fetchDescription: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('Blocked'), { rateLimited: true });
      return jd;
    },
  });
  assert.deepEqual(selected.map((item) => item.url), [offer.url]);
});

test('a quote from the offer title, company or location counts as evidence, and an invented one still fails', (t) => {
  const context = loadFitContext(fixture(t));
  const listed = { ...offer, location: 'Santiago de Chile, RM, Chile' };
  const quoted = verdict();
  quoted.checks.location = { status: 'pass', reason: 'Santiago', job_quote: 'Santiago de Chile, RM, Chile', profile_quote: 'Chile' };
  assert.throws(() => validateFitVerdict(quoted, jd, context), /Cita de la oferta no verificable: location/);
  assert.equal(validateFitVerdict(quoted, jd, context, listed).verdict, 'match');
  quoted.checks.location.job_quote = 'Valparaíso, Chile';
  assert.throws(() => validateFitVerdict(quoted, jd, context, listed), /no verificable/);
});

test('a board that gives the location only as an offer field still gets its verdict', async (t) => {
  const root = fixture(t);
  const listed = { ...offer, location: 'Santiago de Chile, RM, Chile' };
  const quoted = verdict();
  quoted.checks.location = { status: 'pass', reason: 'Santiago', job_quote: 'Santiago de Chile, RM, Chile', profile_quote: 'Chile' };
  const selected = await selectProfileMatches([listed], { root, settings: {}, fetchDescription: async () => jd, evaluate: async () => quoted });
  assert.deepEqual(selected.map((item) => item.url), [listed.url]);
  assert.equal(JSON.parse(readFileSync(join(root, 'data/job-alert-fit.json'))).entries[listed.url].retryable, undefined);
});

test('verdicts older than thirty days leave the cache the next time it is written', async (t) => {
  const root = fixture(t);
  let clock = Date.parse('2026-11-01T10:00:00Z');
  const options = { root, settings: {}, now: () => new Date(clock), fetchDescription: async (item) => ({ ...jd, source_url: item.url }), evaluate: async () => verdict() };
  const old = { ...offer, url: `${offer.url}7` };
  await selectProfileMatches([old], options);
  clock += 29 * 86_400_000;
  await selectProfileMatches([offer], options);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, 'data/job-alert-fit.json'))).entries).sort(), [offer.url, old.url].sort());
  clock += 2 * 86_400_000;
  await selectProfileMatches([{ ...offer, url: `${offer.url}8` }], options);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, 'data/job-alert-fit.json'))).entries).sort(), [offer.url, `${offer.url}8`].sort());
});
