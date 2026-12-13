// Extends the global `expect` while loading, like jest-dom does: needs Vitest's globals.
globalThis.expect.extend({
  toBeFoo(received) {
    const pass = received === 'foo';
    return { pass, message: () => `expected ${JSON.stringify(received)}${pass ? ' not' : ''} to be "foo"` };
  },
});
