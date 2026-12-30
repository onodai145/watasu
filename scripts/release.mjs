import { execFileSync } from 'node:child_process'

function readGit(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

try {
  if (process.argv.length > 2) {
    throw new Error('引数を指定せずに pnpm release を実行してください。')
  }

  const mainRef = 'refs/remotes/origin/main'
  execFileSync('git', ['fetch', '--no-tags', 'origin', `refs/heads/main:${mainRef}`], {
    stdio: 'inherit',
  })

  const commit = readGit('rev-parse', '--verify', `${mainRef}^{commit}`)
  const { version } = JSON.parse(readGit('show', `${commit}:package.json`))
  if (typeof version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
    throw new Error('origin/main の package.json の version に MAJOR.MINOR.PATCH を指定してください。')
  }

  execFileSync('git', ['push', '--no-follow-tags', 'origin', `${commit}:refs/tags/v${version}`], {
    stdio: 'inherit',
  })
} catch (error) {
  console.error(`リリースに失敗しました。 ${error.message}`)
  process.exitCode = 1
}
