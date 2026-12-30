import { PrismaClient } from '@prisma/client'
import { configureDatabaseUrl } from './database-url'

configureDatabaseUrl()

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient }

export const prisma = globalForPrisma.prisma ?? new PrismaClient({
  log: process.env.LOG_LEVEL === 'trace' ? ['query'] : [],
})

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma
