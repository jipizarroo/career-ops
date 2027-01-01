#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

import {
  atomicWriteFile,
  buildLocationFilter,
  buildTitleFilter,
  findBlacklistEntry,
  formatPipelineOffer,
  loadBlacklist,
} from './scan.mjs';
import { getCareerOpsRoot, resolveTrackerPath } from './path-resolver.mjs';
import { LockTimeoutError, withPipelineLock } from './pipeline-lock.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
const LINKEDIN_ROOT = join(CODE_ROOT, 'lib/linkedin');
const ENVIRONMENT_FILES = ['recipe.json', 'requirements.txt', 'search.py', 'verify_fork.py'];
const VENV_ROOT = join(CODE_ROOT, '.venv-linkedin');
const VENV_FINGERPRINT = '.career-ops-linkedin-fingerprint';
const PIPELINE_SKELETON = '# Pipeline — Pending URLs\n\nPaste job URLs below as `- [ ] {url}` then run `/career-ops pipeline`.\n\n## Pending\n\n## Processed\n';
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 4 * 1024 * 1024;

function anchoredPath(root, override, fallback) {
  const value = typeof override === 'string' && override.trim() ? override.trim() : fallback;
  return resolve(root, value);
}

function resolveTracker(root, env) {
  const override = typeof env.CAREER_OPS_TRACKER === 'string' ? env.CAREER_OPS_TRACKER.trim() : '';
  if (override) return resolve(CODE_ROOT, override);
  return resolveTrackerPath(root);
}

function readYamlFile(filePath, optional = false) {
  if (!existsSync(filePath)) {
    if (optional) return {};
    throw new Error(`No se encontró la configuración: ${filePath}`);
  }
  let parsed;
  try {
    parsed = yaml.load(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`No se pudo leer ${filePath}: ${error.message}`);
  }
  if (parsed == null && optional) return {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`La configuración debe contener un objeto YAML: ${filePath}`);
  }
  return parsed;
}

function cleanSearchText(value, label, maxLength) {
  if (typeof value !== 'string') throw new Error(`${label} debe ser texto`);
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new Error(`${label} no puede estar vacío`);
  if (cleaned.length > maxLength) throw new Error(`${label} supera ${maxLength} caracteres`);
  return cleaned;
}

function toPositiveInteger(value, label, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new Error(`${label} debe ser un entero entre 1 y ${max}`);
  }
  return number;
}

function configuredQueries(profile) {
  const configured = profile.linkedin_scan?.queries;
  // linkedin_scan.min_interval_hours applies to every query without its own.
  const defaultInterval = profile.linkedin_scan?.min_interval_hours == null ? null
    : toPositiveInteger(profile.linkedin_scan.min_interval_hours, 'linkedin_scan.min_interval_hours', 168);
  let source = Array.isArray(configured) && configured.length ? configured : null;
  if (!source) {
    const primary = Array.isArray(profile.target_roles?.primary) ? profile.target_roles.primary : [];
    const archetypes = profile.target_roles?.archetypes;
    const roles = primary.length
      ? primary
      : archetypes && typeof archetypes === 'object' && !Array.isArray(archetypes)
        ? Object.keys(archetypes)
        : Array.isArray(archetypes)
          ? archetypes.map((entry) => entry?.name).filter((name) => typeof name === 'string')
          : [];
    const location = profile.location?.country || profile.location?.city;
    if (roles.length && location) source = roles.map((term) => ({ term, location }));
  }
  if (!source?.length) throw new Error('Configura linkedin_scan.queries o roles y ubicación en config/profile.yml');

  const unique = new Map();
  for (const [index, entry] of source.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`linkedin_scan.queries[${index}] debe ser un objeto`);
    }
    const term = cleanSearchText(entry.term, `linkedin_scan.queries[${index}].term`, 160);
    const location = cleanSearchText(entry.location, `linkedin_scan.queries[${index}].location`, 160);
    const key = `${term.toLowerCase()}\u0000${location.toLowerCase()}`;
    const minIntervalHours = entry.min_interval_hours == null ? defaultInterval
      : toPositiveInteger(entry.min_interval_hours, `linkedin_scan.queries[${index}].min_interval_hours`, 168);
    // A query's own results_per_query caps its pages (ten postings each); without it the global one applies.
    const resultsPerQuery = entry.results_per_query == null ? null
      : toPositiveInteger(entry.results_per_query, `linkedin_scan.queries[${index}].results_per_query`, 50);
    unique.set(key, { term, location, ...(minIntervalHours ? { minIntervalHours } : {}), ...(resultsPerQuery ? { resultsPerQuery } : {}) });
  }
  if (unique.size > 20) throw new Error('linkedin_scan.queries admite hasta 20 consultas');
  return [...unique.values()];
}

