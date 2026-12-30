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
  const result = spawnSync(process.execPath, [prismaCli, ...args], { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
