import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const SHUTDOWN_GRACE_MS = 2_000;

export function testEnvironment() {
  const names = [
    'PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP',
    'SystemRoot', 'ComSpec', 'PATHEXT', 'SHELL', 'TERM',
    'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ',
    'BASE_URL', 'ENV', 'MOCK_API_PORT',
  ];
  return Object.fromEntries([
    ...names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]),
    ['CI', 'true'],
  ]);
}

function runPlaywright(cli, { cwd, seed, timeoutMs, reportPath, outputDir }) {
  return new Promise((resolve) => {
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(process.execPath, [
      cli, 'test', '--reporter=json', '--retries=0', '--repeat-each=1',
      '--workers=1', '--output', outputDir,
    ], {
      cwd,
      detached: useProcessGroup,
      stdio: 'ignore',
      env: {
        ...testEnvironment(),
        FLAKY_AGENT_SEED: String(seed),
        PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
      },
    });

    let timedOut = false;
    let shutdownTimer;
    const timer = setTimeout(() => {
      if (!child.pid) return;
      timedOut = true;
      // Playwright stops its own web servers and browsers when interrupted.
      child.kill('SIGINT');
      shutdownTimer = setTimeout(() => {
        try {
          if (useProcessGroup) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') child.kill('SIGKILL');
        }
      }, SHUTDOWN_GRACE_MS);
    }, timeoutMs);

    child.once('error', () => {
      clearTimeout(timer);
      clearTimeout(shutdownTimer);
      resolve('Could not start the Playwright process.');
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(shutdownTimer);
      if (timedOut) resolve(`Playwright exceeded the ${timeoutMs} ms suite timeout.`);
      else if (code !== 0 && code !== 1) resolve('Playwright exited unexpectedly.');
      else resolve(null);
    });
  });
}

function repoRelativePath(cwd, rootDir, file) {
  if (typeof file !== 'string' || file.length === 0) return null;
  const relative = path.relative(cwd, path.resolve(rootDir, file));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative.split(path.sep).join('/');
}

function specFailureLine(cwd, rootDir, file, location, stack) {
  if (repoRelativePath(cwd, rootDir, location?.file) === file) return location.line;
  if (!stack) return null;

  const absoluteFile = path.join(cwd, file);
  const paths = [absoluteFile, pathToFileURL(absoluteFile).href];
  for (const line of stack.split('\n')) {
    const frame = line.trim();
    if (!frame.startsWith('at ')) continue;
    const coordinates = /:(\d+):\d+\)?$/u.exec(frame);
    if (!coordinates) continue;
    const frameFile = frame.slice(0, coordinates.index);
    if (paths.some((name) => frameFile === `at ${name}` || frameFile === `at async ${name}` || frameFile.endsWith(`(${name}`))) {
      return Number(coordinates[1]);
    }
  }
  return null;
}

function observationsFromReport(cwd, report) {
  const observations = [];
  const rootDir = path.resolve(cwd, report.config?.rootDir ?? '.');

  function visit(suite, parentTitles) {
    const titles = suite.title ? [...parentTitles, suite.title] : parentTitles;
    for (const spec of suite.specs ?? []) {
      const file = repoRelativePath(cwd, rootDir, spec.file);
      if (!file) continue;
      const testTitles = [...titles, spec.title];
      for (const test of spec.tests ?? []) {
        const [result] = test.results ?? [];
        if (!result || test.expectedStatus !== 'passed') continue;
        const passed = result.status === 'passed';
        const failed = result.status === 'failed' || result.status === 'timedOut';
        if (!passed && !failed) continue;

        const error = failed ? result.error ?? result.errors?.[0] : null;
        const line = failed
          ? specFailureLine(cwd, rootDir, file, result.errorLocation ?? error?.location, error?.stack)
          : spec.line;
        const project = test.projectName ?? '';
        observations.push({
          id: JSON.stringify([file, test.projectId ?? project, testTitles]),
          file,
          title: testTitles.join(' › '),
          project,
          status: passed ? 'pass' : 'fail',
          message: stripVTControlCharacters(error?.message ?? '').slice(0, 1200),
          line,
        });
      }
    }
    for (const child of suite.suites ?? []) visit(child, titles);
  }

  for (const suite of report.suites) visit({ ...suite, title: '' }, []);
  return observations;
}

export async function runSuite({ cwd, seed, timeoutMs }) {
  cwd = path.resolve(cwd);
  let cli;
  try {
    cli = createRequire(path.join(cwd, 'package.json')).resolve('@playwright/test/cli');
  } catch {
    return { observations: [], error: 'Local Playwright CLI unavailable. Install repository dependencies first.' };
  }

  const scratch = await mkdtemp(path.join(tmpdir(), 'flaky-agent-playwright-'));
  const reportPath = path.join(scratch, 'report.json');
  const outputDir = path.join(scratch, 'test-output');
  try {
    const error = await runPlaywright(cli, { cwd, seed, timeoutMs, reportPath, outputDir });
    if (error) return { observations: [], error };

    try {
      if ((await stat(reportPath)).size > MAX_REPORT_BYTES) {
        return { observations: [], error: 'Playwright JSON report exceeded 32 MiB.' };
      }
      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      if (!Array.isArray(report.suites) || !Array.isArray(report.errors)) {
        return { observations: [], error: 'Playwright JSON report did not contain suite results.' };
      }
      if (report.errors.length > 0) {
        return { observations: [], error: 'Playwright reported an error outside individual tests.' };
      }
      return { observations: observationsFromReport(cwd, report), error: null };
    } catch {
      return { observations: [], error: 'Playwright did not produce a readable JSON report.' };
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
