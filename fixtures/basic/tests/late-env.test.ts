import { test, expect } from 'vitest';
import { ssr } from 'ssr-pkg';
// writes inside a test body, after imports: must not stop ssr-pkg from being preloaded
test('late write', () => { const c = process.env.SSR; process.env.SSR = 'x'; expect(ssr).toBe('1'); process.env.SSR = c; });
