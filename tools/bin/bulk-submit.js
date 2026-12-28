#!/usr/bin/env node
/**
 * Bulk-submit exported translation files directly from a maintainer checkout,
 * without opening a pull request.
 *
 *   node tools/bin/bulk-submit.js <dir-or-file...> [--push] [--no-watch]
 *   node tools/bin/bulk-submit.js <dir-or-file...> --push --timeout 600
 *
 * Input files must be named <lang>.<namespace>.json, e.g. tr.extension.json.
 * A directory is scanned non-recursively for files matching that pattern.
 *
 * Without --push the script only prints the validated plan and writes nothing.
 * With --push it syncs main, writes immutable submission files, commits them
 * and pushes straight to origin/main. The existing "Process translation
 * submissions" workflow consumes them, updates locales/.meta.json and
 * refreshes runtime/manifest.json. By default the script then waits for CI to
 * apply the batch and verifies every submitted value on origin/main.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  NAMESPACES, SOURCE_LANG, LANG_RE, RESERVED_SUBMISSION_DIRS,
  SUBMISSIONS_DIR, LOCALES_DIR,
} from '../lib/constants.js';
import { teHashSource, teHashTarget } from '../lib/hash.js';
import { validateSubmission } from '../lib/submission.js';
import { teValidateKey } from '../lib/qa.js';
import { readLanguages } from '../lib/languages.js';
import { readLocalSource } from '../lib/source.js';
import { resolveWithin, readJsonIfExists } from '../lib/fsutil.js';
import { isPlainObject } from '../lib/util.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NS_PATTERN = [...NAMESPACES].join('|');
const FILE_RE = new RegExp(`^([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)\\.(${NS_PATTERN})\\.json$`);
const POLL_MS = 5000;
const MAX_PRINTED_ERRORS = 20;

function usage(code = 0) {
  const text = [
    'Usage: node tools/bin/bulk-submit.js <dir-or-file...> [options]',
    '',
    'Input files: <lang>.<namespace>.json (e.g. tr.extension.json)',
    '',
    'Options:',
    '  --push             Write submissions, commit and push directly to main',
    '  --dry-run          Only print the plan (default)',
    '  --no-watch         Do not wait for CI to apply the pushed batch',
    '  --timeout <sec>    Max seconds to wait for CI when watching (default 300)',
    '  --verbose          Print every QA warning instead of summary counts',
    '  --help             Show this help',
  ].join('\n');
  console.log(text);
  process.exit(code);
}

function parseArgs(argv) {
  const options = { push: false, watch: true, timeoutSec: 300, verbose: false, inputs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--push') options.push = true;
    else if (arg === '--dry-run') options.push = false;
    else if (arg === '--no-watch') options.watch = false;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--help' || arg === '-h') usage(0);
    else if (arg === '--timeout') {
      const raw = argv[++i];
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) fail('--timeout expects a positive number of seconds');
      options.timeoutSec = value;
    } else if (arg.startsWith('-')) fail(`Unknown option: ${arg}`);
    else options.inputs.push(arg);
  }
  if (!options.inputs.length) usage(1);
  return options;
}

function fail(message) {
  const error = new Error(message);
  error.userFacing = true;
  throw error;
}

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message).trim();
    fail(`git ${args.join(' ')} failed${detail ? `:\n${detail}` : ''}`);
  }
}

function gitTry(args) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, stdout };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout || '').trim(), stderr: String(error.stderr || error.message).trim() };
  }
}

async function collectInputFiles(inputs) {
  const files = new Map();
  for (const input of inputs) {
    const abs = path.resolve(input);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat) fail(`Input not found: ${input}`);
    if (stat.isDirectory()) {
      const names = (await fsp.readdir(abs)).filter((name) => name.endsWith('.json')).sort();
      for (const name of names) {
        const full = path.join(abs, name);
        if (!FILE_RE.test(name)) {
          console.warn(`Skipping unrecognized file name: ${name}`);
          continue;
        }
        files.set(full, name);
      }
    } else {
      const name = path.basename(abs);
      if (!FILE_RE.test(name)) {
        fail(`Input file must be named <lang>.<namespace>.json (${NAMESPACES.join('|')}): ${input}`);
      }
      files.set(abs, name);
    }
  }
  if (!files.size) fail('No translation files found');
  return files;
}

function formatWarnings(entry, verbose) {
  const counts = new Map();
  for (const warning of entry.warnings) {
    counts.set(warning.code, (counts.get(warning.code) || 0) + 1);
  }
  const summary = [...counts.entries()].map(([code, count]) => `${code} x${count}`).join(', ');
  if (!summary) return [];
  const lines = [`  warnings: ${summary}`];
  if (verbose) {
    for (const warning of entry.warnings) lines.push(`    - ${warning.key}: ${warning.code}`);
  }
  return lines;
}

async function buildPlan(inputFiles, options) {
  const sourceState = await readLocalSource(root);
  const langs = await readLanguages(root);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const seenPairs = new Set();
  const entries = [];
  const problems = [];

  for (const [file, name] of inputFiles) {
    const match = FILE_RE.exec(name);
    const rawLang = match[1];
    const lang = rawLang.toLowerCase();
    const ns = match[2];

    if (!LANG_RE.test(lang)) {
      problems.push(`${name}: invalid language code ${rawLang}`);
      continue;
    }
    if (lang === SOURCE_LANG) {
      console.log(`Skipping source language file: ${name}`);
      continue;
    }
    if (RESERVED_SUBMISSION_DIRS.has(lang)) {
      problems.push(`${name}: reserved language directory ${lang}`);
      continue;
    }
    if (seenPairs.has(`${lang}/${ns}`)) {
      problems.push(`${name}: duplicate input for ${lang}/${ns}`);
      continue;
    }
    seenPairs.add(`${lang}/${ns}`);

    let desired;
    try {
      desired = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (error) {
      problems.push(`${name}: invalid JSON: ${error.message}`);
      continue;
    }
    if (!isPlainObject(desired)) {
      problems.push(`${name}: expected a JSON object of string translations`);
      continue;
    }
    const nsSource = sourceState.source[ns] || {};
    const targetFile = `${LOCALES_DIR}/${lang}/${ns}.json`;
    const target = (await readJsonIfExists(path.join(root, targetFile))) || {};

    const changes = {};
    const warnings = [];
    const unknownKeys = [];
    const emptyKeys = [];
    let missingSourceKeys = 0;

    for (const [key, value] of Object.entries(desired)) {
      if (!(key in nsSource)) {
        unknownKeys.push(key);
        continue;
      }
      if (typeof value !== 'string') {
        problems.push(`${name}: ${key}: value must be a string`);
        continue;
      }
      if ((key in target ? target[key] : '') === value) continue;
      if (value.trim() === '') {
        emptyKeys.push(key);
        continue;
      }
      const verdict = teValidateKey({ key, source: nsSource[key], value });
      if (verdict.errors.length) {
        for (const item of verdict.errors) problems.push(`${name}: ${key}: ${item.code}: ${item.message}`);
        continue;
      }
      for (const item of verdict.warnings) warnings.push({ key, code: item.code });
      changes[key] = {
        value,
        baseTargetHash: teHashTarget(key in target ? target[key] : '', key),
        sourceHash: teHashSource(nsSource[key], key),
      };
    }
    missingSourceKeys = Object.keys(nsSource).filter((key) => !(key in desired)).length;

    const entry = {
      file, name, lang, ns, targetFile, changes, warnings,
      unknownKeys, emptyKeys, missingSourceKeys, payload: null,
    };
    entries.push(entry);

    if (Object.keys(changes).length) {
      const id = `${lang}-${ns}-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
      const payload = {
        schemaVersion: 1,
        id,
        lang,
        ns,
        baseCommit,
        source: { commit: sourceState.commit },
        changes,
      };
      const validation = validateSubmission(payload, { langs, namespaces: NAMESPACES });
      if (!validation.ok) {
        problems.push(`${name}: ${validation.errors.join('; ')}`);
        continue;
      }
      entry.payload = payload;
      entry.id = id;
      entry.relPath = `${SUBMISSIONS_DIR}/${lang}/${id}.json`;
    }
  }

  if (problems.length) {
    console.error(`Validation failed with ${problems.length} error(s):`);
    for (const problem of problems.slice(0, MAX_PRINTED_ERRORS)) console.error(`  - ${problem}`);
    if (problems.length > MAX_PRINTED_ERRORS) console.error(`  ... and ${problems.length - MAX_PRINTED_ERRORS} more`);
    fail('No submissions were written.');
  }
  return entries;
}

function printPlan(entries, options) {
  let totalKeys = 0;
  let totalSubmissions = 0;
  for (const entry of entries) {
    const changed = Object.keys(entry.changes).length;
    totalKeys += changed;
    if (changed) totalSubmissions += 1;
    const notes = [];
    if (entry.unknownKeys.length) notes.push(`${entry.unknownKeys.length} unknown key(s) skipped`);
    if (entry.emptyKeys.length) notes.push(`${entry.emptyKeys.length} empty value(s) skipped`);
    if (entry.missingSourceKeys) notes.push(`${entry.missingSourceKeys} source key(s) not present in file (left untouched)`);
    const suffix = notes.length ? ` (${notes.join('; ')})` : '';
    if (!changed) {
      console.log(`${entry.lang}/${entry.ns}: no changes${suffix}`);
      continue;
    }
    console.log(`${entry.lang}/${entry.ns}: ${changed} changed key(s)${suffix}`);
    for (const line of formatWarnings(entry, options.verbose)) console.log(line);
  }
  console.log(`Total: ${totalSubmissions} submission(s), ${totalKeys} changed key(s)`);
  return { totalSubmissions, totalKeys };
}

async function syncMain() {
  const status = git(['status', '--porcelain']);
  if (status) {
    const preview = status.split('\n').slice(0, 10).join('\n');
    fail(`Working tree must be clean before pushing submissions:\n${preview}`);
  }
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') fail(`Switch to main before using --push (current branch: ${branch})`);
  git(['fetch', 'origin', 'main']);
  const head = git(['rev-parse', 'HEAD']);
  const remote = git(['rev-parse', 'origin/main']);
  if (head !== remote) {
    const merge = gitTry(['merge', '--ff-only', 'origin/main']);
    if (!merge.ok) fail('Local main has diverged from origin/main; reconcile it manually and retry.');
    console.log('Fast-forwarded main to origin/main.');
  }
}

async function pushPlan(entries) {
  const submissions = entries.filter((entry) => entry.payload);
  if (!submissions.length) {
    console.log('Nothing to submit.');
    return 0;
  }
  const written = [];
  for (const entry of submissions) {
    const full = resolveWithin(root, entry.relPath);
    const exists = await fsp.access(full).then(() => true, () => false);
    if (exists) fail(`Submission already exists: ${entry.relPath}`);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, `${JSON.stringify(entry.payload, null, 2)}\n`, 'utf8');
    written.push(entry.relPath);
  }
  git(['add', '--', ...written]);
  const message = `locale(submission): bulk ${submissions.map((entry) => `${entry.lang}/${entry.ns}`).join(', ')}`;
  git(['commit', '-m', message]);
  const commit = git(['rev-parse', 'HEAD']);
  git(['push', 'origin', 'HEAD:main']);
  console.log(`Pushed ${written.length} submission(s) in ${commit.slice(0, 7)}.`);
  return { submissions, commit };
}

async function verifyApplied(entries) {
  const failures = [];
  for (const entry of entries) {
    const shown = gitTry(['show', `origin/main:${entry.targetFile}`]);
    if (!shown.ok) {
      failures.push(`${entry.lang}/${entry.ns}: target file missing on origin/main`);
      continue;
    }
    let target;
    try {
      target = JSON.parse(shown.stdout);
    } catch (error) {
      failures.push(`${entry.lang}/${entry.ns}: cannot parse target file: ${error.message}`);
      continue;
    }
    const mismatched = Object.entries(entry.changes)
      .filter(([key, change]) => target[key] !== change.value)
      .map(([key]) => key);
    if (mismatched.length) {
      const preview = mismatched.slice(0, 5).map((key) => `${key}`);
      failures.push(`${entry.lang}/${entry.ns}: ${mismatched.length} value(s) not applied (${preview.join(', ')}${mismatched.length > 5 ? ', ...' : ''})`);
    }
  }
  return failures;
}

async function watchApplied(entries, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  console.log(`Waiting for CI to apply ${entries.length} submission(s) (timeout ${timeoutSec}s)...`);
  let lastPending = null;
  while (Date.now() < deadline) {
    const fetched = gitTry(['fetch', 'origin', 'main']);
    if (!fetched.ok) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      continue;
    }
    const pending = entries.filter((entry) => gitTry(['cat-file', '-e', `origin/main:${entry.relPath}`]).ok);
    if (pending.length !== lastPending) {
      console.log(`Pending: ${pending.length}/${entries.length}`);
      lastPending = pending.length;
    }
    if (!pending.length) {
      const failures = await verifyApplied(entries);
      if (failures.length) {
        console.error('CI consumed the submissions but some values were not applied:');
        for (const failure of failures) console.error(`  - ${failure}`);
        return 1;
      }
      const sync = gitTry(['merge', '--ff-only', 'origin/main']);
      if (sync.ok) console.log('Local main updated to the applied state.');
      else console.log('Applied on origin/main. Run `git pull --ff-only` to update your checkout.');
      console.log(`Done: ${entries.length} submission(s) applied and verified.`);
      return 0;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  console.error(`Timed out after ${timeoutSec}s waiting for CI. The push succeeded; check the Actions tab and run \`git pull --ff-only\` later.`);
  return 1;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const inputFiles = await collectInputFiles(options.inputs);

  if (options.push) await syncMain();

  const entries = await buildPlan(inputFiles, options);
  const { totalSubmissions } = printPlan(entries, options);

  if (!options.push) {
    console.log('Dry run: nothing written. Re-run with --push to submit directly to main.');
    return 0;
  }
  const pushed = await pushPlan(entries);
  if (!pushed || totalSubmissions === 0) return 0;
  if (!options.watch) {
    console.log('Submission workflow will apply the batch on main.');
    return 0;
  }
  return watchApplied(pushed.submissions, options.timeoutSec);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.userFacing ? `Error: ${error.message}` : error.stack || error.message);
  process.exitCode = 1;
}