export function readSearchConfig(options = {}) {
  const paths = resolvePaths(options);
  const { root, profilePath, portalsPath } = paths;
  const profile = readYamlFile(profilePath);
  const portals = readYamlFile(portalsPath, true);
  const settings = profile.linkedin_scan ?? {};
  const hoursOld = toPositiveInteger(settings.hours_old ?? 24, 'hours_old', 720);
  const resultsPerQuery = toPositiveInteger(settings.results_per_query ?? 5, 'results_per_query', 50);

  return {
    ...paths,
    queries: configuredQueries(profile),
    hoursOld,
    resultsPerQuery,
    titleFilterConfigured: Boolean(portals.title_filter),
    locationFilterConfigured: Boolean(portals.location_filter),
    titleMatches: buildTitleFilter(portals.title_filter),
    locationMatches: buildLocationFilter(portals.location_filter),
    blacklist: loadBlacklist(join(root, 'data/blacklist.md')),
  };
}

export function normalizeLinkedInId(value) {
  let id;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('id debe ser un entero seguro');
    id = String(value);
  } else if (typeof value === 'string') {
    id = value.trim().replace(/^li-/i, '');
  } else {
    throw new Error('id debe ser texto numérico o un entero seguro');
  }
  if (!/^\d{5,24}$/.test(id)) throw new Error('id de LinkedIn inválido');
  return id;
}

export function canonicalLinkedInUrl(value, idHint) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('job_url debe ser una URL válida');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('job_url debe ser una URL válida');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
      || !(host === 'linkedin.com' || host.endsWith('.linkedin.com'))) {
    throw new Error('job_url debe pertenecer a LinkedIn por HTTPS');
  }
  const pathMatch = parsed.pathname.match(/\/jobs\/view\/([^/]+)\/?$/i)
    ?? parsed.pathname.match(/\/jobs-guest\/jobs\/api\/jobPosting\/([^/]+)\/?$/i);
  if (!pathMatch) throw new Error('job_url no contiene un ID de empleo de LinkedIn');
  let segment;
  try {
    segment = decodeURIComponent(pathMatch[1]);
  } catch {
    throw new Error('job_url contiene una ruta inválida');
  }
  const urlId = segment.match(/(\d{5,24})$/)?.[1];
  if (!urlId) throw new Error('job_url no contiene un ID numérico');
  if (idHint != null && normalizeLinkedInId(idHint) !== urlId) {
    throw new Error('el ID del registro no coincide con el ID de job_url');
  }
  return `https://www.linkedin.com/jobs/view/${urlId}`;
}

function isoTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('timestamp inválido');
  return date.toISOString();
}

function normalizePublishedDate(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.trim().match(/^(\d{4}-\d{2}-\d{2})(?:$|[Tt ])/)?.[1] ?? null;
  if (!candidate) return null;
  const date = new Date(`${candidate}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === candidate ? candidate : null;
}

export function normalizeJob(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('cada empleo debe ser un objeto JSON');
  const id = normalizeLinkedInId(raw.id);
  const url = canonicalLinkedInUrl(raw.job_url ?? raw.url, id);
  const title = cleanSearchText(raw.title, 'title', 250);
  const company = cleanSearchText(raw.company, 'company', 160);
  const rawLocation = raw.location == null || raw.location === '' ? '' : cleanSearchText(raw.location, 'location', 300);
  return {
    id,
    source: 'linkedin',
    url,
    title,
    company,
    location: rawLocation,
    published_date: normalizePublishedDate(raw.date_posted ?? raw.published_date),
    first_seen_at: isoTimestamp((options.now ?? (() => new Date()))()),
    delivery: { state: 'pending' },
  };
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validateLedgerRecord(raw, index) {
  const prefix = `ledger línea ${index}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${prefix}: registro inválido`);
  const id = normalizeLinkedInId(raw.id);
  if (raw.source !== 'linkedin') throw new Error(`${prefix}: source inválido`);
  const url = canonicalLinkedInUrl(raw.url, id);
  const title = cleanSearchText(raw.title, `${prefix}.title`, 250);
  const company = cleanSearchText(raw.company, `${prefix}.company`, 160);
  const location = raw.location === '' ? '' : cleanSearchText(raw.location, `${prefix}.location`, 300);
  const publishedDate = raw.published_date === null ? null : normalizePublishedDate(raw.published_date);
  if (raw.published_date !== null && publishedDate === null) throw new Error(`${prefix}: published_date inválida`);
  if (!isIsoTimestamp(raw.first_seen_at)) throw new Error(`${prefix}: first_seen_at inválido`);
  const delivery = raw.delivery;
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) throw new Error(`${prefix}: delivery inválido`);
  const base = { id, source: 'linkedin', url, title, company, location, published_date: publishedDate, first_seen_at: raw.first_seen_at };
  if (delivery.state === 'pending' || delivery.state === 'already_known') return { ...base, delivery: { state: delivery.state } };
  if (delivery.state === 'queued' && isIsoTimestamp(delivery.confirmed_at)) {
    return { ...base, delivery: { state: 'queued', confirmed_at: delivery.confirmed_at } };
  }
  throw new Error(`${prefix}: estado delivery inválido`);
}

function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return [];
  const rows = [];
  const ids = new Set();
  const text = readFileSync(ledgerPath, 'utf8');
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`JSON inválido en ${ledgerPath}, línea ${index + 1}`);
    }
    const checked = validateLedgerRecord(record, index + 1);
    if (ids.has(checked.id)) throw new Error(`ID duplicado ${checked.id} en ${ledgerPath}`);
    ids.add(checked.id);
    rows.push(checked);
  }
  return rows;
}

function writeLedger(ledgerPath, records) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const body = records.length ? `${records.map((record) => JSON.stringify(record)).join('\n')}\n` : '';
  atomicWriteFile(ledgerPath, body);
}

function collectLinkedInIds(text) {
  const ids = new Set();
  for (const match of String(text ?? '').matchAll(/https?:\/\/[^\s|)\]>"']+/gi)) {
    try {
      const canonical = canonicalLinkedInUrl(match[0].replace(/[.,;]+$/, ''));
      ids.add(canonical.slice(canonical.lastIndexOf('/') + 1));
    } catch {
      continue;
    }
  }
  return ids;
}

function pipelineIds(text) {
  let section = 'other';
  const byState = { pending: new Set(), processed: new Set(), other: new Set() };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/)?.[1]?.trim().toLowerCase();
    if (heading) {
      if (heading === 'pending' || heading === 'pendientes') section = 'pending';
      else if (heading === 'processed' || heading === 'procesadas') section = 'processed';
      else section = 'other';
      continue;
    }
    for (const id of collectLinkedInIds(line)) byState[section].add(id);
  }
  return byState;
}

function pipelineInsertion(text, jobs) {
  const lines = jobs.map(formatPipelineOffer);
  const headings = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => ({
    name: match[1].trim().toLowerCase(),
    index: match.index,
    end: match.index + match[0].length,
  }));
  const pending = headings.find((heading) => ['pending', 'pendientes'].includes(heading.name));
  const processed = headings.find((heading) => ['processed', 'procesadas'].includes(heading.name));
  if (!pending) {
    const block = `\n## Pending\n\n${lines.join('\n')}\n\n`;
    const insertAt = processed ? processed.index : text.length;
    return `${text.slice(0, insertAt)}${block}${text.slice(insertAt)}`;
  }
  const next = headings.find((heading) => heading.index > pending.index);
  const insertAt = next ? next.index : text.length;
  const before = text.slice(0, insertAt);
  const separator = before.endsWith('\n') ? '' : '\n';
  return `${before}${separator}${lines.join('\n')}\n\n${text.slice(insertAt)}`;
}

