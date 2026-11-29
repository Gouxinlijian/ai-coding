import { spawn } from 'node:child_process'

export function checkpoint(payload, { gitAiPath = 'git-ai', timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const human = payload.type === 'human'
    const input = human ? { cwd: payload.repo_working_dir, edited_filepaths: payload.will_edit_filepaths } : payload
    const child = spawn(gitAiPath, ['checkpoint', human ? 'known_human' : 'agent-v1', '--hook-input', 'stdin'], {
      cwd: payload.repo_working_dir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('git-ai checkpoint timed out'))
    }, timeoutMs)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-2048) })
    child.stdin.on('error', () => {}) // A child can exit before consuming stdin.
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || /(?:^|\n)(?:Error:|Failed to |Usage:|[^\n]*preset error:)/i.test(stderr)) {
        reject(new Error('git-ai checkpoint failed (' + code + ')' + (stderr ? ': ' + stderr.trim() : '')))
      } else resolve()
    })
    child.stdin.end(JSON.stringify(input) + '\n')
  })
}
