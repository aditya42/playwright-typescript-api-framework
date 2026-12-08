import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readHistory } from './history.mjs';
import { runSuite, testEnvironment } from './playwright.mjs';
import { proposeFixes } from './strategies.mjs';

const seeds = [101, 307, 73, 480, 901, 276];
const timeoutMs = 60_000;
const minimumFailuresForPatch = 2;
const candidateLimit = 2;
const specPath = /^tests\/(?:[\w.-]+\/)*[\w.-]+\.spec\.ts$/;
const cwd = realpathSync(process.cwd());
const out = process.env.FLAKY_AGENT_OUT ?? mkdtempSync(path.join(tmpdir(), 'flaky-agent-'));

function git(...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed.`);
  return result.stdout;
}

function inline(value) {
  const text = String(value).replace(/[\p{C}\s]+/gu, ' ').slice(0, 300);
  return `<code>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '&#124;')}</code>`;
}

function failureAdvice(failures) {
  const message = failures.map((failure) => failure.message).join('\n');
  if (/ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|\breceived:\s*50[234]\b/i.test(message)) {
    return 'Check service health, DNS and dependency availability. Use the bundled mock or a dedicated test service for repeatable assertions.';
  }
  if (/expected:\s*20[014]\b[\s\S]*?received:\s*(404|409)\b/i.test(message)) {
    return 'Inspect test data isolation and read-after-write visibility. Use a unique fixture per test and poll a read only where the API promises eventual consistency.';
  }
  if (/timeout|timed out/i.test(message)) {
    return 'Check the readiness signal for the operation. Wait on observable state or a specific response and review setup and cleanup for shared state.';
  }
  if (/\b(isVisible|isEnabled|isChecked|\.count)\(/.test(message)) {
    return 'Use the corresponding Playwright web-first locator assertion so the condition is evaluated until the expected state is present.';
  }
  return 'Compare the failing run with a passing run. Check fixture isolation, order dependencies, and reliance on wall-clock time or random values.';
}

function summarize(rounds) {
  const tests = new Map();
  for (const round of rounds) {
    if (round.error) continue;
    for (const observation of round.observations) {
      const test = tests.get(observation.id) ?? { ...observation, passes: 0, failures: [] };
      if (observation.status === 'pass') test.passes += 1;
      else test.failures.push(observation);
      tests.set(test.id, test);
    }
  }
  return tests;
}

function fingerprint(test) {
  return createHash('sha256').update(test.id).digest('hex').slice(0, 16);
}

function suggestedPatches(flakes, feedback, suppressed) {
  const candidates = [];
  for (const test of flakes) {
    if (suppressed.has(fingerprint(test)) || test.failures.length < minimumFailuresForPatch || !specPath.test(test.file)) continue;
    const file = path.join(cwd, test.file);
    if (!git('ls-files', '-z', '--', test.file) || realpathSync(file) !== file) continue;
    const source = readFileSync(file, 'utf8');
    const seen = new Set();
    for (const failure of test.failures) {
      if (!Number.isSafeInteger(failure.line)) continue;
      for (const patch of proposeFixes(source, { cwd, file: test.file, line: failure.line, message: failure.message })) {
        if (patch.source === source || seen.has(patch.source)) continue;
        seen.add(patch.source);
        candidates.push({
          ...patch,
          test,
          original: source,
          file,
          weight: feedback.get(patch.strategy)?.weight ?? 0.5,
        });
      }
    }
  }
  return candidates.sort((a, b) => b.weight - a.weight || b.test.failures.length - a.test.failures.length);
}

function check(name) {
  const result = spawnSync('npm', ['run', name], {
    cwd,
    env: testEnvironment(),
    stdio: 'ignore',
    timeout: timeoutMs,
  });
  return result.status === 0;
}

async function validate(candidate, expectedIds) {
  writeFileSync(candidate.file, candidate.source);
  try {
    for (const name of ['typecheck', 'lint']) {
      if (!check(name)) return { reason: `The ${name} check failed.` };
    }
    for (const seed of seeds) {
      const round = await runSuite({ cwd, seed, timeoutMs });
      if (round.error) return { reason: round.error };
      const observed = new Set(round.observations.map((observation) => observation.id));
      if (observed.size !== expectedIds.size || [...expectedIds].some((id) => !observed.has(id))) {
        return { reason: 'The set of tests that executed changed.' };
      }
      if (round.observations.some((observation) => observation.status !== 'pass')) {
        return { reason: 'A test failed in the patched suite.' };
      }
    }
    const changed = git('diff', '--name-only', '-z', 'HEAD');
    if (changed !== `${candidate.test.file}\0` || readFileSync(candidate.file, 'utf8') !== candidate.source) {
      return { reason: 'Validation changed tracked files beyond the proposed edit.' };
    }
    git('diff', '--check', 'HEAD', '--', candidate.test.file);
    return { patch: git('diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', candidate.test.file) };
  } finally {
    writeFileSync(candidate.file, candidate.original);
  }
}

function runLink() {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = process.env;
  if (/^[\w.-]+\/[\w.-]+$/.test(repo) && /^\d+$/.test(run)) {
    return `\n\n[Detection and validation run](https://github.com/${repo}/actions/runs/${run})`;
  }
  return '';
}

