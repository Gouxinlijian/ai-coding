import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Git for Windows understands this POSIX device path; Node's win32 devNull does not.
const NULL_DEVICE = '/dev/null';
const NOTES_REF = 'refs/notes/ai';
const TOOL = 'deepseek-harness-backfill';
const SCHEMA = 'authorship/3.0.0';
const REGULAR = /^(100644|100755)$/;
const HEX = /^[0-9a-f]+$/i;
const KEY = /^(?:[0-9a-fA-F]{7}|[0-9a-fA-F]{16}|h_[0-9a-f]{14}|s_[0-9a-f]{14}::t_[0-9a-f]{14})$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

// Match the backend selection inputs used by Git AI 1.7.6 without executing or installing it.
function ensureNotesBackend() {
  const env = process.env;
  const unsupported = 'Git AI HTTP notes backend is active; committed backfill requires the Git Notes backend';
  if (env.GIT_AI_NOTES_BACKEND_KIND === 'http') throw new Error(unsupported);
  if (['git_notes', 'git-notes'].includes(env.GIT_AI_NOTES_BACKEND_KIND)) return;

  const windowsHome = process.platform === 'win32' && (env.USERPROFILE ||
    (env.HOMEDRIVE && env.HOMEPATH && (env.HOMEDRIVE + env.HOMEPATH)));
  const configPath = join(windowsHome || env.HOME || homedir(), '.git-ai', 'config.json');
  let config;
  try {
    config = JSON.parse(UTF8.decode(readFileSync(configPath)).replace(/^\uFEFF/, ''));
  } catch (error) {
    // Git AI ignores malformed JSON and missing config; other read errors are not safe to ignore.
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') {
      throw new Error('Cannot read the local Git AI backend configuration');
    }
  }
  const backend = config?.notes_backend;
  const hasApiKey = Boolean(env.GIT_AI_API_KEY ||
    (typeof config?.api_key === 'string' && config.api_key));
  ensure(backend?.kind !== 'http' &&
    !(hasApiKey && !backend && env.GIT_AI_NOTES_BACKEND_URL === undefined), unsupported);
}

function gitRunner(cwd) {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
    'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_ATTR_SOURCE', 'GIT_DIFF_OPTS']) delete env[name];
  Object.assign(env, {
    LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_GRAFT_FILE: NULL_DEVICE, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0',
    GITAI_SKIP_MANAGED_HOOKS: '1',
  });
  return (args, { input, allow = [0], strict = false } = {}) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=' + NULL_DEVICE,
      '-c', 'advice.graftFileDeprecated=false', '-c', 'core.warnAmbiguousRefs=true', ...args], {
      cwd, env, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    const stderr = result.stderr.toString('utf8').trim();
    ensure(allow.includes(result.status) && (!strict || !stderr),
      'git ' + args[0] + ' failed: ' + (stderr || result.signal || result.status));
    return { bytes: result.stdout, text: result.stdout.toString('utf8').trim(), status: result.status, stderr };
  };
}

function nulFields(buffer) {
  if (!buffer.length) return [];
  ensure(buffer[buffer.length - 1] === 0, 'Incomplete NUL-delimited Git output');
  return buffer.toString('latin1').slice(0, -1).split('\0');
}

function lines(text) {
  return text ? text.split(/\r?\n/) : [];
}

function refSnapshot(git, ...prefixes) {
  const text = git(['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)',
    ...prefixes], { strict: true }).bytes.toString('utf8').replace(/\r?\n$/, '');
  return lines(text).map((line) => line.split('\t'));
}

function resolveCommit(git, rev) {
  ensure(typeof rev === 'string' && rev.length && rev === rev.trim() && !/[\x00-\x1f\x7f]/.test(rev),
    'Invalid or missing base revision');
  // Check the unpeeled name first: a branch/tag collision must not disappear on peeling.
  const resolve = (name) => git(['rev-parse', '--verify', '--end-of-options', name], { strict: true }).text;
  resolve(rev);
  return resolve(rev + '^{commit}');
}

