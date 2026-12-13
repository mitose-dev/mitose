import { test } from 'vitest';
test('child dies mid-test', async () => { await new Promise((r) => setTimeout(r, 200)); process.abort(); });
