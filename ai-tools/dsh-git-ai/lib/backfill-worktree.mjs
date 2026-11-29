import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const agent = 'deepseek-harness-backfill';
// Snapshot limits and read-only working-log layout are pinned to git-ai 1.7.6.
const maxSnapshot = 3 * 1024 * 1024;
const maxMetadata = 32 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const digest = (value) => createHash('sha256').update(value).digest('hex');
const comparableText = (text) => text.replace(/\r\n/g, '\n');
const pathKey = (path) => process.platform === 'win32' ? path.toLowerCase() : path;
const metadataKey = (path) => pathKey(path).normalize('NFC');
const fail = (message) => { throw new Error(message); };

function command(executable, args, cwd, input) {
  const result = spawnSync(executable, args, {
    cwd, input, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
  });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr.toString().trim() };
}

function git(cwd, args) {
  const result = command('git', ['--literal-pathspecs', ...args], cwd);
  if (result.code !== 0) fail(result.err || 'Git command failed: ' + args[0]);
  return result.out;
}

function gitLine(cwd, args) {
  return utf8.decode(git(cwd, args)).replace(/\r?\n$/, '');
}

function status(cwd) {
  return git(cwd, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none']);
}

function statusPaths(bytes) {
  const paths = [];
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(0, offset);
    if (end < 0) fail('Incomplete Git status response');
    const record = bytes.subarray(offset, end);
    offset = end + 1;
    let line;
    try { line = utf8.decode(record); } catch {
      paths.push({ path: null, pathBytes: record.toString('hex'), reason: 'non-utf8-path' });
      continue;
    }
    if (line.startsWith('? ')) {
      paths.push({ path: line.slice(2), change: 'untracked', staged: false, unstaged: true });
      continue;
    }
    const tracked = /^1 (\S{2}) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) ([\s\S]+)$/.exec(line);
    const conflict = /^u (?:\S+ ){9}([\s\S]+)$/.exec(line);
    if (conflict) {
      paths.push({ path: conflict[1], reason: 'unmerged' });
      continue;
    }
    if (!tracked) fail('Unexpected Git porcelain status record');
    const [, xy, sub, headMode, indexMode, workMode, headOid, indexOid, path] = tracked;
    const staged = xy[0] !== '.';
    const unstaged = xy[1] !== '.';
    paths.push({ path, change: xy, staged, unstaged, sub, headMode, indexMode, workMode, headOid, indexOid });
  }
  return paths;
}

function text(bytes) {
  // Git treats NUL as binary; reject other obvious binary control characters and invalid UTF-8 too.
  for (const byte of bytes) if (byte < 32 && ![9, 10, 12, 13].includes(byte)) return null;
  try { return utf8.decode(bytes); } catch { return null; }
}

function blob(root, oid) {
  if (!oid || /^0+$/.test(oid)) return '';
  const size = Number(gitLine(root, ['cat-file', '-s', oid]));
  if (!Number.isSafeInteger(size) || size > maxSnapshot) return undefined;
  return text(git(root, ['cat-file', 'blob', oid]));
}

function diffArgs(file, staged) {
  return ['diff', ...(staged ? ['--cached'] : []), '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-indent-heuristic', '--inter-hunk-context=0', '--unified=0', '--', file];
}

function hunks(patch) {
  return [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
    oldStart: Number(m[1]), oldCount: Number(m[2] ?? 1), newStart: Number(m[3]), newCount: Number(m[4] ?? 1),
  }));
}

function touchesStaged(staged, unstaged) {
  return staged.some((change) => unstaged.some((later) => {
    // Treat touching a staged deletion or rewriting a staged addition as ambiguous.
    const first = change.newStart;
    const last = first + Math.max(change.newCount - 1, 0);
    if (later.oldCount === 0) return change.newCount === 0 && later.oldStart === first;
    return later.oldStart <= last && later.oldStart + later.oldCount - 1 >= first;
  }));
}