function representablePath(path) {
  return path.length > 0 && path !== '---' && !/["\x00-\x08\x0a-\x1f\x7f]/.test(path) &&
    !path.startsWith('/') && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

function encodePath(path) {
  return /\s/u.test(path) ? '"' + path + '"' : path;
}

function rangeString(ranges) {
  return ranges.map(([a, b]) => a === b ? String(a) : a + '-' + b).join(',');
}

function parseRanges(value) {
  let preceding = 0;
  return value.split(',').map((entry) => {
    ensure(/^[1-9]\d*(?:-[1-9]\d*)?$/.test(entry), 'Invalid attestation range');
    const [start, end = start] = entry.split('-').map(Number);
    ensure(start > preceding && end >= start && end <= 0xffffffff, 'Invalid attestation range order');
    preceding = end;
    return [start, end];
  });
}

function union(ranges) {
  const out = [];
  for (const [a, b] of [...ranges].sort(([x], [y]) => x - y)) {
    if (out.length && a <= out.at(-1)[1] + 1) out.at(-1)[1] = Math.max(b, out.at(-1)[1]);
    else out.push([a, b]);
  }
  return out;
}

function subtract(ranges, removed) {
  const out = [];
  let i = 0;
  for (const [a, b] of ranges) {
    let start = a;
    while (i < removed.length && removed[i][1] < start) i++;
    while (i < removed.length && removed[i][0] <= b) {
      const [low, high] = removed[i];
      if (start < low) out.push([start, low - 1]);
      start = high + 1;
      if (start > b) break;
      i++;
    }
    if (start <= b) out.push([start, b]);
  }
  return out;
}

const intervalSize = (ranges) => ranges.reduce((total, [start, end]) => total + end - start + 1, 0);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON.parse validates the document; this small object scanner locates an insertion
// without reserializing unknown metadata (including numeric values larger than 2^53).
function jsonMembers(source, start) {
  const tokens = /"(?:[^"\\]|\\.)*"|[^"{}\[\]:,\s]+|[{}\[\]:,]/gsy;
  const whitespace = /[\t\r\n ]*/y;
  let pos = start;
  const next = () => {
    whitespace.lastIndex = pos;
    pos += whitespace.exec(source)[0].length;
    tokens.lastIndex = pos;
    const item = tokens.exec(source);
    ensure(item, 'Invalid metadata object');
    pos = tokens.lastIndex;
    return { value: item[0], start: item.index };
  };
  const members = new Map();
  ensure(next().value === '{', 'Invalid metadata object');
  let key = next();
  while (key.value !== '}') {
    const name = JSON.parse(key.value);
    ensure(typeof name === 'string' && !members.has(name) && next().value === ':',
      'Ambiguous metadata object key');
    const first = next();
    members.set(name, first.start);
    let depth = /^[{\[]$/.test(first.value) ? 1 : 0;
    while (depth) {
      const { value } = next();
      if (value === '{' || value === '[') depth++;
      if (value === '}' || value === ']') depth--;
    }
    key = next();
    if (key.value === '}') break;
    ensure(key.value === ',', 'Invalid metadata separator');
    key = next();
  }
  return { members, closing: key.start };
}

function parseNote(blob, commit) {
  if (!blob) {
    const metadata = { schema_version: SCHEMA, base_commit_sha: commit, prompts: {} };
    return { files: new Map(), metadata, metadataSource: JSON.stringify(metadata, null, 2) + '\n' };
  }
  const note = UTF8.decode(blob);
  const divider = /^---\r?$/m.exec(note);
  ensure(divider && note[divider.index + divider[0].length] === '\n', 'Missing Git AI note divider');
  const metadataSource = note.slice(divider.index + divider[0].length + 1);
  const metadata = JSON.parse(metadataSource);
  ensure(isObject(metadata) && metadata.schema_version === SCHEMA &&
    typeof metadata.base_commit_sha === 'string' && isObject(metadata.prompts),
  'Unsupported or invalid Git AI metadata');
  const fields = jsonMembers(metadataSource, 0).members;
  for (const field of ['prompts', 'humans', 'sessions']) {
    if (fields.has(field)) {
      ensure(isObject(metadata[field]), 'Invalid Git AI metadata map: ' + field);
      jsonMembers(metadataSource, fields.get(field));
    }
  }
  const files = new Map();
  let file;
  for (const line of note.slice(0, divider.index).split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('  ')) {
      const m = /^  (\S+) (\S+)$/.exec(line);
      ensure(file && m && KEY.test(m[1]), 'Invalid Git AI attestation entry');
      const key = m[1];
      const kind = key.startsWith('s_') ? 'sessions' : key.startsWith('h_') ? 'humans' : 'prompts';
      const lookup = key.split('::')[0];
      ensure(Object.hasOwn(metadata[kind] ?? {}, lookup) && isObject(metadata[kind][lookup]),
        'Attestation without matching metadata: ' + key);
      file.entries.push({ key, ranges: parseRanges(m[2]), raw: line });
    } else {
      ensure(!file || file.entries.length, 'Empty Git AI attestation file');
      const quoted = line.startsWith('"') && line.endsWith('"');
      const path = quoted ? line.slice(1, -1) : line;
      ensure(representablePath(path) && !files.has(path) && (quoted || !/\s/u.test(path)),
        'Ambiguous Git AI attestation path: ' + line);
      file = { header: line, entries: [] };
      files.set(path, file);
    }
  }
  ensure(!file || file.entries.length, 'Empty Git AI attestation file');
  return { files, metadata, metadataSource };
}

