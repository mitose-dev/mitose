// like @testing-library/jest-dom: extends the global expect while loading
expect.extend({ toBeFoo(received) { return { pass: received === 'foo', message: () => `expected ${received} to be foo` }; } });
export const loaded = true;