function eligibleJob(job, config) {
  return config.titleMatches(job.title)
    && config.locationMatches(job.location, job.url, job.title)
    && !findBlacklistEntry(config.blacklist, job.company, job.url);
}

async function stageJobs(jobs, ledgerPath) {
  if (jobs.length === 0) return;
  await withPipelineLock(ledgerPath, async () => {
    const records = readLedger(ledgerPath);
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const job of jobs) byId.set(job.id, byId.get(job.id) ?? job);
    writeLedger(ledgerPath, [...byId.values()]);
  });
}
async function reconcilePending(config, options = {}) {
  const now = options.now ?? (() => new Date());
  const writePipeline = options.writePipeline ?? atomicWriteFile;
  let queuedCount = 0;
  let knownCount = 0;
  let alreadyQueuedCount = 0;

  await withPipelineLock(config.pipelinePath, async () => {
    const pipelineText = existsSync(config.pipelinePath) ? readFileSync(config.pipelinePath, 'utf8') : PIPELINE_SKELETON;
    const historyText = existsSync(config.scanHistoryPath) ? readFileSync(config.scanHistoryPath, 'utf8') : '';
    const trackerText = existsSync(config.trackerPath) ? readFileSync(config.trackerPath, 'utf8') : '';
    const pipelineSeen = pipelineIds(pipelineText);
    const externalSeenIds = new Set([...collectLinkedInIds(historyText), ...collectLinkedInIds(trackerText)]);
    const pending = await withPipelineLock(config.ledgerPath, async () => readLedger(config.ledgerPath));
    const changed = new Map();
    const queue = [];
    for (const record of pending) {
      if (record.delivery.state !== 'pending') continue;
      if (pipelineSeen.processed.has(record.id) || pipelineSeen.other.has(record.id)
          || externalSeenIds.has(record.id)) {
        changed.set(record.id, { ...record, delivery: { state: 'already_known' } });
        knownCount += 1;
        continue;
      }
      if (pipelineSeen.pending.has(record.id)) {
        changed.set(record.id, { ...record, delivery: { state: 'queued', confirmed_at: isoTimestamp(now()) } });
        alreadyQueuedCount += 1;
        continue;
      }
      queue.push(record);
    }

    if (queue.length) {
      const updated = pipelineInsertion(pipelineText, queue);
      mkdirSync(dirname(config.pipelinePath), { recursive: true });
      await writePipeline(config.pipelinePath, updated);
      const confirmedAt = isoTimestamp(now());
      for (const record of queue) changed.set(record.id, { ...record, delivery: { state: 'queued', confirmed_at: confirmedAt } });
      queuedCount = queue.length;
    }

    await withPipelineLock(config.ledgerPath, async () => {
      const latest = readLedger(config.ledgerPath);
      const latestById = new Map(latest.map((record) => [record.id, record]));
      let changedState = false;
      for (const [id, record] of changed) {
        const current = latestById.get(id);
        if (current?.delivery.state === 'queued' || current?.delivery.state === 'already_known') continue;
        latestById.set(id, record);
        changedState = true;
      }
      if (changedState) writeLedger(config.ledgerPath, [...latestById.values()]);
    });
  });

  return { queued: queuedCount, alreadyKnown: knownCount, alreadyQueued: alreadyQueuedCount };
}