function renderNote(note, sessionId, agentId) {
  const record = JSON.stringify(sessionId) + ': ' + JSON.stringify({ agent_id: agentId });
  const source = note.metadataSource;
  const root = jsonMembers(source, 0);
  const existing = root.members.has('sessions');
  const object = existing ? jsonMembers(source, root.members.get('sessions')) : root;
  const insert = (object.members.size ? ',' : '') + '\n  ' +
    (existing ? record : '"sessions": {' + record + '}') + '\n';
  const metadata = source.slice(0, object.closing) + insert + source.slice(object.closing);
  const entries = [...note.files.values()].flatMap(({ header, entries }) => [header, ...entries.map((entry) =>
    entry.raw ?? '  ' + entry.key + ' ' + rangeString(entry.ranges))]);
  return [...entries, '---', metadata].join('\n');
}

function diffRecords(git, parent, commit) {
  const result = git(['diff-tree', '--no-commit-id', '-r', '--raw', '--numstat', '-z', '--no-abbrev',
    '--no-ext-diff', '--no-textconv', '--no-indent-heuristic', '--diff-algorithm=myers',
    '--find-renames=50%', parent, commit, '--']);
  // If rename detection was incomplete, a rename could look like a full-file addition.
  ensure(!result.stderr, 'Incomplete rename detection');
  const fields = nulFields(result.bytes);
  const records = [];
  let pos = 0;
  while (fields[pos]?.startsWith(':')) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(fields[pos++]);
    ensure(m, 'Unrecognized Git raw diff record');
    const oldPath = fields[pos++];
    const renamed = m[5] === 'R' || m[5] === 'C';
    const newPath = renamed ? fields[pos++] : oldPath;
    ensure(oldPath && newPath, 'Unrecognized Git path record');
    records.push({ oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4], kind: m[5],
      oldPath, newPath, renamed });
  }
  for (const file of records) {
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[pos++]);
    ensure(stat && (file.renamed
      ? !stat[3] && fields[pos++] === file.oldPath && fields[pos++] === file.newPath
      : stat[3] === file.newPath), 'Git raw and numeric diff paths do not match');
    file.additions = stat[1] === '-' ? null : Number(stat[1]);
  }
  ensure(pos === fields.length, 'Unrecognized Git numeric diff records');
  return records;
}

