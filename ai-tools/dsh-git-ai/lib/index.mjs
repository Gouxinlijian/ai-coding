import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, lstat, mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { checkpoint, checkpointBase, checkpointFile, DEFAULT_TIMEOUT_MS, fileSnapshot } from './checkpoint.mjs'

export const name = '@ai-coding/dsh-git-ai-plus'
export const inject = ['tools']
export const AGENT_NAME = 'deepseek-harness'

const FILE_TOOLS = new Map([
  ['write', 'file_path'], ['edit', 'file_path'],
  ['write_file', 'path'], ['edit_file', 'path'],
  ['ops_write_file', 'path'], ['ops_edit_file', 'path'],
  ['str_replace_editor', 'path'],
])
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'ops_bash', 'win_bash'])
const NORMAL_EDITOR_CHANGES = new Set(['create', 'str_replace', 'insert', 'undo_edit'])

function serialize(queue, key, work) {
  const pending = queue.get(key) ?? Promise.resolve()
  const result = pending.then(work)
  const settled = result.then(() => {}, () => {})
  queue.set(key, settled)
  return result.finally(() => { if (queue.get(key) === settled) queue.delete(key) })
}

const isGitMetadata = path => path.split(sep).some(part => part.toLowerCase() === '.git')

async function statIfPresent(path) {
  try { return await lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function locateWorktree(path) {
  // Canonicalize the existing parent so both checkpoint payloads agree on the
  // physical destination, including writes that create missing directories.
  if (isGitMetadata(path) || (await statIfPresent(path))?.isSymbolicLink()) return
  const suffix = [basename(path)]
  let directory = dirname(path)
  while (!(await statIfPresent(directory))) {
    const parent = dirname(directory)
    if (parent === directory) return
    suffix.unshift(basename(directory))
    directory = parent
  }
  directory = await realpath(directory)
  const file = join(directory, ...suffix)
  if (isGitMetadata(file)) return
  while (true) {
    // Linked worktrees and submodules use a .git pointer rather than a directory.
    const marker = await statIfPresent(join(directory, '.git'))
    if (marker?.isFile() || marker?.isDirectory()) return { cwd: directory, path: file }
    const parent = dirname(directory)
    if (parent === directory) return
    directory = parent
  }
}

function resolveTarget(value, base) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('missing or invalid target path')
  if (process.platform === 'win32') {
    const drive = /^\/([a-z])(?=\/|$)/i.exec(value)
    if (drive) value = drive[1] + ':' + (value.slice(2) || '/')
    if (/^[\\/](?![\\/])|^[a-z]:(?![\\/])/i.test(value)) {
      throw new Error('ambiguous Windows path; use a drive-qualified path or a path relative to the session')
    }
  }
  if (isAbsolute(value)) return resolve(value)
  if (typeof base !== 'string' || !isAbsolute(base)) throw new Error('relative path has no absolute session working directory')
  return resolve(base, value)
}

function didEdit(result) {
  if (!result || result.isError) return false
  const value = result.value
  if (value?.status && ['error', 'conflict', 'rejected', 'unknown'].includes(value.status)) return false
  if (value?.data?.dryRun || value?.dryRun) return false
  if (typeof value?.before === 'string' && value.before === value.after) return false
  return true
}

function makeReporter(logger) {
  const path = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-git-ai.log')
  let pending = Promise.resolve()
  let logErrorReported = false
  let lastWarning = -Infinity
  return (error, details) => {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2048)
    const line = JSON.stringify({ at: new Date().toISOString(), ...details, error: message }) + '\n'
    pending = pending.then(async () => {
      await mkdir(dirname(path), { recursive: true })
      await appendFile(path, line, { encoding: 'utf8', mode: 0o600 })
    }).catch(() => {
      if (logErrorReported) return
      logErrorReported = true
      try { logger.warn('dsh-git-ai: could not write attribution diagnostics') } catch { /* best effort */ }
    })
    if (Date.now() - lastWarning >= 30_000) {
      lastWarning = Date.now()
      logger.warn('dsh-git-ai: ' + message)
    }
  }
}

