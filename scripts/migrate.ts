import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bin } from 'prisma/package.json'
import { configureDatabaseUrl } from '../server/database-url'

const url = configureDatabaseUrl()
let provider = 'sqlite'
if (url.startsWith('postgresql://') || url.startsWith('postgres://')) {
  provider = 'postgresql'
} else if (url.startsWith('mysql://')) {
  provider = 'mysql'
}

const schemaPath = 'prisma/schema.prisma'
const schema = readFileSync(schemaPath, 'utf-8')
const updated = schema.replace(
  /(datasource\s+\w+\s*\{[^}]*provider\s*=\s*")[^"]*"/s,
  `$1${provider}"`,
)
if (updated !== schema) writeFileSync(schemaPath, updated)
console.log(`[prisma] provider → ${provider}`)

const prismaCli = join(dirname(require.resolve('prisma/package.json')), bin.prisma)
for (const args of [['generate'], ['db', 'push', '--skip-generate']]) {
  // Prisma の標準出力と標準エラーには接続情報が含まれることがある。
  const { status } = spawnSync(process.execPath, [prismaCli, ...args], { stdio: 'ignore' })
  if (status !== 0) {
    const exitCode = status ?? 1
    console.error(`[prisma] ${args.join(' ')} failed (exit code ${exitCode})`)
    process.exit(exitCode)
  }
}
