import { test, expect, vi } from 'vitest'
vi.mock('../src/greet', () => ({ greet: () => 'mocked' }))
vi.mock('date-fns', () => ({ format: () => 'MOCKED-DATE' }))
import { welcome } from '../src/uses-greet'
import { format } from 'date-fns'
test('local mock applies', () => { expect(welcome('x')).toBe('MOCKED') })
test('node_modules mock applies', () => { expect(format(new Date(), 'yyyy')).toBe('MOCKED-DATE') })