function candidate(root, row) {
  const { path, change, sub, headMode, indexMode, workMode, headOid, indexOid, staged, unstaged } = row;
  if (row.reason) return row.reason;
  if (change.includes('D')) return 'deletion';
  if (sub && sub !== 'N...') return 'submodule';
  if (path.endsWith('/')) return 'nested-repository';
  if (path.includes('\\') || path !== path.normalize('NFC') || path.trimEnd() !== path) return 'unsupported-path';
  if ([headMode, indexMode, workMode].some((mode) => mode && !['000000', '100644', '100755'].includes(mode))) {
    return 'non-regular-file';
  }
  const file = resolve(root, path);
  const rel = relative(root, file);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return 'unsupported-path';
  const st = lstatSync(file);
  if (!st.isFile() || pathKey(realpathSync(file)) !== pathKey(file)) return 'non-regular-file';
  if (st.size > maxSnapshot) return 'snapshot-too-large';
  const attrs = utf8.decode(git(root, ['check-attr', '-z', 'diff', 'filter', 'working-tree-encoding', 'ident', '--', path])).split('\0');
  if (attrs[2] === 'unset') return 'binary';
  if ([attrs[5], attrs[8], attrs[11]].some((value) => value !== 'unspecified' && value !== 'unset')) {
    return 'content-filter';
  }
  const work = text(readFileSync(file));
  const head = blob(root, headOid);
  const index = staged ? blob(root, indexOid) : head;
  if (work === null || head === null || index === null) return 'binary';
  if (head === undefined || index === undefined || Buffer.byteLength(work) > maxSnapshot) return 'snapshot-too-large';
  const current = staged && !unstaged ? index : work;
  if (staged && !unstaged && comparableText(work) !== comparableText(index)) return 'index-worktree-mismatch';
  if (comparableText(current) === comparableText(head)) return 'no-net-text-change';
  if (change !== 'untracked') {
    const stagedPatch = staged ? utf8.decode(git(root, diffArgs(path, true))) : '';
    const unstagedPatch = unstaged ? utf8.decode(git(root, diffArgs(path, false))) : '';
    if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(stagedPatch + '\n' + unstagedPatch)) return 'binary';
    if (staged && unstaged && touchesStaged(hunks(stagedPatch), hunks(unstagedPatch))) return 'overlapping-staged-and-unstaged';
    if (![...hunks(stagedPatch), ...hunks(unstagedPatch)].some((hunk) => hunk.newCount > 0)) return 'no-added-lines';
  }
  return { file, current, rawDigest: digest(work) };
}

function readOptional(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > maxMetadata) fail('Git AI metadata is not a regular file within the supported size limit');
    return utf8.decode(readFileSync(file));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

