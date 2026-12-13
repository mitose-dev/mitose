import { mkdirSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { mitosePool } from 'mitose'
const dir = join(os.tmpdir(), 'mitose-fixtures-basic')
mkdirSync(dir, { recursive: true })
export default defineConfig({ test: { include: ['crash/**/*.test.ts'], pool: process.env.STOCK ? 'forks' : mitosePool({ manifest: join(dir, 'crash-manifest.json') }) } })
