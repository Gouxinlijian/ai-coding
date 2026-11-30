import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, open, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const DEFAULT_TIMEOUT_MS = 8_000
const MAX_FILE_BYTES = 3 * 1024 * 1024
const LOG_WINDOW_BYTES = 256 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const digest = text => createHash('sha256').update(text).digest('hex')

async function ifNotMissing(action) {
  try { return await action() } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export async function fileSnapshot(path) {
  const stats = await ifNotMissing(() => lstat(path))
  if (!stats) return null
  if (!stats.isFile() || stats.size > MAX_FILE_BYTES) throw new Error('checkpoint requires a regular text file within the snapshot limit')
  const bytes = await readFile(path)
  if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) throw new Error('checkpoint file is binary or exceeds the snapshot limit')
  return utf8.decode(bytes)
}

function gitValue(cwd, args, allowMissing = false) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 2_000, maxBuffer: 16_384 }, (error, stdout, stderr) => {
      if (allowMissing && error?.code === 1 && !stderr.trim()) return resolve('initial')
      if (error) return reject(new Error(stderr.trim() || 'cannot inspect Git worktree: ' + error.message))
      resolve(stdout.trimEnd())
    })
  })
}

export async function checkpointBase(cwd) {
  const head = await gitValue(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], true)
  if (head !== 'initial' && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error('invalid Git HEAD for checkpoint')
  return head
}

async function workingLog(cwd, head) {
  const [gitDir, common, ...extra] = (await gitValue(cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).split(/\r?\n/)
  if (!gitDir || !common || extra.length || !isAbsolute(gitDir) || !isAbsolute(common)) throw new Error('invalid Git worktree directories')
  let ai = join(common, 'ai')
  if (relative(common, gitDir)) {
    const nested = relative(join(common, 'worktrees'), gitDir)
    if (!nested || nested === '..' || nested.startsWith('..' + sep) || isAbsolute(nested)) throw new Error('unsupported Git AI worktree layout')
    ai = join(ai, 'worktrees', nested)
  }
  return join(ai, 'working_logs', head, 'checkpoints.jsonl')
}

const pathKey = path => path.replaceAll('\\', '/').normalize('NFC')
const comparablePath = path => process.platform === 'win32' ? pathKey(path).toLowerCase() : pathKey(path)

async function hasCheckpoint(log, payload, path, hashes, earliest, previousSize) {
  const handle = await ifNotMissing(() => open(log, 'r'))
  if (!handle) return false
  try {
    const { size } = await handle.stat()
    const lowerBound = size < previousSize ? 0 : previousSize
    if (size === lowerBound) return false
    const start = Math.max(lowerBound, size - LOG_WINDOW_BYTES)
    const bytes = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start)
    const lines = bytes.subarray(0, bytesRead).toString('utf8').split('\n')
    if (start > lowerBound) lines.shift() // The first row may be truncated.
    return lines.some(line => {
      let entry
      try { entry = JSON.parse(line) } catch { return false }
      const agent = entry.agent_id
      return entry.api_version === 'checkpoint/1.0.0' && entry.kind === 'AiAgent' && entry.timestamp >= earliest
        && agent?.tool === payload.agent_name
        && agent.id === payload.conversation_id && agent.model === payload.model
        && Array.isArray(entry.entries) && entry.entries.some(file => typeof file?.file === 'string'
          && comparablePath(file.file) === path && hashes.has(file.blob_sha))
    })
  } finally { await handle.close() }
}

export function checkpoint(payload, { gitAiPath = 'git-ai', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const human = payload.type === 'human'
    const input = human ? {
      cwd: payload.repo_working_dir, edited_filepaths: payload.will_edit_filepaths, dirty_files: payload.dirty_files,
    } : payload
    const child = spawn(gitAiPath, ['checkpoint', human ? 'known_human' : 'agent-v1', '--hook-input', 'stdin'], {
      cwd: payload.repo_working_dir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', text => { stderr = (stderr + text).slice(-2048) })
    child.stdin.on('error', () => {}) // A child can exit before consuming stdin.
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (timedOut) return reject(new Error('git-ai checkpoint timed out'))
      if (code !== 0 || /(?:^|\n)(?:Error:|Failed to |Usage:|Background worker unavailable:|Skipping checkpoint|[^\n]*preset error:)/i.test(stderr)) {
        reject(new Error('git-ai checkpoint failed (' + code + ')' + (stderr ? ': ' + stderr.trim() : '')))
      } else resolve()
    })
    child.stdin.end(JSON.stringify(input) + '\n')
  })
}

export async function checkpointFile(payload, options, { head, content }) {
  const cwd = payload.repo_working_dir
  const file = payload.edited_filepaths[0]
  const path = comparablePath(relative(cwd, file))
  const hashes = new Set([digest(content), digest(content.replace(/\r\n/g, '\n'))])
  const log = await workingLog(cwd, head)
  const previousSize = (await ifNotMissing(() => lstat(log)))?.size ?? 0
  const earliest = Math.floor(Date.now() / 1000)
  let lastError
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await checkpointBase(cwd) !== head) throw new Error('Git HEAD changed before file attribution could be recorded')
    try { await checkpoint(payload, options) } catch (error) { lastError = error }
    const deadline = Date.now() + Math.min(options.timeoutMs, 2_000)
    do {
      if (await hasCheckpoint(log, payload, path, hashes, earliest, previousSize)) return
      if (lastError?.code === 'ENOENT') throw lastError
      await delay(100)
    } while (Date.now() < deadline)
    // The request may have arrived even when its receipt was lost. Only retry
    // after checking the file-level evidence and confirming the snapshot is still current.
    if (attempt === 0 && await fileSnapshot(file) !== content) throw new Error('file changed before checkpoint retry; attribution is unverified')
  }
  throw new Error('git-ai checkpoint not verified in working log' + (lastError ? ': ' + lastError.message : ''))
}