export async function ingestJobs(rawJobs, options = {}) {
  const config = options.config ?? readSearchConfig(options);
  const now = options.now ?? (() => new Date());
  if (!Array.isArray(rawJobs)) throw new Error('ingestJobs espera un arreglo de empleos');
  const accepted = new Map();
  for (const [index, raw] of rawJobs.entries()) {
    let job;
    try {
      job = normalizeJob(raw, { now });
    } catch (error) {
      throw new Error(`empleo ${index + 1}: ${error.message}`);
    }
    if (eligibleJob(job, config) && !accepted.has(job.id)) accepted.set(job.id, job);
  }
  await stageJobs([...accepted.values()], config.ledgerPath);
  return reconcilePending(config, { ...options, now });
}

function environmentFingerprint() {
  const hash = createHash('sha256');
  for (const name of ENVIRONMENT_FILES) {
    hash.update(name).update('\0').update(readFileSync(join(LINKEDIN_ROOT, name))).update('\0');
  }
  return hash.digest('hex');
}

function recipe() {
  return JSON.parse(readFileSync(join(LINKEDIN_ROOT, 'recipe.json'), 'utf8'));
}

function localRunnerEnvironment(venvPath, extra = {}) {
  return {
    PATH: [
      join(venvPath, 'bin'),
      '/usr/local/bin',
      '/opt/homebrew/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(delimiter),
    HOME: homedir(),
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    ...extra,
  };
}

async function ensureLocalEnvironment(options = {}) {
  const venvPath = resolve(options.venvPath ?? VENV_ROOT);
  const python = join(venvPath, 'bin', 'python');
  const stampPath = join(venvPath, VENV_FINGERPRINT);
  const fingerprint = environmentFingerprint();
  if (existsSync(python) && existsSync(stampPath)
      && readFileSync(stampPath, 'utf8').trim() === fingerprint) {
    return { python, venvPath };
  }

  const uv = options.uvExecutable ?? 'uv';
  const uvEnvironment = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: homedir(),
  };
  const timeoutMs = options.setupTimeoutMs ?? 15 * 60 * 1000;
  const sync = async (args, action) => {
    const result = await runCommand(uv, ['--no-config', ...args], { env: uvEnvironment, timeoutMs });
    if (result.code !== 0) {
      const error = new Error(`uv no pudo ${action}; no se inició el escaneo.`);
      error.stderr = result.stderr;
      throw error;
    }
  };
  if (!existsSync(python)) {
    await sync(['venv', '--python', recipe().python_version, venvPath], 'crear la venv de LinkedIn');
  }
  await sync(['pip', 'sync', '--require-hashes', '--index-url', 'https://pypi.org/simple', '--only-binary', ':all:', '--python', python, join(LINKEDIN_ROOT, 'requirements.txt')], 'sincronizar los requisitos de LinkedIn');

  const verified = await runCommand(python, [join(LINKEDIN_ROOT, 'verify_fork.py')], {
    cwd: LINKEDIN_ROOT,
    env: localRunnerEnvironment(venvPath),
    timeoutMs,
  });
  if (verified.code !== 0) {
    const error = new Error('La verificación de JobSpy contra el fork fijado falló; no se inició el escaneo.');
    error.stderr = verified.stderr;
    throw error;
  }
  writeFileSync(stampPath, `${fingerprint}\n`, { mode: 0o600 });
  return { python, venvPath };
}


