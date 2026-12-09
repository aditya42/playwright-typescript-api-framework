import { readFileSync } from 'node:fs';

const proposalMarker = /^<!-- flaky-agent:v1 strategy=([a-z][a-z0-9-]{0,63}) id=([a-f0-9]{16}) -->\r?$/m;
const proposalBranch = /^flaky-agent\/([a-f0-9]{16})-([a-f0-9]{12})$/;

export function readHistory(file, { repo, base, baseSha } = {}) {
  const feedback = new Map();
  const suppressed = new Set();
  const history = { feedback, suppressed };
  if (!file) return history;

  let pulls;
  try {
    pulls = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return history;
  }
  if (!Array.isArray(pulls)) return history;

  const testedCommitSuffix = baseSha?.slice(0, 12);
  const latestByTest = new Map();
  for (const pull of pulls) {
    const headRepo = pull?.head?.repo?.full_name;
    const baseRepo = pull?.base?.repo?.full_name;
    if (pull?.state !== 'closed' && pull?.state !== 'open') continue;
    if (typeof headRepo !== 'string' || typeof baseRepo !== 'string') continue;
    if (headRepo.toLowerCase() !== baseRepo.toLowerCase()) continue;
    if (repo && baseRepo.toLowerCase() !== repo.toLowerCase()) continue;
    if (base && pull.base.ref !== base) continue;

    const branch = proposalBranch.exec(pull.head.ref);
    if (!branch) continue;
    const [, fingerprint, commitSuffix] = branch;
    if (pull.state === 'open' || commitSuffix === testedCommitSuffix) {
      suppressed.add(fingerprint);
    }

    if (pull.state !== 'closed' || !Number.isSafeInteger(pull.number)) continue;
    if (pull.merged_at !== null && typeof pull.merged_at !== 'string') continue;

    const marker = typeof pull.body === 'string' && proposalMarker.exec(pull.body);
    if (!marker || marker[2] !== fingerprint) continue;
    const [, strategy] = marker;

    const testKey = `${baseRepo.toLowerCase()}/${pull.base.ref}/${fingerprint}`;
    const latest = latestByTest.get(testKey);
    if (!latest || pull.number > latest.number) {
      latestByTest.set(testKey, { number: pull.number, strategy, merged: Boolean(pull.merged_at) });
    }
  }

  for (const { strategy, merged } of latestByTest.values()) {
    const counts = feedback.get(strategy) ?? { merged: 0, closed: 0 };
    counts[merged ? 'merged' : 'closed'] += 1;
    feedback.set(strategy, counts);
  }
  for (const counts of feedback.values()) {
    // One prior merge and one prior unmerged close keep small samples near 0.5.
    counts.weight = (counts.merged + 1) / (counts.merged + counts.closed + 2);
  }
  return history;
}