function saveProposal(candidate, patch, baseSha) {
  const { test, strategy, explanation } = candidate;
  const title = `Stabilize Playwright test in ${path.basename(test.file)}`;
  const body = [
    `**Test** ${inline(test.title)} in ${inline(test.file)} (${inline(test.project)})`,
    `**Probable fix** ${explanation}`,
    `**Baseline** ${test.passes} passed and ${test.failures.length} failed across ${seeds.length} full-suite runs at ${inline(baseSha)}. Playwright retries were disabled.`,
    `**Validation** The full suite passed ${seeds.length}/${seeds.length} times after the edit with the same tests and settings. TypeScript and ESLint passed.`,
    'The repeated passes provide evidence for review. A rare failure could still recur.',
  ].join('\n\n') + runLink();
  writeFileSync(path.join(out, 'fix.patch'), patch);
  writeFileSync(path.join(out, 'proposal.json'), JSON.stringify({
    version: 1, baseSha, fingerprint: fingerprint(test), file: test.file, strategy, title, body,
  }, null, 2));
}

async function main() {
  mkdirSync(out, { recursive: true });
  for (const file of ['fix.patch', 'proposal.json']) rmSync(path.join(out, file), { force: true });
  if (git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('Use a checkout with clean tracked files for flaky test detection.');
  }
  const baseSha = git('rev-parse', 'HEAD').trim();
  const report = ['# Playwright flaky test report', '', `Commit ${inline(baseSha)}`, ''];
  const { feedback, suppressed } = readHistory(process.env.FLAKY_AGENT_HISTORY, {
    repo: process.env.GITHUB_REPOSITORY,
    base: process.env.FLAKY_AGENT_BASE ?? process.env.GITHUB_REF_NAME,
    baseSha,
  });
  const rounds = [];
  for (const seed of seeds) rounds.push(await runSuite({ cwd, seed, timeoutMs }));
  const tests = summarize(rounds);
  const flakes = [...tests.values()].filter((test) => test.passes && test.failures.length);
  const inEveryRound = [...tests.values()].every((test) => test.passes + test.failures.length === seeds.length);
  const errors = rounds.filter((round) => round.error);
  const passing = [...tests.values()].filter((test) => test.passes && !test.failures.length).length;
  const failing = tests.size - passing - flakes.length;
  report.push(`${seeds.length - errors.length}/${seeds.length} runs produced results. ${passing} test/project pairs only passed, ${failing} only failed, and ${flakes.length} both passed and failed.`, '');
  if (errors.length) report.push(...[...new Set(errors.map((round) => round.error))].map((error) => `- ${error}`), '');
  if (flakes.length) {
    report.push('## Confirmed flaky tests', '');
    for (const test of flakes.slice(0, 50)) {
      const location = `${test.file}${Number.isSafeInteger(test.failures[0].line) ? `:${test.failures[0].line}` : ''}`;
      report.push(`- ${inline(test.title)} (${inline(test.project)}, ${inline(location)}) · ${test.passes} passed, ${test.failures.length} failed. ${failureAdvice(test.failures)}`);
    }
    if (flakes.length > 50) report.push(`- ${flakes.length - 50} more flaky tests detected.`);
    report.push('');
  }
  report.push('## Fix proposals', '');
  if (!inEveryRound || errors.length || !tests.size) {
    report.push('Validation requires a complete baseline with the same executed test set in each run.');
  } else if (!flakes.length) {
    report.push('The runs did not produce a mixed result for any test.');
  } else {
    const candidates = suggestedPatches(flakes, feedback, suppressed);
    for (const candidate of candidates.slice(0, candidateLimit)) {
      const result = await validate(candidate, new Set(tests.keys()));
      const label = `${inline(candidate.strategy)} for ${inline(candidate.test.title)}`;
      if (!result.patch) {
        report.push(`- ${label} was rejected. ${result.reason}`);
        continue;
      }
      saveProposal(candidate, result.patch, baseSha);
      report.push(`- Validated ${label}. ${candidate.explanation}`);
      break;
    }
    const alreadyProposed = flakes.filter((test) => suppressed.has(fingerprint(test))).length;
    if (alreadyProposed) report.push(`${alreadyProposed} flaky test(s) already have an open PR or a PR for this commit.`);
    if (!candidates.length && alreadyProposed < flakes.length) {
      report.push('A patch requires at least two failures and a supported source change at the observed assertion. See the diagnoses above.');
    }
  }
  report.push('', '## Strategy feedback', '');
  if (feedback.size) {
    for (const [strategy, history] of feedback) {
      report.push(`- ${inline(strategy)} · ${history.merged} merged, ${history.closed} closed without merging, ranking score ${history.weight.toFixed(2)}.`);
    }
  } else {
    report.push('Each strategy starts with a ranking score of 0.50 until PR outcomes are available.');
  }
  writeFileSync(path.join(out, 'report.md'), `${report.join('\n')}\n`);
  console.log(`Analyzed ${tests.size} test/project pairs over ${seeds.length} runs. Found ${flakes.length} flaky. Report saved to ${out}.`);
  if (errors.length || !tests.size) process.exitCode = 1;
}

await main();