function diffRanges(git, parent, file) {
  const compare = file.kind === 'A'
    ? ['diff-tree', '--no-commit-id', '-r', '--diff-filter=A', '--no-renames',
      parent, file.commit, '--', file.path]
    : ['diff', file.oldOid, file.newOid, '--'];
  const diffs = git(['--literal-pathspecs', ...compare.slice(0, 1), '--patch', '--unified=0',
    '--inter-hunk-context=0', '--no-color', '--no-textconv', '--no-ext-diff',
    '--no-indent-heuristic', '--diff-algorithm=myers', ...compare.slice(1)], { strict: true });
  const ranges = [];
  for (const line of diffs.bytes.toString('latin1').split('\n')) {
    if (!line.startsWith('@@ ')) continue;
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    ensure(m, 'Unrecognized Git patch hunk');
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count) {
      const end = start + count - 1;
      ensure(start > (ranges.at(-1)?.[1] ?? 0) && end <= 0xffffffff, 'Invalid Git patch line range');
      ranges.push([start, end]);
    }
  }
  ensure(intervalSize(ranges) === file.additions, 'Git patch and numeric additions do not match');
  return union(ranges);
}

function noteTargets(git, tip, oidLength) {
  const targets = new Map();
  if (!tip) return targets;
  ensure(git(['cat-file', '-t', tip], { strict: true }).text === 'commit', 'Git AI notes ref is not a commit');
  for (const record of nulFields(git(['ls-tree', '-r', '-t', '-z', tip], { strict: true }).bytes)) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    const parts = path.split('/');
    const annotated = parts.join('');
    if (annotated.length !== oidLength || !HEX.test(annotated) ||
      parts.slice(0, -1).some((part) => part.length !== 2)) continue;
    const key = annotated.toLowerCase();
    const existing = targets.get(key);
    targets.set(key, existing || !REGULAR.test(mode) ? { ambiguous: true } : { path, oid });
  }
  return targets;
}

function planCommit(git, commit, parent, existing, model) {
  ensure(!existing?.ambiguous, 'Ambiguous existing notes path for the commit');
  const note = parseNote(existing && git(['cat-file', 'blob', existing.oid], { strict: true }).bytes, commit);
  let id = commit;
  let sessionId;
  for (let i = 1; ; i++) {
    sessionId = 's_' + createHash('sha256').update(TOOL + ':' + id).digest('hex').slice(0, 14);
    if (!Object.hasOwn(note.metadata.sessions ?? {}, sessionId)) break;
    id = commit + ':' + i;
  }
  const sessionKey = sessionId + '::t_' + randomBytes(7).toString('hex');
  const files = [];
  let changedLines = 0;
  for (const file of diffRecords(git, parent, commit)) {
    let path;
    try {
      path = UTF8.decode(Buffer.from(file.newPath, 'latin1'));
    } catch {
      files.push({ path: null, pathHex: Buffer.from(file.newPath, 'latin1').toString('hex'),
        status: 'skipped', reason: 'invalid-utf8-path' });
      continue;
    }
    const result = { path, status: 'skipped' };
    files.push(result);
    if (file.kind === 'D') result.reason = 'deleted-file';
    else if (!representablePath(path)) result.reason = 'unsupported-note-path';
    else if (!['A', 'M', 'R', 'C'].includes(file.kind) || !REGULAR.test(file.newMode) ||
      (file.kind !== 'A' && !REGULAR.test(file.oldMode))) result.reason = 'not-regular-file';
    else if (file.additions === null) result.reason = 'binary-file';
    else if (!file.additions) result.reason = 'no-added-lines';
    else {
      let added;
      try {
        added = diffRanges(git, parent, { ...file, commit, path });
      } catch (error) {
        result.reason = 'ambiguous-diff';
        result.detail = error.message;
        continue;
      }
      let entry = note.files.get(path);
      const ai = union((entry?.entries ?? []).filter(({ key }) => !key.startsWith('h_'))
        .flatMap(({ ranges }) => ranges));
      const selected = subtract(added, ai);
      const count = intervalSize(selected);
      result.addedLines = file.additions;
      result.preservedAiLines = file.additions - count;
      if (!count) {
        result.reason = 'already-attributed';
        continue;
      }
      if (!entry) {
        entry = { header: encodePath(path), entries: [] };
        note.files.set(path, entry);
      }
      entry.entries = entry.entries.flatMap((old) => {
        if (!old.key.startsWith('h_')) return [old];
        const remaining = subtract(old.ranges, selected);
        if (intervalSize(remaining) === intervalSize(old.ranges)) return [old];
        return remaining.length ? [{ key: old.key, ranges: remaining }] : [];
      });
      entry.entries.push({ key: sessionKey, ranges: selected });
      result.status = 'change';
      result.changedLines = count;
      result.ranges = rangeString(selected);
      changedLines += count;
    }
  }
  return {
    report: { commit, parent, status: changedLines ? 'change' : 'unchanged', changedLines, files },
    payload: changedLines ? renderNote(note, sessionId, { tool: TOOL, id, model }) : null,
  };
}

