import { mkdirSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { mitosePool } from 'mitose'
const dir = join(os.tmpdir(), 'mitose-fixtures-basic')
mkdirSync(dir, { recursive: true })
export default defineConfig({ test: { include: ['tests/**/*.test.{ts,tsx}'], globals: true, setupFiles: ['./tests/setup.ts'], pool: mitosePool({ manifest: join(dir, 'mt-manifest.json') }) } })
