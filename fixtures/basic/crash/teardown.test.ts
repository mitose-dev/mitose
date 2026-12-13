// @vitest-environment ./crash/abort-env.ts
import { test, expect } from 'vitest';
test('passes, then the process dies in teardown', () => expect(1).toBe(1));