function workingLog(cwd, base) {
  const gitDir = realpathSync(gitLine(cwd, ['rev-parse', '--absolute-git-dir']));
  const common = realpathSync(gitLine(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const nested = relative(join(common, 'worktrees'), gitDir);
  const ai = pathKey(gitDir) === pathKey(common) ? join(common, 'ai')
    : nested && nested !== '..' && !nested.startsWith('..' + sep) && !isAbsolute(nested) ? join(common, 'ai', 'worktrees', nested)
    : fail('Unsupported Git AI storage layout');
  const dir = join(ai, 'working_logs', base);
  const initial = readOptional(join(dir, 'INITIAL'));
  const existing = new Map();
  if (initial) {
    const { files } = JSON.parse(initial);
    if (!files || typeof files !== 'object' || Array.isArray(files)) fail('Unrecognized Git AI INITIAL format');
    for (const name of Object.keys(files)) existing.set(metadataKey(name), { initial: true });
  }
  for (const line of readOptional(join(dir, 'checkpoints.jsonl')).split('\n')) {
    if (!line.trim()) continue;
    const checkpoint = JSON.parse(line);
    if (checkpoint.api_version !== 'checkpoint/1.0.0' || !Array.isArray(checkpoint.entries)) fail('Unrecognized Git AI checkpoint format');
    for (const entry of checkpoint.entries) {
      if (typeof entry.file !== 'string' || !/^[a-f0-9]{64}$/.test(entry.blob_sha)) fail('Unrecognized Git AI checkpoint entry');
      const key = metadataKey(entry.file);
      const earlier = existing.get(key);
      existing.set(key, { initial: earlier?.initial, hadPrior: Boolean(earlier), entry, checkpoint });
    }
  }
  return { dir, existing };
}

// 1.7.6 `await` also waits for global telemetry. The status receipt counters
// let us wait for pending checkpoints without depending on network delivery.
async function settleCheckpoints(executable, cwd) {
  const deadline = Date.now() + 5000;
  while (true) {
    const result = command(executable, ['bg', 'status'], cwd);
    if (result.code !== 0) fail(result.err || 'Git AI background service is unavailable');
    const status = JSON.parse(result.out.toString());
    const { checkpoint_receipt_seq_next: next, checkpoint_receipt_seq_processed: done, checkpoints_outstanding: pending } = status.daemon ?? {};
    if (!status.ok || ![next, done, pending].every(Number.isSafeInteger)) fail('Unrecognized Git AI background status');
    if (next === done && pending === 0) return;
    if (Date.now() >= deadline) fail('Timed out waiting for Git AI checkpoints to finish');
    await delay(100);
  }
}

// Require the candidate to preserve every previously recorded edit. If the
// native log has initial attribution or a missing/rewritten snapshot, fail closed.
function extendsSnapshot(log, prior, snapshot) {
  if (prior.initial || !prior.entry) return false;
  const previous = readOptional(join(log.dir, 'blobs', prior.entry.blob_sha));
  if (digest(previous) !== prior.entry.blob_sha) return false;
  // Keeping the previous file as an exact prefix lets Git AI retain its
  // existing ranges and attribute only the newly appended lines. Refuse
  // prefixes without a newline, which could relabel the last existing line.
  return previous.endsWith('\n') && snapshot.current.startsWith(previous)
    && snapshot.current.length > previous.length;
}

function getHead(cwd) {
  const result = command('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], cwd);
  if (result.code === 1 && !result.err) return 'initial';
  if (result.code !== 0) fail(result.err || 'Unable to resolve Git HEAD');
  const base = result.out.toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) fail('Invalid Git HEAD');
  return base;
}

/** Preview or backfill current staged, unstaged and unignored new UTF-8 text changes. */
export async function backfillWorktree({ cwd = process.cwd(), apply = false, model, gitAiPath = 'git-ai' } = {}) {
  const report = { mode: apply === true ? 'apply' : 'preview', applied: false, cwd, agent,
    model: typeof model === 'string' && model.trim() ? model.trim() : 'unknown',
    included: [], skipped: [], recorded: [], unverified: [], residual: [], errors: [] };
  const pending = [];
  try {
    // These Git overrides can make the status describe a different repository/index than the daemon.
    if (['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'].some((key) => process.env[key])) {
      fail('Git repository/index environment overrides are unsupported');
    }
    const root = realpathSync(gitLine(cwd, ['rev-parse', '--show-toplevel']));
    report.cwd = root;
    const executable = /[\\/]/.test(gitAiPath) ? resolve(cwd, gitAiPath) : gitAiPath;
    const base = getHead(root);
    const originalStatus = status(root);
    const rows = statusPaths(originalStatus);
    if (apply === true && rows.length) {
      const version = command(executable, ['--version'], root);
      if (version.code !== 0 || version.out.toString().trim() !== '1.7.6') fail(version.err || 'Backfill verification requires Git AI 1.7.6');
      await settleCheckpoints(executable, root);
    }
    const log = rows.length ? workingLog(root, base) : { existing: new Map() };
    for (const row of rows) {
      const { path, change, staged, unstaged, pathBytes } = row;
      const info = { path, ...(change && { change, staged, unstaged }), ...(pathBytes && { pathBytes }) };
      try {
        const snapshot = candidate(root, row);
        if (typeof snapshot === 'string') {
          report.skipped.push({ ...info, reason: snapshot });
          continue;
        }
        const prior = log.existing.get(metadataKey(path));
        if (prior) {
          const already = prior.entry?.blob_sha === digest(snapshot.current) && ['AiAgent', 'AiTab'].includes(prior.checkpoint?.kind);
          if (already || !extendsSnapshot(log, prior, snapshot)) {
            const skipped = { ...info, reason: already ? 'already-checkpointed' : 'existing-checkpoint-or-attribution' };
            report.skipped.push(skipped);
            if (!already) report.residual.push(skipped);
            else if (prior.hadPrior || prior.checkpoint.agent_id?.tool !== agent) {
              report.residual.push({ ...info, reason: 'existing-snapshot-lines-not-reassessed' });
            }
            continue;
          }
          info.coverage = 'appended-lines-only';
          report.residual.push({ ...info, reason: 'existing-snapshot-lines-not-reassessed' });
        }
        report.included.push(info);
        pending.push({ ...snapshot, info, hash: digest(snapshot.current) });
      } catch (error) {
        report.skipped.push({ ...info, reason: 'cannot-inspect', detail: error.code || error.message });
      }
    }
    if (apply === true && pending.length) {
      if (getHead(root) !== base || !status(root).equals(originalStatus)) fail('Git HEAD or status changed during backfill; preview and retry');
      const conversationId = 'manual-backfill-' + randomUUID();
      const submitted = [];
      for (const { file, current, info, hash, rawDigest } of pending) {
        try {
          const st = lstatSync(file);
          if (!st.isFile() || st.size > maxSnapshot || pathKey(realpathSync(file)) !== pathKey(file) || digest(readFileSync(file)) !== rawDigest) {
            report.unverified.push({ ...info, reason: 'worktree-changed' });
            continue;
          }
        } catch (error) {
          report.unverified.push({ ...info, reason: 'cannot-recheck-worktree', detail: error.code || error.message });
          continue;
        }
        const payload = { type: 'ai_agent', repo_working_dir: root, edited_filepaths: [file], dirty_files: { [file]: current },
          agent_name: agent, model: report.model, conversation_id: conversationId };
        try {
          const result = command(executable, ['checkpoint', 'agent-v1', '--hook-input', 'stdin'], root, JSON.stringify(payload));
          // 1.7.6 may print an error to stderr and still exit zero, so check the persisted log below.
          submitted.push({ info, hash, ...(result.err || result.code !== 0 ? { diagnostic: result.err || 'Checkpoint command failed' } : {}) });
        } catch (error) {
          submitted.push({ info, hash, diagnostic: error.message });
        }
      }
      if (submitted.length) {
        try {
          await settleCheckpoints(executable, root);
          const { existing: verified } = workingLog(root, base);
          for (const { info, hash, diagnostic } of submitted) {
            const result = verified.get(metadataKey(info.path));
            if (result?.checkpoint?.kind === 'AiAgent' && result.checkpoint.agent_id?.id === conversationId
              && result.checkpoint.agent_id.tool === agent && result.checkpoint.agent_id.model === report.model
              && result.entry.blob_sha === hash && result.checkpoint.line_stats?.additions > 0) {
              report.recorded.push(info);
            } else {
              report.unverified.push({ ...info, reason: 'checkpoint-not-verified', ...(diagnostic && { detail: diagnostic }) });
            }
          }
        } catch (error) {
          report.errors.push(error.message);
          report.unverified.push(...submitted.map(({ info }) => ({ ...info, reason: 'checkpoint-not-verified' })));
        }
      }
      report.applied = report.recorded.length > 0;
    }
  } catch (error) {
    report.errors.push(error.message);
  }
  report.counts = { included: report.included.length, skipped: report.skipped.length,
    recorded: report.recorded.length, unverified: report.unverified.length, residual: report.residual.length };
  return report;
}