function runCommand(executable, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflow = false;
    let timedOut = false;
    const timeout = options.timeoutMs ? setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs) : null;
    const failure = (message) => {
      const error = new Error(message);
      error.stdout = Buffer.concat(stdout).toString('utf8');
      error.stderr = Buffer.concat(stderr).toString('utf8');
      return error;
    };
    const collect = (chunks, chunk, which) => {
      if (which === 'stdout') stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if ((which === 'stdout' && stdoutBytes > MAX_STDOUT_BYTES) || (which === 'stderr' && stderrBytes > MAX_STDERR_BYTES)) {
        overflow = true;
        child.kill('SIGTERM');
      } else chunks.push(chunk);
    };
    child.stdout.on('data', (chunk) => collect(stdout, chunk, 'stdout'));
    child.stderr.on('data', (chunk) => collect(stderr, chunk, 'stderr'));
    child.on('error', (error) => {
      if (timeout) clearTimeout(timeout);
      error.stdout = Buffer.concat(stdout).toString('utf8');
      error.stderr = Buffer.concat(stderr).toString('utf8');
      rejectPromise(error);
    });
    child.on('close', (code, signal) => {
      if (timeout) clearTimeout(timeout);
      if (overflow) return rejectPromise(failure('El proceso superó el límite de salida permitido'));
      if (timedOut) return rejectPromise(failure(`El proceso superó el tiempo límite de ${options.timeoutMs} ms`));
      if (signal) return rejectPromise(failure(`El proceso terminó por señal ${signal}`));
      resolvePromise({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    if (options.input == null) child.stdin.end();
    else child.stdin.end(options.input);
  });
}

function safeRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
}

function saveRunFiles(outputDir, runId, files) {
  mkdirSync(outputDir, { recursive: true });
  for (const [suffix, body] of Object.entries(files)) {
    if (typeof body !== 'string') continue;
    atomicWriteFile(join(outputDir, `linkedin-${runId}-${suffix}.log`), body);
  }
}

function parseResultJsonl(stdout) {
  const jobs = [];
  for (const [index, line] of stdout.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    if (line.length > 32_000) throw new Error(`resultado del runner demasiado largo en línea ${index + 1}`);
    try {
      jobs.push(JSON.parse(line));
    } catch {
      throw new Error(`el runner emitió JSONL inválido en línea ${index + 1}`);
    }
    if (jobs.length > 1000) throw new Error('el runner superó el máximo de resultados permitido');
  }
  return jobs;
}

function runnerHttpFailure(stderr) {
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.event === 'http_error' && Number.isInteger(event.status)) return event.status;
    } catch {
      continue;
    }
  }
  return null;
}

// lib/linkedin/search.py exits with this code when a rate limit or error stops
// the run after at least one query completed; stdout then holds only complete queries.
const PARTIAL_EXIT = 3;

function runnerPartialStop(stderr) {
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.event === 'partial_stop') return event;
    } catch {
      continue;
    }
  }
  return null;
}

function runnerJobspyError(stderr) {
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.event === 'query_error' && event.reason === 'jobspy_error') return true;
    } catch {
      continue;
    }
  }
  return false;
}

function runnerEvents(stderr, name) {
  const events = [];
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.event === name) events.push(event);
    } catch {
      continue;
    }
  }
  return events;
}

// The queries LinkedIn cut after answering some pages, as { index, rows, nextOffset }:
// their postings are in stdout and the next run resumes at nextOffset.
function runnerPartialQueries(stderr) {
  return runnerEvents(stderr, 'query_partial')
    .filter((event) => Number.isInteger(event.index) && Number.isInteger(event.next_offset) && event.next_offset > 0)
    .map((event) => ({ index: event.index, rows: Number(event.rows) || 0, nextOffset: event.next_offset }));
}

// Where and why the run stopped, as { index, reason }, or null when it finished.
function runnerStop(stderr) {
  const error = runnerEvents(stderr, 'query_error').at(-1);
  return error && Number.isInteger(error.index) ? { index: error.index, reason: String(error.reason ?? 'error') } : null;
}

function runnerCompletedQueries(stderr) {
  const completed = [];
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.event === 'query_done' && Number.isInteger(event.index)) completed.push({ index: event.index, rows: Number(event.rows) || 0 });
    } catch {
      continue;
    }
  }
  return completed;
}

// Incremental search: each query remembers when it last completed, so a run asks
// LinkedIn only for what was posted since then instead of the whole window again.
const WINDOW_MARGIN_HOURS = 2;

function queryStateKey(query) {
  return `${query.term} | ${query.location}`.toLowerCase();
}

export function readQueryState(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    if (state?.version === 1 && state.queries && typeof state.queries === 'object' && !Array.isArray(state.queries)) return state;
  } catch {
    // A missing or unreadable memory only costs one run with the full window.
  }
  return { version: 1, queries: {} };
}

// A query LinkedIn cut resumes at the page it reached only this long: after that
// the results have moved and it starts over.
const RESUME_MAX_AGE_MS = 3 * 60 * 60_000;

// Scheduled passes start a few seconds apart from the exact half hour, so a query
// checked at 10:15:04 is "3.9999 hours ago" at 14:15:03. Without this slack it
// would wait one more pass for no reason.
const INTERVAL_SLACK_HOURS = 5 / 60;

