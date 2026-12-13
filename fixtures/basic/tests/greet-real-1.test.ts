import { test, expect } from 'vitest'
import { welcome } from '../src/uses-greet'
test('real module when nothing is mocked', () => { expect(welcome('x')).toBe('HELLO X') })