// Build a new notes tree from the snapshot without an index or a temporary ref.
// Preserve unrelated raw tree entries and existing notes' fanout paths.
function writeTree(git, original, updates) {
  const entries = new Map();
  if (original) {
    for (const entry of nulFields(git(['ls-tree', '-z', original], { strict: true }).bytes)) {
      const tab = entry.indexOf('\t');
      entries.set(entry.slice(tab + 1), entry.slice(0, tab));
    }
  }
  const children = new Map();
  for (const [path, oid] of updates) {
    const slash = path.indexOf('/');
    if (slash < 0) {
      const mode = entries.get(path)?.split(' ')[0] ?? '100644';
      ensure(REGULAR.test(mode), 'Notes path collision: ' + path);
      entries.set(path, mode + ' blob ' + oid);
    } else {
      const name = path.slice(0, slash);
      if (!children.has(name)) children.set(name, []);
      children.get(name).push([path.slice(slash + 1), oid]);
    }
  }
  for (const [name, childUpdates] of children) {
    const entry = entries.get(name)?.split(' ');
    ensure(!entry || entry[1] === 'tree', 'Notes fanout path collision: ' + name);
    entries.set(name, '040000 tree ' + writeTree(git, entry?.[2], childUpdates));
  }
  const input = Buffer.from([...entries].map(([name, entry]) => entry + '\t' + name + '\0').join(''), 'latin1');
  return git(['mktree', '-z'], { input, strict: true }).text;
}

