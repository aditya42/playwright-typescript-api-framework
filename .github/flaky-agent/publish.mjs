import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const testPath = /^tests\/(?:[\w.-]+\/)*[\w.-]+\.spec\.ts$/;
const fingerprintPattern = /^[a-f0-9]{16}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const strategyPattern = /^[a-z0-9_-]{1,80}$/;

function command(program, args) {
  try {
    return execFileSync(program, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (error) {
    throw new Error(`${program} failed. ${error.stderr?.trim() || error.message}`);
  }
}

function git(...args) {
  return command('git', args);
}

function remoteGit(...args) {
  return git('-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args);
}

function remoteHead(ref) {
  const line = remoteGit('ls-remote', '--heads', 'origin', ref);
  if (!line) return null;
  const [sha, actualRef] = line.split('\t');
  if (!shaPattern.test(sha) || actualRef !== ref) throw new Error(`Unexpected ref for ${ref}.`);
  return sha;
}

function readProposal(folder) {
  const file = join(folder, 'proposal.json');
  if (statSync(file).size > 64_000) throw new Error('The proposal exceeds the size limit.');
  const proposal = JSON.parse(readFileSync(file, 'utf8'));
  if (!proposal || proposal.version !== 1 ||
      typeof proposal.baseSha !== 'string' || !shaPattern.test(proposal.baseSha) ||
      typeof proposal.fingerprint !== 'string' || !fingerprintPattern.test(proposal.fingerprint) ||
      typeof proposal.strategy !== 'string' || !strategyPattern.test(proposal.strategy) ||
      typeof proposal.file !== 'string' || !testPath.test(proposal.file) ||
      proposal.file.split('/').some((part) => part === '.' || part === '..') ||
      typeof proposal.title !== 'string' || !proposal.title.trim() ||
      proposal.title.length > 120 || /[\r\n\u0000-\u001f]/u.test(proposal.title) ||
      typeof proposal.body !== 'string' || !proposal.body.trim() ||
      proposal.body.length > 24_000 || proposal.body.includes('<!-- flaky-agent:')) {
    throw new Error('Invalid flaky test proposal.');
  }
  return proposal;
}

function applyTestPatch(patch, file) {
  if (statSync(patch).size > 64_000) throw new Error('The patch exceeds the size limit.');
  const stats = git('apply', '--numstat', '-z', '--', patch).split('\0');
  if (stats.length !== 2 || stats[1] !== '') throw new Error('The patch must change one file.');
  const fields = stats[0].split('\t');
  const [added, deleted, changedFile] = fields;
  if (fields.length !== 3 || changedFile !== file || !/^\d+$/.test(added) || !/^\d+$/.test(deleted)) {
    throw new Error('The patch must edit the proposed test file as text.');
  }

  const originalMode = git('ls-files', '--stage', '--', file).split(' ', 1)[0];
  if (originalMode !== '100644') throw new Error('The test file must be a tracked regular file.');
  git('apply', '--check', '--index', '--', patch);
  git('apply', '--index', '--', patch);
  if (git('diff', '--cached', '--name-status') !== `M\t${file}` ||
      git('ls-files', '--stage', '--', file).split(' ', 1)[0] !== originalMode) {
    throw new Error('The staged change must preserve the test file and its mode.');
  }
  git('diff', '--cached', '--check');
  return git('write-tree');
}

function matchingPullRequest(repo, branch, base, fingerprint) {
  const [owner] = repo.split('/');
  const endpoint = `repos/${repo}/pulls`;
  const result = command('gh', ['api', '--method', 'GET', endpoint,
    '-f', 'state=all', '-f', `head=${owner}:${branch}`, '-f', `base=${base}`]);
  const exact = JSON.parse(result)[0];
  if (exact) return exact.html_url;

  const branchPattern = `^flaky-agent/${fingerprint}-[a-f0-9]{12}$`;
  const filter = `.[] | select(.head.repo.full_name == .base.repo.full_name and (.head.ref | test("${branchPattern}"))) | .html_url`;
  const open = command('gh', ['api', '--paginate', '--method', 'GET', endpoint,
    '-f', 'state=open', '-f', `base=${base}`, '-F', 'per_page=100', '--jq', filter]);
  return open.split('\n', 1)[0];
}

function ensureBranch(branchRef, proposal, tree) {
  if (remoteHead(branchRef)) {
    remoteGit('fetch', '--no-tags', 'origin', branchRef);
    const headers = git('cat-file', 'commit', 'FETCH_HEAD').split('\n\n', 1)[0].split('\n');
    const parents = headers.filter((line) => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${proposal.baseSha}` ||
        !headers.includes(`tree ${tree}`)) {
      throw new Error(`Existing ${branchRef} differs from the validated proposal. Review that branch before retrying.`);
    }
    return;
  }

  git('-c', 'user.name=github-actions[bot]',
    '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    'commit', '-m', proposal.title);
  remoteGit('-c', 'core.hooksPath=/dev/null', 'push', `--force-with-lease=${branchRef}:`,
    'origin', `HEAD:${branchRef}`);
}

function publish() {
  const { FLAKY_AGENT_OUT: folder, FLAKY_AGENT_BASE: base, GITHUB_REPOSITORY: repo,
    GITHUB_SHA: workflowSha, GH_TOKEN: token } = process.env;
  if (!folder || !base || !token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('The GitHub publishing environment is incomplete.');
  }
  process.env.GIT_TERMINAL_PROMPT = '0';
  const baseRef = `refs/heads/${base}`;
  git('check-ref-format', baseRef);
  const proposal = readProposal(folder);
  if (proposal.baseSha !== workflowSha || git('rev-parse', 'HEAD') !== proposal.baseSha ||
      git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('The checkout must match the tested workflow commit and have a clean index.');
  }

  const branch = `flaky-agent/${proposal.fingerprint}-${proposal.baseSha.slice(0, 12)}`;
  const existing = matchingPullRequest(repo, branch, base, proposal.fingerprint);
  if (existing) {
    console.log(`A PR already exists for ${proposal.fingerprint}. ${existing}`);
    return;
  }

  const tree = applyTestPatch(join(folder, 'fix.patch'), proposal.file);
  if (remoteHead(baseRef) !== proposal.baseSha) {
    console.log('The default branch advanced during validation. The next run will test its new commit.');
    return;
  }
  ensureBranch(`refs/heads/${branch}`, proposal, tree);

  const body = join(folder, 'pull-request.md');
  const marker = `<!-- flaky-agent:v1 strategy=${proposal.strategy} id=${proposal.fingerprint} -->`;
  writeFileSync(body, `${proposal.body.trimEnd()}\n\n${marker}\n`);
  const url = command('gh', ['pr', 'create', '--draft', '--repo', repo, '--head', branch,
    '--base', base, '--title', proposal.title, '--body-file', body]);
  console.log(url);
}

try {
  publish();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
