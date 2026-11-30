#!/usr/bin/env node

const help = `Usage: dsh-git-ai backfill <working|unpushed> [options]

  --apply            Replace attribution for all eligible added lines; default is read-only preview
  --cwd <path>       Directory inside the Git worktree (default: current directory)
  --base <rev>       Explicit ancestor of HEAD (unpushed only; default: upstream)
  --model <name>     Known model to record (default: unknown)
  --git-ai <path>    Git AI executable (working only; default: git-ai)

Only the explicitly selected scope is affected. This command does not push or rewrite commits.`

async function main(args) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(help)
    return
  }
  const [command, scope, ...flags] = args
  if (command !== 'backfill' || !['working', 'unpushed'].includes(scope)) throw Error(help)
  const opts = { cwd: process.cwd(), apply: false, model: 'unknown' }
  const fields = new Map([['--cwd', 'cwd'], ['--model', 'model'],
    scope === 'working' ? ['--git-ai', 'gitAiPath'] : ['--base', 'base']])
  const seen = new Set()
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]
    if (seen.has(flag)) throw Error('Duplicate option: ' + flag)
    seen.add(flag)
    if (flag === '--apply') opts.apply = true
    else {
      const field = fields.get(flag)
      if (!field) throw Error('Unsupported option for ' + scope + ': ' + flag)
      const value = flags[++i]
      if (!value?.trim() || value.startsWith('--')) throw Error('Missing value for ' + flag)
      opts[field] = value
    }
  }
  const run = scope === 'working'
    ? (await import('../lib/backfill-worktree.mjs')).backfillWorktree
    : (await import('../lib/backfill-commits.mjs')).backfillCommits
  const report = await run(opts)
  console.log(JSON.stringify(report, null, 2))
  if (report.ok === false || report.errors?.length) process.exitCode = 1
  else if (report.complete === false || report.unverified?.length || report.residual?.length ||
    report.skipped?.some(row => !['binary', 'no-added-lines', 'deleted', 'no-net-text-change',
      'already-checkpointed'].includes(row.reason))) process.exitCode = 2
}

main(process.argv.slice(2)).catch((error) => {
  console.error('dsh-git-ai: ' + error.message)
  process.exitCode = 1
})