// Splits the configured queries into the ones this run asks for (`due`, the one
// longest without completing first, each with its own window in hours) and the
// ones still inside their min_interval_hours (`waiting`). The interval counts
// from the last time LinkedIn answered the query in full, with or without
// postings; the window counts from the last time it answered with postings. A
// query LinkedIn cut is always due, and carries the `offset` to resume at.
export function planQueries(queries, state, { now, maxHours }) {
  const due = [];
  const waiting = [];
  for (const [position, query] of queries.entries()) {
    const saved = state.queries?.[queryStateKey(query)] ?? {};
    const last = Date.parse(saved.last_completed_at ?? '');
    const elapsedHours = Number.isFinite(last) ? Math.max(0, (now.getTime() - last) / 3_600_000) : null;
    const checked = Date.parse(saved.last_checked_at ?? saved.last_completed_at ?? '');
    const checkedHours = Number.isFinite(checked) ? Math.max(0, (now.getTime() - checked) / 3_600_000) : null;
    if (checkedHours != null && query.minIntervalHours && checkedHours + INTERVAL_SLACK_HOURS < query.minIntervalHours) {
      waiting.push({ ...query, elapsedHours: checkedHours });
      continue;
    }
    const hours = elapsedHours == null ? maxHours : Math.min(maxHours, Math.ceil(elapsedHours) + WINDOW_MARGIN_HOURS);
    const resumeAge = now.getTime() - Date.parse(saved.resume?.started_at ?? '');
    const offset = Number.isInteger(saved.resume?.offset) && saved.resume.offset > 0 && resumeAge >= 0 && resumeAge < RESUME_MAX_AGE_MS
      ? saved.resume.offset : 0;
    due.push({ ...query, hours, elapsedHours, position, ...(offset ? { offset } : {}) });
  }
  due.sort((a, b) => (b.elapsedHours ?? Infinity) - (a.elapsedHours ?? Infinity) || a.position - b.position);
  return { due, waiting };
}

