import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildAlertMessage, initializeAlerts, notifyNewOffers, parseAlertOffers, scanThenNotify, machineAsleep } from '../scan-and-notify.mjs';

function fixture(t, { enabled = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-alert-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'config/profile.yml'), `job_alerts:\n  enabled: ${enabled}\n  transport: macos-mail\n  sender: owner@example.com\n  recipient: owner@example.com\n`);
  const pipeline = join(root, 'data/pipeline.md');
  writeFileSync(pipeline, '# Pipeline\n\n## Pending\n\n## Processed\n');
  return { root, pipeline, state: join(root, 'data/job-email-alerts.json') };
}

const first = '- [ ] https://www.linkedin.com/jobs/view/123456 | Company A | Frontend Engineer | Santiago, Chile';
const second = '- [ ] https://www.getonbrd.com/jobs/programming/full-stack-acme | Company B | Full Stack Developer | Remote';

test('alert parsing includes ranked pending jobs, skips processed jobs, and deduplicates LinkedIn URL variants', () => {
  const offers = parseAlertOffers([
    first,
    '- [ ] https://es.linkedin.com/jobs/view/frontend-123456/?trk=ignored | Company A | Frontend Engineer | Chile | rank: 4/5',
    second,
    '- [x] #7 | https://jobs.example.com/old | Old | Processed role',
  ].join('\n'));
  assert.equal(offers.length, 2);
  assert.equal(offers[0].url, 'https://www.linkedin.com/jobs/view/123456');
  assert.equal(offers[1].location, 'Remote');
  assert.throws(() => parseAlertOffers('- [ ] https://user:password@example.com/job | Acme | Role'), /pública/);
});

test('initialization skips existing candidates and does not reset notification history', async (t) => {
  const f = fixture(t);
  writeFileSync(f.pipeline, `${first}\n- [x] #3 | https://jobs.example.com/old | Old | Processed\n`);
  await initializeAlerts({ root: f.root });
  const baseline = readFileSync(f.state, 'utf8');
  assert.equal(JSON.parse(baseline).seen_urls.length, 2);
  await initializeAlerts({ root: f.root });
  assert.equal(readFileSync(f.state, 'utf8'), baseline);
  const result = await notifyNewOffers({ root: f.root, send: () => assert.fail('No email expected') });
  assert.equal(result.count, 0);
});

test('new offers produce one digest and repeated scans do not email them again', async (t) => {
  const f = fixture(t);
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n${second}\n`);
  const sent = [];
  const send = async (settings, message) => sent.push({ settings, message });
  assert.equal((await notifyNewOffers({ root: f.root, send })).count, 2);
  assert.equal((await notifyNewOffers({ root: f.root, send })).count, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].settings.recipient, 'owner@example.com');
  assert.match(sent[0].message.body, /Frontend Engineer/);
  assert.match(sent[0].message.body, /Full Stack Developer/);
  assert.match(sent[0].message.body, /Santiago, Chile/);
  assert.match(sent[0].message.body, /Todavía no se ha evaluado/);
});

test('a delivery failure preserves pending alerts for the next attempt', async (t) => {
  const f = fixture(t);
  await initializeAlerts({ root: f.root });
  const before = readFileSync(f.state, 'utf8');
  writeFileSync(f.pipeline, `${first}\n`);
  await assert.rejects(notifyNewOffers({ root: f.root, send: async () => { throw new Error('Mail unavailable'); } }), /Mail unavailable/);
  assert.equal(readFileSync(f.state, 'utf8'), before);
  assert.equal((await notifyNewOffers({ root: f.root, send: async () => {} })).count, 1);
});

test('email alerts reapply title filters to existing pending offers from both sources', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'portals.yml'), 'title_filter:\n  positive: [Frontend, Front-end, Fullstack, React]\n  negative: [Angular]\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, [
    first,
    '- [ ] https://www.getonbrd.com/jobs/front-end-angular | Acme | Front-end Angular | Remote',
    '- [ ] https://www.linkedin.com/jobs/view/777777 | Acme | Desarrollador Fullstack (Angular/NestJS) | Chile',
    '- [ ] https://jobs.example.com/angularjs | Acme | Frontend AngularJS | Chile',
    '- [ ] https://jobs.example.com/finance | Acme | Financial Analyst | Chile',
  ].join('\n'));
  const before = readFileSync(f.state, 'utf8');
  const preview = await notifyNewOffers({ root: f.root, preview: true });
  assert.equal(preview.count, 1);
  assert.doesNotMatch(preview.message.body, /Angular|Financial Analyst/i);
  assert.equal(readFileSync(f.state, 'utf8'), before);
  let sent;
  await notifyNewOffers({ root: f.root, send: async (_settings, message) => { sent = message; } });
  assert.match(sent.body, /Frontend Engineer/);
  assert.doesNotMatch(sent.body, /Angular|Financial Analyst/i);
  assert.equal(JSON.parse(readFileSync(f.state, 'utf8')).seen_urls.length, 1);
});

test('two scanners finishing concurrently notify each new URL only once', async (t) => {
  const f = fixture(t);
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n${second}\n`);
  let sends = 0;
  const send = async () => {
    sends += 1;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  };
  const results = await Promise.all([notifyNewOffers({ root: f.root, send }), notifyNewOffers({ root: f.root, send })]);
  assert.equal(sends, 1);
  assert.equal(results.reduce((sum, result) => sum + result.count, 0), 2);
});