export function makeInterceptor(config = {}, run = checkpoint, warn = () => {}) {
  const queue = new Map()
  return async (exec, next) => {
    const args = exec.arguments ?? {}
    const field = FILE_TOOLS.get(exec.name)
    const isShell = SHELL_TOOLS.has(exec.name)
    if (exec.signal?.aborted || (!field && !isShell) ||
        (field && (args.dryRun === true || args.dry_run === true ||
          (exec.name === 'str_replace_editor' && !NORMAL_EDITOR_CHANGES.has(args.command))))) return next()
    const agent = exec.agent
    const header = agent?.session?.header
    const base = typeof agent?.session?.cwd === 'string' ? agent.session.cwd : header?.cwd
    const details = { tool: exec.name }
    const report = (error, phase) => {
      try { warn(error, { ...details, phase }) } catch { /* never disrupt a tool */ }
    }
    if (!header?.id) {
      report('missing session id; attribution skipped', 'route')
      return next()
    }
    if (isShell && (config.trackShell === false || args.run_in_background)) {
      report(args.run_in_background ? 'background shell is not attributable' : 'shell tracking is disabled', 'skip')
      return next()
    }
    let target, shellCwd
    try {
      if (field) {
        const path = resolveTarget(args[field], base)
        details.file = path
        target = await locateWorktree(path)
      } else {
        shellCwd = await realpath(resolveTarget(args.workdir ?? base, base))
        target = await locateWorktree(join(shellCwd, '.dsh-git-ai-shell'))
      }
    } catch (error) {
      report(error, 'route')
      return next()
    }
    if (!target) {
      if (field) report('no supported Git worktree for target file; attribution skipped', 'route')
      return next()
    }
    details.repo = target.cwd
    const current = agent.options?.model
    const shared = {
      repo_working_dir: target.cwd,
      agent_name: AGENT_NAME,
      model: typeof current === 'string' && current ? current : 'unknown',
      conversation_id: String(header.id),
    }
    // A shell snapshot can include any file in this repository. Serialize it
    // against edits in that same worktree instead of skipping them per session.
    const key = process.platform === 'win32' ? target.cwd.toLowerCase() : target.cwd
    const send = async (payload, verification) => {
      try { await run(payload, config, verification); return true } catch (error) { report(error, payload.type); return false }
    }
    return serialize(queue, key, async () => {
      if (exec.signal?.aborted) return next()
      if (isShell) {
        const command = typeof args.command === 'string' ? args.command : undefined
        const shell = { ...shared, repo_working_dir: shellCwd, tool_use_id: exec.callId || randomUUID(), command }
        const ready = await send({ ...shell, type: 'pre_shell_command' })
        try { return await next() } finally {
          if (ready) await send({ ...shell, type: 'post_shell_command' })
        }
      }
      let baseline
      try {
        baseline = await Promise.all([checkpointBase(target.cwd), fileSnapshot(target.path)])
      } catch (error) {
        report(error, 'baseline')
        return next()
      }
      const [head, before] = baseline
      const ready = before === null || await send({
        type: 'human', repo_working_dir: target.cwd, will_edit_filepaths: [target.path], dirty_files: { [target.path]: before },
      })
      const result = await next()
      if (!didEdit(result)) return result
      if (!ready) {
        report('file was edited, but the baseline checkpoint failed; AI attribution skipped', 'ai_agent')
        return result
      }
      try {
        const content = await fileSnapshot(target.path)
        if (content !== null && content !== before) {
          await send({ ...shared, type: 'ai_agent', edited_filepaths: [target.path], dirty_files: { [target.path]: content } }, { head, content })
        }
      } catch (error) { report(error, 'ai_agent') }
      return result
    })
  }
}

export function apply(ctx, input = {}) {
  const config = {
    gitAiPath: typeof input?.gitAiPath === 'string' && input.gitAiPath ? input.gitAiPath : 'git-ai',
    timeoutMs: Number.isInteger(input?.timeoutMs) && input.timeoutMs > 0 ? Math.min(input.timeoutMs, 30_000) : DEFAULT_TIMEOUT_MS,
    trackShell: input?.trackShell !== false,
  }
  // Desktop launchers may not inherit the Git Bash PATH. Probe only when first needed.
  let executable
  let versionProbe
  const report = makeReporter(ctx.logger)
  const resolveExecutable = () => {
    if (!executable) {
      const homeInstall = join(homedir(), '.git-ai', 'bin', process.platform === 'win32' ? 'git-ai.exe' : 'git-ai')
      executable = config.gitAiPath !== 'git-ai' ? config.gitAiPath : existsSync(homeInstall) ? homeInstall : 'git-ai'
    }
    return executable
  }
  const run = (payload, _, verification) => {
    const binary = resolveExecutable()
    if (!versionProbe) {
      versionProbe = execFile(binary, ['--version'], { windowsHide: true, timeout: 2_000, maxBuffer: 4096 }, (error, stdout) => {
        const found = stdout.trim()
        if (!error && found === '1.7.6') return
        const message = error ? 'git-ai version check failed: ' + error.message
          : 'git-ai ' + found + ' differs from tested version 1.7.6; attribution verification may be incompatible'
        try { report(message, { phase: 'version' }) } catch { /* diagnostics only */ }
      })
    }
    const options = { ...config, gitAiPath: binary }
    return verification ? checkpointFile(payload, options, verification) : checkpoint(payload, options)
  }
  ctx.on('tools/execute', makeInterceptor(config, run, report))
  ctx.logger.info('dsh-git-ai: automatic attribution ready (' + AGENT_NAME + ', shell=' + config.trackShell + ')')
}
