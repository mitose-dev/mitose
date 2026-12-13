import { test, expect, vi } from 'vitest'
vi.mock('../src/greet', () => ({ greet: () => 'mocked' }))
import { guarded } from '../src/uses-guard'
test('importer of a neutral mock still sees a per-file mock', () => { expect(guarded('x')).toBe('mocked#1') })
