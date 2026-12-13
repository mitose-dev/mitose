import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['tests/**/*.test.{ts,tsx}'], globals: true, setupFiles: ['./tests/setup.ts'] } })
