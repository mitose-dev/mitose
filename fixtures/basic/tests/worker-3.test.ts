import { test, expect } from 'vitest'
import { workerAtLoad } from '../src/reads-worker'
import { guarded } from '../src/uses-guard'
test('a module reading the worker id at load sees this file\'s worker', () => { expect(workerAtLoad).toBe(process.env.VITEST_WORKER_ID); expect(guarded('y')).toBe('hello y#1') })