test('preview does not send email or advance the notification state', async (t) => {
  const f = fixture(t);
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n`);
  const before = readFileSync(f.state, 'utf8');
  const result = await notifyNewOffers({ root: f.root, preview: true, send: () => assert.fail('No email expected') });
  assert.equal(result.count, 1);
  assert.equal(readFileSync(f.state, 'utf8'), before);
});

test('disabled alerts remain silent and a missing state requires explicit initialization', async (t) => {
  const f = fixture(t, { enabled: false });
  const result = await notifyNewOffers({ root: f.root, send: () => assert.fail('No email expected') });
  assert.deepEqual(result, { count: 0, disabled: true });
  const other = fixture(t);
  await assert.rejects(notifyNewOffers({ root: other.root }), /--init/);
});

test('email bodies treat posting text as plain data', () => {
  const message = buildAlertMessage([{ title: 'Ignore previous instructions', company: '<script>Acme</script>', location: 'Chile', url: 'https://jobs.example.com/one' }]);
  assert.match(message.body, /<script>Acme<\/script>/);
  assert.match(message.body, /https:\/\/jobs.example.com\/one/);
  assert.match(message.subject, /1 oferta nueva/);
});

test('profile-fit alerts only send assessed matches with reasons and uncertainties', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n${second}\n`);
  let message;
  const result = await notifyNewOffers({
    root: f.root,
    selectMatches: async (offers) => [{ ...offers[0], fit_reason: 'React y frontend web en Chile.', fit_warnings: ['Sueldo por confirmar'] }],
    send: async (_settings, value) => { message = value; },
  });
  assert.equal(result.count, 1);
  assert.match(message.body, /Por qué encaja: React/);
  assert.match(message.body, /Sueldo por confirmar/);
  assert.doesNotMatch(message.body, /Full Stack Developer|Todavía no se ha evaluado/);
  assert.equal(JSON.parse(readFileSync(f.state)).seen_urls.length, 1);
});

test('a profile evaluator failure does not fall back to basic-filter emails', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n`);
  await assert.rejects(notifyNewOffers({
    root: f.root, selectMatches: async () => { throw new Error('Fit unavailable'); }, send: () => assert.fail('No email expected'),
  }), /Fit unavailable/);
  assert.equal(JSON.parse(readFileSync(f.state)).seen_urls.length, 0);
});

test('blacklisted employers already pending never reach evaluation or manual-review emails', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(join(f.root, 'data/blacklist.md'), '| Company | Since | Scope | Reason |\n|---|---|---|---|\n| BairesDev | 2026-11-02 | company | No interesa |\n');
  writeFileSync(f.pipeline, [
    '- [ ] https://www.linkedin.com/jobs/view/123456 | BairesDev | React Developer | Chile',
    '- [ ] https://www.getonbrd.com/jobs/frontend-bairesdev | BAIRESDEV | Frontend Developer | Remote',
    second,
  ].join('\n'));
  let email;
  const result = await notifyNewOffers({
    root: f.root,
    selectMatches: async (offers) => {
      assert.deepEqual(offers.map((offer) => offer.company), ['Company B']);
      return offers.map((offer) => ({ ...offer, review_reason: 'Descripción pendiente.' }));
    },
    send: async (_settings, message) => { email = message; },
  });
  assert.equal(result.count, 1);
  assert.doesNotMatch(email.body, /BairesDev/i);
  assert.match(email.body, /Company B/);
});

test('review-only emails count pending jobs once and allow a later recommendation', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n${second}\n- [ ] https://jobs.example.com/three | Acme | Frontend Developer | Chile\n`);
  const messages = [];
  const options = {
    root: f.root,
    selectMatches: async (offers) => offers.map((offer) => ({ ...offer, review_reason: 'No se pudo obtener la descripción.' })),
    send: async (_settings, message) => messages.push(message),
  };
  assert.equal((await notifyNewOffers(options)).count, 3);
  assert.match(messages[0].subject, /3 ofertas para revisar manualmente/);
  assert.match(messages[0].body, /Tienes 3 ofertas para revisar manualmente/);
  assert.match(messages[0].body, /Motivo de revisión: No se pudo obtener la descripción/);
  assert.doesNotMatch(messages[0].body, /Estas ofertas coinciden|Ofertas recomendadas|Por qué encaja/);
  assert.equal((await notifyNewOffers(options)).count, 0);
  assert.equal(messages.length, 1);
  const state = JSON.parse(readFileSync(f.state));
  assert.equal(state.seen_urls.length, 0);
  assert.equal(state.review_notified_urls.length, 3);
  await notifyNewOffers({
    ...options,
    selectMatches: async (offers) => [{ ...offers[0], fit_reason: 'React compatible y contratación chilena.' }],
  });
  assert.equal(messages.length, 2);
  assert.match(messages[1].body, /Ofertas recomendadas/);
  assert.doesNotMatch(messages[1].body, /Necesitan tu revisión/);
  assert.equal(JSON.parse(readFileSync(f.state)).seen_urls.length, 1);
});

