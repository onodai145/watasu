import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const dbName = 'private-database'
const dbUser = 'private-username'
const dbPassword = 'private-password'
const dbAddress = '127.0.0.2:1'
const commandTimeout = 30_000
const testTimeout = commandTimeout + 5_000

describe('DB 接続情報のログ出力', () => {
  let cwd: string

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'watasu-db-logs-'))
    mkdirSync(join(cwd, 'prisma'))
    mkdirSync(join(cwd, 'public'))
    symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'junction')
    const schema = readFileSync('prisma/schema.prisma', 'utf8').replace(
      'provider = "prisma-client-js"',
      'provider = "prisma-client-js"\n  output   = "../generated"',
    )
    writeFileSync(join(cwd, 'prisma/schema.prisma'), schema)
  })

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  function run(entrypoint: string, databaseUrl: string) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(entrypoint)], {
      cwd,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        LOG_LEVEL: 'error',
        LOG_FILE: '',
        LOG_PRETTY: '0',
        PRISMA_GENERATE_SKIP_AUTOINSTALL: 'true',
      },
      encoding: 'utf8',
      timeout: commandTimeout,
    })
    if (result.error) throw result.error
    return { status: result.status, logs: result.stdout + result.stderr }
  }

  it('SQLite のマイグレーションで DB ファイル名を出力しない', () => {
    const { status, logs } = run('scripts/migrate.ts', `file:./${dbName}.db`)

    expect(status, logs).toBe(0)
    expect(existsSync(join(cwd, 'prisma', `${dbName}.db`))).toBe(true)
    expect(logs).toMatch(/provider\s*→\s*sqlite/)
    expect(logs).not.toContain(dbName)
  }, testTimeout)

  it.each(['postgresql', 'mysql'])('%s の接続失敗時に接続情報を出力しない', (provider) => {
    const url = `${provider}://${dbUser}:${dbPassword}@${dbAddress}/${dbName}?connect_timeout=1`
    const { status, logs } = run('scripts/migrate.ts', url)

    expect(status, logs).toBe(1)
    expect(logs).toContain(`provider → ${provider}`)
    for (const value of [url, dbUser, dbPassword, dbAddress, dbName]) {
      expect(logs).not.toContain(value)
    }
    expect(logs).toMatch(/db push/)
  }, testTimeout)

  it('起動時の DB 初期化失敗を固定メッセージで出力する', () => {
    const { status, logs } = run('server/index.ts', `file:${join(cwd, `${dbName}.db`)}`)

    expect(status, logs).toBe(1)
    expect(logs).toContain('database initialization failed')
    expect(logs).not.toContain(dbName)
    expect(logs).not.toContain('PrismaClientKnownRequestError')
    expect(logs).not.toContain('PrismaClientInitializationError')
  }, testTimeout)
})
