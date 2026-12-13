import { test, expect } from 'vitest'
import { z } from 'zod'
import { format } from 'date-fns'
import { next } from '../src/counter'
import { next as extNext } from 'state-pkg'
test('module state starts fresh 23', () => { expect(next()).toBe(1); expect(extNext()).toBe(1); (globalThis as any).leak23 = 1; expect(Object.keys(globalThis).filter(k => k.startsWith('leak')).length).toBe(1) })
test('work 23', () => { const S = z.object({ a: z.string(), n: z.number() }); for (let k = 0; k < 200; k++) S.parse({ a: 'x' + k, n: k }); expect(format(new Date(2000, 5, 15), 'yyyy')).toBe('2000') })
