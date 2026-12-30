import { configDotenv } from 'dotenv'

export function configureDatabaseUrl(): string {
  if (process.env.DATABASE_URL === undefined) {
    const { parsed } = configDotenv({ path: 'prisma/.env', processEnv: {} })
    process.env.DATABASE_URL = parsed?.DATABASE_URL ?? 'file:../data/app.db'
  }
  return process.env.DATABASE_URL
}
