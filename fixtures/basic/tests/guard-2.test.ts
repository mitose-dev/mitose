import { test, expect } from 'vitest'
import { guarded } from '../src/uses-guard'
test('guarded module loads behind an empty setup mock, fresh state per file', () => { expect(guarded('x')).toBe('hello x#1') })
