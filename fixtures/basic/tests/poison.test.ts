import { test, expect } from 'vitest';
import { ok } from 'poison-pkg';
import { region } from 'region-pkg';
test('poison-pkg loads', () => { expect(ok).toBe(1); });
test('region read at load matches the run', () => { expect(region).toBe(process.env.MT_REGION ?? 'none'); });