export function backfillCommits({ cwd, base, apply = false, model = 'unknown' } = {}) {
  const report = { ok: false, complete: false, status: 'failed', apply: apply === true, branch: null, head: null,
    base: null, model: null, changedCommits: 0, changedLines: 0, commits: [] };
  try {
    ensure(typeof apply === 'boolean', 'apply must be a boolean');
    if (apply) ensureNotesBackend();
    ensure(typeof model === 'string' && model.trim() && !model.includes('\0'), 'model must be a nonempty string');
    report.model = model;
    const git = gitRunner(cwd);
    ensure(git(['rev-parse', '--is-shallow-repository'], { strict: true }).text === 'false',
      'Cannot safely backfill a shallow repository');
    const branch = git(['symbolic-ref', '-q', 'HEAD'], { allow: [0, 1], strict: true }).text;
    ensure(branch.startsWith('refs/heads/'), 'A checked-out local branch is required');
    report.branch = branch.slice('refs/heads/'.length);
    const head = report.head = resolveCommit(git, 'HEAD');
    const upstream = () => git(['for-each-ref', '--format=%(upstream)', branch], { strict: true }).text;
    const baseRef = base === undefined ? upstream() : base;
    ensure(baseRef, 'No upstream configured; provide an explicit ancestor base');
    const baseSha = report.base = resolveCommit(git, baseRef);
    ensure(git(['merge-base', '--is-ancestor', baseSha, head], { allow: [0, 1], strict: true }).status === 0,
      'Base is not an ancestor of HEAD');
    const range = baseSha + '..' + head;
    const sequence = lines(git(['rev-list', '--reverse', '--first-parent', '--parents', range],
      { strict: true }).text).map((line) => line.split(' '));
    ensure(!sequence.length || sequence[0][1] === baseSha, 'Base is not on HEAD first-parent history');
    const remote = refSnapshot(git, 'refs/remotes');
    ensure(remote.every(([, oid]) => oid.length === head.length && HEX.test(oid)), 'Invalid remote-tracking ref');
    const exclude = [...new Set(remote.map(([, oid]) => '^' + oid))];
    const eligible = new Set(lines(git(['rev-list', '--first-parent', '--stdin'], {
      input: [range, ...exclude].join('\n') + '\n', strict: true,
    }).text));
    const notesSnapshot = () => refSnapshot(git, NOTES_REF).find(([name]) => name === NOTES_REF);
    const notes = notesSnapshot();
    ensure(!notes?.[2], 'Git AI notes ref must not be a symbolic ref');
    const targetNotes = noteTargets(git, notes?.[1], head.length);
    const updates = [];
    for (const [commit, parent, ...mergeParents] of sequence) {
      const skip = (reason, detail) => report.commits.push({ commit, parent, status: 'skipped',
        reason, ...(detail ? { detail } : {}) });
      if (!eligible.has(commit)) skip('reachable-from-remote-tracking-ref');
      else if (mergeParents.length) skip('merge-commit');
      else {
        try {
          const existing = targetNotes.get(commit);
          const plan = planCommit(git, commit, parent, existing, model);
          report.commits.push(plan.report);
          if (plan.payload) {
            updates.push([existing?.path ?? commit, plan.payload]);
            report.changedCommits++;
            report.changedLines += plan.report.changedLines;
          }
        } catch (error) {
          skip('cannot-plan-commit', error.message);
        }
      }
    }
    if (apply && updates.length) {
      ensureNotesBackend();
      const blobs = updates.map(([path, payload]) => [path,
        git(['hash-object', '-w', '--stdin'], { input: payload, strict: true }).text]);
      const tree = writeTree(git, notes?.[1], blobs);
      const newTip = git(['-c', 'user.name=DeepSeek Harness Backfill', '-c', 'user.email=dsh-backfill@localhost',
        'commit-tree', '--no-gpg-sign', tree, ...(notes ? ['-p', notes[1]] : []),
        '-m', 'Backfill DeepSeek Harness AI authorship notes'], { strict: true }).text;
      ensure(git(['symbolic-ref', '-q', 'HEAD'], { strict: true }).text === branch &&
        (base !== undefined || upstream() === baseRef) && resolveCommit(git, baseRef) === baseSha &&
        JSON.stringify(refSnapshot(git, 'refs/remotes')) === JSON.stringify(remote),
      'Branch, base, or remote-tracking refs changed during backfill; preview again');
      // --no-deref prevents a concurrent symref substitution from updating another ref.
      const input = 'start\noption no-deref\nverify ' + branch + ' ' + head + '\noption no-deref\nupdate ' + NOTES_REF + ' ' +
        newTip + ' ' + (notes?.[1] ?? '0'.repeat(head.length)) + '\nprepare\ncommit\n';
      git(['update-ref', '--stdin'], { input });
    }
    report.ok = true;
    report.complete = !report.commits.some((commit) =>
      ['merge-commit', 'cannot-plan-commit'].includes(commit.reason) || commit.files?.some((file) =>
        ['invalid-utf8-path', 'unsupported-note-path', 'ambiguous-diff'].includes(file.reason)));
    report.status = apply ? (updates.length ? 'applied' : 'unchanged') : 'preview';
  } catch (error) {
    report.error = error.message;
  }
  return report;
}