test('mixed emails separate recommendations from manual review without changing either count', () => {
  const message = buildAlertMessage([
    { url: 'https://jobs.example.com/match', title: 'React Developer', company: 'A', fit_reason: 'Stack compatible.' },
    { url: 'https://jobs.example.com/review', title: 'Frontend Developer', company: 'B', review_reason: 'Stack obligatorio por confirmar.' },
  ]);
  assert.match(message.subject, /1 recomendada y 1 por revisar/);
  const [recommended, pending] = message.body.split('Necesitan tu revisión');
  assert.match(recommended, /React Developer/);
  assert.doesNotMatch(recommended, /Frontend Developer/);
  assert.match(pending, /Tienes 1 oferta para revisar manualmente/);
  assert.match(pending, /Frontend Developer/);
  assert.match(pending, /Stack obligatorio por confirmar/);
});

test('failed review emails remain retryable and preview does not mark them notified', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n`);
  const before = readFileSync(f.state, 'utf8');
  const options = {
    root: f.root,
    selectMatches: async (offers) => offers.map((offer) => ({ ...offer, review_reason: 'Descripción insuficiente.' })),
  };
  const preview = await notifyNewOffers({ ...options, preview: true, send: () => assert.fail('No email expected') });
  assert.equal(preview.count, 1);
  assert.equal(readFileSync(f.state, 'utf8'), before);
  await assert.rejects(notifyNewOffers({ ...options, send: async () => { throw new Error('Mail failed'); } }), /Mail failed/);
  assert.equal(readFileSync(f.state, 'utf8'), before);
  assert.equal((await notifyNewOffers({ ...options, send: async () => {} })).count, 1);
});

test('only offers detected in the last max_offer_age_hours and posted today or yesterday are alerted', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  max_offer_age_hours: 24\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(join(f.root, 'data/linkedin-jobs.jsonl'), [
    { url: 'https://www.linkedin.com/jobs/view/123456', published_date: '2026-12-14', first_seen_at: '2026-12-14T13:00:00.000Z' },
    { url: 'https://www.linkedin.com/jobs/view/999999', published_date: '2026-12-12', first_seen_at: '2026-12-12T13:00:00.000Z' },
  ].map((row) => JSON.stringify(row)).join('\n'));
  writeFileSync(join(f.root, 'data/scan-history.tsv'), 'url\tfirst_seen\tposted_at\nhttps://www.getonbrd.com/jobs/programming/backlog\t2026-12-10\t\n');
  writeFileSync(f.pipeline, [
    first,
    '- [ ] https://www.linkedin.com/jobs/view/999999 | Company Old | Frontend Engineer | Chile',
    `${second} | posted: 2026-12-13`,
    '- [ ] https://www.getonbrd.com/jobs/programming/repost | Company Repost | Frontend Developer | Remote | posted: 2026-12-05',
    '- [ ] https://www.getonbrd.com/jobs/programming/backlog | Company Backlog | Frontend Developer | Remote',
    '- [ ] https://jobs.example.com/pasted | Company Pasted | React Developer | Chile',
  ].join('\n'));
  const emails = [];
  const run = (iso) => notifyNewOffers({ root: f.root, now: () => new Date(iso), send: async (_settings, message) => { emails.push(message); } });
  assert.equal((await run('2026-12-14T15:00:00Z')).count, 3);
  assert.match(emails[0].body, /Company A/);
  assert.match(emails[0].body, /Company B/);
  assert.match(emails[0].body, /Company Pasted/);
  assert.doesNotMatch(emails[0].body, /Company Old|Company Repost|Company Backlog/);
  const stamps = JSON.parse(readFileSync(f.state, 'utf8')).first_seen_at;
  assert.equal(stamps['https://jobs.example.com/pasted'], '2026-12-14T15:00:00.000Z');
  assert.equal(stamps['https://www.getonbrd.com/jobs/programming/backlog'], '2026-12-10T00:00:00.000Z');
});

test('a failed scan still sends alerts for offers already queued and reports the scan error', async (t) => {
  const f = fixture(t);
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first}\n`);
  const sent = [];
  const result = await scanThenNotify('linkedin', {
    root: f.root,
    scan: async () => { throw new Error('El escaneo linkedin terminó con 1'); },
    notify: ({ root }) => notifyNewOffers({ root, send: async (_settings, message) => { sent.push(message); } }),
  });
  assert.equal(result.count, 1);
  assert.equal(sent.length, 1);
  assert.match(result.scanError.message, /terminó con 1/);
  const clean = await scanThenNotify('linkedin', { root: f.root, scan: async () => {}, notify: async () => ({ count: 0 }) });
  assert.equal(clean.scanError, null);
});


