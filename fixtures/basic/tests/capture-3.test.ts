import { test, expect } from 'vitest';
import { mode } from 'env-pkg';
import { ssr } from 'ssr-pkg';
import { hasTimeStamp, log } from 'console-pkg';
test('global expect extended at load', () => { (expect('foo') as any).toBeFoo(); });
test('env set by setup file is seen', () => { expect(mode).toBe('from-setup'); });
test('SSR as Vitest sets it', () => { expect(ssr).toBe('1'); });
test('console shape as in a run', () => { expect(hasTimeStamp).toBe(false); log('captured console still works'); });
