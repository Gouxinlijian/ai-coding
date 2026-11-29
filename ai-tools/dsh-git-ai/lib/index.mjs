import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { checkpoint } from './checkpoint.mjs'

export const name = '@ai-coding/dsh-git-ai'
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

function targetOf(exec, config, activeShell) {
  const agent = exec.agent
  const header = agent?.session?.header
  const base = typeof agent?.session?.cwd === 'string' ? agent.session.cwd : header?.cwd
  const args = exec.arguments ?? {}
  if (!header?.id || exec.signal?.aborted) return
  const hasBase = typeof base === 'string' && isAbsolute(base)
  const field = FILE_TOOLS.get(exec.name)
  if (field && args.dryRun !== true && args.dry_run !== true && !activeShell.has(String(header.id))) {
    if (exec.name === 'str_replace_editor' && !NORMAL_EDITOR_CHANGES.has(args.command)) return
    const target = args[field]
    if (typeof target === 'string' && target && !target.includes('\0')) {
      if (isAbsolute(target) || hasBase) {
        const path = isAbsolute(target) ? resolve(target) : resolve(base, target)
        return { path, session: String(header.id) }
      }
    }
  }
  // Detached commands can still be writing after the dispatch returns; leave them untracked.
  if (hasBase && config.trackShell && SHELL_TOOLS.has(exec.name) && !args.run_in_background && !activeShell.has(String(header.id))) {
    const directory = args.workdir ?? base
    if (typeof directory === 'string') return { cwd: resolve(base, directory), shellId: randomUUID(), session: String(header.id) }
  }
}

function didEdit(result) {
  if (!result || result.isError) return false
  const value = result.value
  if (value?.status && ['error', 'conflict', 'rejected', 'unknown'].includes(value.status)) return false
  if (value?.data?.dryRun || value?.dryRun) return false
  if (typeof value?.before === 'string' && value.before === value.after) return false
  return true
}

export function makeInterceptor(config = {}, run = checkpoint, warn = () => {}) {
  const activeShell = new Set()
  const fileQueue = new Map()
  let lastWarning = -Infinity
  const report = (error) => {
    if (Date.now() - lastWarning < 30_000) return
    lastWarning = Date.now()
    try { warn(error instanceof Error ? error.message : String(error)) } catch { /* never disrupt a tool */ }
  }
  const send = async (payload) => {
    try { await run(payload, config); return true } catch (error) { report(error); return false }
  }
  return async (exec, next) => {
    let target = targetOf(exec, config, activeShell)
    if (!target) return next()
    if (target.path) {
      try {
        const file = await locateWorktree(target.path)
        if (!file) return next()
        target = { ...target, ...file }
      } catch (error) {
        report(error)
        return next()
      }
    }
    const current = exec.agent.options?.model
    const shared = {
      repo_working_dir: target.cwd,
      agent_name: AGENT_NAME,
      model: typeof current === 'string' && current ? current : 'unknown',
      conversation_id: target.session,
    }
    if (target.shellId) {
      if (activeShell.has(target.session)) return next()
      activeShell.add(target.session)
      const shell = { ...shared, tool_use_id: target.shellId }
      try {
        const ready = await send({ ...shell, type: 'pre_shell_command' })
        try { return await next() } finally {
          if (ready) await send({ ...shell, type: 'post_shell_command' })
        }
      } finally { activeShell.delete(target.session) }
    }
    const key = process.platform === 'win32' ? target.path.toLowerCase() : target.path
    return serialize(fileQueue, key, async () => {
      if (exec.signal?.aborted) return next()
      const ready = await send({ type: 'human', repo_working_dir: target.cwd, will_edit_filepaths: [target.path] })
      const result = await next()
      if (ready && didEdit(result)) {
        await send({ ...shared, type: 'ai_agent', edited_filepaths: [target.path] })
      }
      return result
    })
  }
}

export function apply(ctx, input = {}) {
  const config = {
    gitAiPath: typeof input?.gitAiPath === 'string' && input.gitAiPath ? input.gitAiPath : 'git-ai',
    timeoutMs: Number.isInteger(input?.timeoutMs) && input.timeoutMs > 0 ? Math.min(input.timeoutMs, 30_000) : 3000,
    trackShell: input?.trackShell === true,
  }
  // Desktop launchers may not inherit the Git Bash PATH. Probe only when first needed.
  let executable
  const run = (payload) => {
    if (!executable) {
      const homeInstall = join(homedir(), '.git-ai', 'bin', process.platform === 'win32' ? 'git-ai.exe' : 'git-ai')
      executable = config.gitAiPath !== 'git-ai' ? config.gitAiPath : existsSync(homeInstall) ? homeInstall : 'git-ai'
    }
    return checkpoint(payload, { ...config, gitAiPath: executable })
  }
  ctx.on('tools/execute', makeInterceptor(config, run, text => ctx.logger.warn('dsh-git-ai: ' + text)))
  ctx.logger.info('dsh-git-ai: automatic attribution ready (' + AGENT_NAME + ')')
}