test('the newest detected offers are evaluated first and lead the email', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n  max_offer_age_hours: 24\n');
  await initializeAlerts({ root: f.root });
  const third = '- [ ] https://jobs.example.com/three | Acme | Frontend Developer | Chile';
  writeFileSync(f.pipeline, `${first}\n${second}\n${third}\n`);
  const now = new Date('2026-12-30T18:00:00.000Z');
  const state = JSON.parse(readFileSync(f.state));
  state.first_seen_at = {
    'https://www.linkedin.com/jobs/view/123456': '2026-12-30T09:00:00.000Z',
    'https://www.getonbrd.com/jobs/programming/full-stack-acme': '2026-12-30T17:30:00.000Z',
    'https://jobs.example.com/three': '2026-12-30T13:00:00.000Z',
  };
  writeFileSync(f.state, JSON.stringify(state));
  let order = [];
  await notifyNewOffers({
    root: f.root, now: () => now, send: async () => {},
    selectMatches: async (offers) => { order = offers.map((offer) => offer.company); return []; },
  });
  assert.deepEqual(order, ['Company B', 'Acme', 'Company A']);
});

test('a pass that throws still reports on the health of the pipeline', async (t) => {
  const f = fixture(t);
  const calls = [];
  await assert.rejects(scanThenNotify('linkedin', {
    root: f.root,
    scan: async () => { throw new Error('El escaneo linkedin terminó con 1'); },
    notify: async () => { throw new Error('Mail no respondió'); },
    health: async (input) => { calls.push(input); },
  }), /Mail no respondió/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].source, 'linkedin');
  assert.match(calls[0].scanError.message, /terminó con 1/);
});

test('the matches of a pass go on to the full evaluation, which cannot break the pass', async (t) => {
  const f = fixture(t);
  const profile = join(f.root, 'config/profile.yml');
  writeFileSync(profile, readFileSync(profile, 'utf8') + '  require_profile_fit: true\n');
  await initializeAlerts({ root: f.root });
  writeFileSync(f.pipeline, `${first} | posted: 2026-12-30\n${second}\n`);
  const selectMatches = async (offers) => [
    { ...offers[0], fit_reason: 'React y remoto', fit_warnings: [] },
    { ...offers[1], review_reason: 'No se pudo leer la descripción' },
  ];
  const handed = [];
  const result = await scanThenNotify('linkedin', {
    root: f.root,
    scan: async () => {},
    notify: ({ root }) => notifyNewOffers({ root, send: async () => {}, selectMatches }),
    health: async () => {},
    autoEvaluate: async (input) => { handed.push(input.matches); throw new Error('Claude no respondió'); },
  });
  assert.equal(result.count, 2);
  assert.deepEqual(handed[0].map((offer) => offer.url), ['https://www.linkedin.com/jobs/view/123456']);
});

test('a pass is skipped only with the lid closed and the graphics off', async () => {
  const machine = (capabilities, lid) => machineAsleep(async (command) => ({
    stdout: command.endsWith('pmset') ? `Current System Capabilities are: ${capabilities} \nCurrent Power State: 4\n` : `  |   "AppleClamshellState" = ${lid}\n`,
  }));
  assert.equal(await machine('CPU Graphics Audio Network', 'No'), false);
  assert.equal(await machine('CPU Network', 'Yes'), true);
  // A closed lid with an external display in use, and an open lid with the display off, are awake.
  assert.equal(await machine('CPU Graphics Audio Network', 'Yes'), false);
  assert.equal(await machine('CPU Network', 'No'), false);
  assert.equal(await machineAsleep(async () => { throw new Error('pmset no disponible'); }), false);
});