// Remembers what LinkedIn did with each query of a run (`sent`, in the order sent):
// - answered in full with postings: the window and the interval restart. A query
//   that was resumed restarts its window at the run that began it, so nothing
//   posted between its pages is skipped.
// - answered in full with nothing: only the interval restarts, so the next run
//   asks for the longer stretch. An empty page can also be LinkedIn throttling.
// - cut after some pages: it resumes after them.
// - cut: one more failed attempt, which the health check reads.
// Queries no longer configured are forgotten.
function recordScanOutcome(statePath, configured, sent, { completed = [], partial = [], stopped = null }, startedAt) {
  const state = readQueryState(statePath);
  const before = JSON.stringify(state);
  const known = new Set(configured.map(queryStateKey));
  for (const key of Object.keys(state.queries)) if (!known.has(key)) delete state.queries[key];
  const at = startedAt.toISOString();
  const entryOf = (index) => {
    const query = sent[index - 1];
    return query ? { query, saved: state.queries[queryStateKey(query)] ??= {} } : null;
  };
  for (const { index, rows } of completed) {
    const found = entryOf(index);
    if (!found) continue;
    const { query, saved } = found;
    if (rows > 0 || query.offset) saved.last_completed_at = query.offset ? saved.resume?.started_at ?? at : at;
    saved.last_checked_at = at;
    delete saved.resume;
    delete saved.failed_attempts;
    delete saved.last_failure;
  }
  for (const { index, nextOffset } of partial) {
    const found = entryOf(index);
    if (!found) continue;
    const { query, saved } = found;
    saved.resume = { offset: nextOffset, started_at: query.offset ? saved.resume?.started_at ?? at : at };
  }
  const cut = stopped ? entryOf(stopped.index) : null;
  if (cut) {
    cut.saved.failed_attempts = (cut.saved.failed_attempts ?? 0) + 1;
    cut.saved.last_failure = { at, reason: stopped.reason };
  }
  if (JSON.stringify(state) === before) return;
  mkdirSync(dirname(statePath), { recursive: true });
  atomicWriteFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

// Returns { jobs, completed, partial, stopped }: `completed` lists the queries
// LinkedIn answered in full as { index, rows }, `index` being the 1-based position
// in the order sent; `partial` the ones it cut after some pages; `stopped` where
// and why the run ended early, or null. A rate limit or a dropped connection that
// left nothing at all rejects with `retryLater` set.
export async function scanLocally(config, overrides = {}, options = {}) {
  const runId = options.runId ?? safeRunId();
  const queries = (overrides.queries ?? config.queries)
    .map(({ term, location, hours, offset, resultsPerQuery }) => ({
      term, location, ...(hours ? { hours } : {}), ...(offset ? { offset } : {}),
      // --limit on the command line overrides every query's own limit.
      ...(resultsPerQuery && overrides.limit == null ? { results: resultsPerQuery } : {}),
    }));
  let runnerStderr = '';
  try {
    const environment = options.pythonExecutable
      ? { python: options.pythonExecutable, venvPath: resolve(options.venvPath ?? CODE_ROOT) }
      : await ensureLocalEnvironment(options);
    const runner = await runCommand(environment.python, [join(LINKEDIN_ROOT, 'search.py')], {
      cwd: LINKEDIN_ROOT,
      env: localRunnerEnvironment(environment.venvPath, {
        JOBSPY_HOURS_OLD: String(overrides.hoursOld ?? config.hoursOld),
        JOBSPY_RESULTS_PER_QUERY: String(overrides.limit ?? config.resultsPerQuery),
      }),
      input: JSON.stringify(queries),
      // search.py may wait up to 15 minutes retrying rate-limited requests, plus its pauses between queries.
      timeoutMs: options.timeoutMs ?? 30 * 60 * 1000,
    });
    runnerStderr = runner.stderr;
    if (runner.code === PARTIAL_EXIT) {
      const partial = runnerPartialStop(runner.stderr);
      process.stderr.write(`Aviso: LinkedIn cortó la búsqueda (${partial?.reason ?? 'error'}) después de ${partial?.completed ?? '?'} de ${partial?.queries ?? '?'} consultas; se guardan los resultados que alcanzó a entregar.\n`);
      return {
        jobs: parseResultJsonl(runner.stdout), completed: runnerCompletedQueries(runner.stderr),
        partial: runnerPartialQueries(runner.stderr), stopped: runnerStop(runner.stderr),
      };
    }
    if (runner.code !== 0) {
      const status = runnerHttpFailure(runner.stderr);
      const stop = runnerStop(runner.stderr);
      if (status === 429) {
        throw Object.assign(new Error('LinkedIn respondió HTTP 429; no se ingresaron resultados. Revisa los logs del run antes de reintentar.'),
          { retryLater: true, stopped: { index: stop?.index ?? 1, reason: 'rate_limited' } });
      }
      if (stop?.reason === 'network_error') {
        throw Object.assign(new Error('Se cortó la conexión con LinkedIn; no se ingresaron resultados.'), { retryLater: true, stopped: stop });
      }
      if (status != null) throw new Error('LinkedIn respondió HTTP ' + status + '; no se ingresaron resultados. Revisa los logs del run.');
      if (runnerJobspyError(runner.stderr)) throw new Error('JobSpy informó errores al consultar LinkedIn; no se ingresaron resultados. Revisa los logs del run.');
      throw new Error('JobSpy terminó con estado ' + runner.code + '; no se ingresaron resultados. Revisa los logs del run.');
    }
    return { jobs: parseResultJsonl(runner.stdout), completed: runnerCompletedQueries(runner.stderr), partial: [], stopped: null };
  } catch (error) {
    runnerStderr = error.stderr ?? runnerStderr;
    throw error;
  } finally {
    saveRunFiles(config.outputDir, runId, { runner: runnerStderr });
  }
}

function parseCliArgs(argv) {
  const args = { plan: false, resume: false, help: false, hours: null, limit: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--plan') args.plan = true;
    else if (arg === '--resume') args.resume = true;
    else if (arg === '--hours' || arg === '--limit') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${arg} necesita un valor`);
      if (arg === '--hours') args.hours = toPositiveInteger(next, '--hours', 720);
      else args.limit = toPositiveInteger(next, '--limit', 50);
      i += 1;
    } else throw new Error(`argumento desconocido: ${arg}`);
  }
  if (args.plan && args.resume) throw new Error('--plan y --resume no se pueden combinar');
  if (args.resume && (args.hours != null || args.limit != null)) throw new Error('--resume no acepta --hours ni --limit');
  return args;
}

function printHelp() {
  process.stdout.write([
    'Uso: node scan-linkedin.mjs [--plan | --resume] [--hours N] [--limit N]',
    '',
    '--plan        Muestra consultas y filtros sin uv ni escrituras.',
    '--resume      Procesa solo registros pendientes, sin red ni preparación de entorno.',
    '--hours N     Antigüedad máxima en horas. Cada consulta pide solo desde su última corrida completa.',
    '--limit N     Resultados máximos por consulta.',
    '--help        Muestra esta ayuda.',
    '',
  ].join('\n'));
}

function printPlan(config, args, plan) {
  const hoursOld = args.hours ?? config.hoursOld;
  const limit = args.limit ?? config.resultsPerQuery;
  process.stdout.write(`Consultas LinkedIn: ${config.queries.length}\n`);
  for (const query of plan.due) {
    const own = query.resultsPerQuery && args.limit == null ? `, hasta ${query.resultsPerQuery} resultados` : '';
    process.stdout.write(`- ${query.term} | ${query.location}: últimas ${query.hours} h${own}\n`);
  }
  for (const query of plan.waiting) {
    process.stdout.write(`- ${query.term} | ${query.location}: en espera (cada ${query.minIntervalHours} h, completada hace ${query.elapsedHours.toFixed(1)} h)\n`);
  }
  process.stdout.write(`hours_old: ${hoursOld} (máximo por consulta)\nresults_per_query: ${limit}\n`);
  process.stdout.write(`title_filter: ${config.titleFilterConfigured ? 'configurado' : 'sin filtro'}\n`);
  process.stdout.write(`location_filter: ${config.locationFilterConfigured ? 'configurado' : 'sin filtro'}\n`);
  process.stdout.write(`blacklist: ${config.blacklist.size} entradas\n`);
  process.stdout.write(`pipeline: ${config.pipelinePath}\nledger: ${config.ledgerPath}\n`);
}

async function main(argv = process.argv.slice(2), options = {}) {
  const args = parseCliArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.resume) {
    const paths = resolvePaths(options);
    const result = await reconcilePending(paths, options);
    process.stdout.write(`LinkedIn resume: ${result.queued} encoladas, ${result.alreadyKnown} ya conocidas, ${result.alreadyQueued} ya presentes.\n`);
    return 0;
  }
  const config = readSearchConfig(options);
  if (args.plan) {
    const plan = planQueries(config.queries, readQueryState(config.queryStatePath), { now: new Date(), maxHours: args.hours ?? config.hoursOld });
    printPlan(config, args, plan);
    return 0;
  }
  const summary = await runIncrementalScan(config, { hours: args.hours, limit: args.limit }, options);
  if (summary.busy) {
    process.stdout.write('LinkedIn scan: otra corrida sigue buscando; esta se omite.\n');
    return 0;
  }
  if (!summary.planned) {
    process.stdout.write(`LinkedIn scan: ninguna consulta toca en esta corrida (${summary.waiting} en espera).\n`);
    return 0;
  }
  const cut = summary.stopped ? ` LinkedIn cortó la búsqueda (${summary.stopped}); lo que falta se pide en la próxima pasada.` : '';
  process.stdout.write(`LinkedIn scan: ${summary.results} resultados, ${summary.queued} encoladas, ${summary.alreadyKnown} ya conocidas, ${summary.alreadyQueued} ya presentes (${summary.completed} de ${summary.planned} consultas, ${summary.waiting} en espera).${cut}\n`);
  return 0;
}

// One scheduled run: plan the due queries from the per-query memory, search,
// ingest, and only then remember what LinkedIn did with each query. A query that
// LinkedIn cut keeps its old timestamp, so the next run asks again for the same
// stretch, after the pages it already gave. A rate limit is not a failure of the
// run: it ends as `stopped`, and the queries left are due on the next run.
// Runs never overlap: a run that finds another one still searching ends as `busy`
// without a request, so two of them never double the pace LinkedIn sees.
export async function runIncrementalScan(config, overrides = {}, options = {}) {
  const statePath = config.queryStatePath ?? join(config.root, 'data/linkedin-query-state.json');
  let entered = false;
  try {
    return await withPipelineLock(statePath, () => {
      entered = true;
      return scanDueQueries(config, statePath, overrides, options);
    }, { timeoutMs: 2000, maxWaitMs: 2000 });
  } catch (error) {
    if (entered || !(error instanceof LockTimeoutError)) throw error;
    return { planned: 0, completed: 0, waiting: 0, results: 0, busy: true };
  }
}

async function scanDueQueries(config, statePath, { hours, limit } = {}, options = {}) {
  const startedAt = options.now?.() ?? new Date();
  const plan = planQueries(config.queries, readQueryState(statePath), { now: startedAt, maxHours: hours ?? config.hoursOld });
  if (!plan.due.length) return { planned: 0, completed: 0, waiting: plan.waiting.length, results: 0 };
  let scan;
  try {
    scan = await (options.scanLocally ?? scanLocally)(config, { queries: plan.due, hoursOld: hours, limit }, options);
  } catch (error) {
    if (!error?.retryLater) throw error;
    scan = { jobs: [], completed: [], partial: [], stopped: error.stopped ?? { index: 1, reason: 'rate_limited' } };
  }
  const { jobs, completed } = scan;
  const result = await ingestJobs(jobs, { ...options, config });
  recordScanOutcome(statePath, config.queries, plan.due, scan, startedAt);
  return {
    planned: plan.due.length, completed: completed.length, waiting: plan.waiting.length, results: jobs.length,
    stopped: scan.stopped?.reason ?? null, ...result,
  };
}

function resolvePaths(options = {}) {
  const env = options.env ?? process.env;
  const root = resolve(options.root ?? getCareerOpsRoot());
  return {
    root,
    profilePath: anchoredPath(root, options.profilePath ?? env.CAREER_OPS_PROFILE, 'config/profile.yml'),
    portalsPath: anchoredPath(root, options.portalsPath ?? env.CAREER_OPS_PORTALS, 'portals.yml'),
    pipelinePath: anchoredPath(root, options.pipelinePath ?? env.CAREER_OPS_PIPELINE, 'data/pipeline.md'),
    trackerPath: resolveTracker(root, env),
    scanHistoryPath: anchoredPath(root, options.scanHistoryPath ?? env.CAREER_OPS_SCAN_HISTORY, 'data/scan-history.tsv'),
    ledgerPath: resolve(root, options.ledgerPath ?? 'data/linkedin-jobs.jsonl'),
    queryStatePath: resolve(root, options.queryStatePath ?? 'data/linkedin-query-state.json'),
    outputDir: resolve(root, options.outputDir ?? 'output/linkedin-scan'),
  };
}

if (isMainModule(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = error.exitCode ?? 1;
  });
}
