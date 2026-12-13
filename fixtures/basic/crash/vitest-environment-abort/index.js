// A test environment whose teardown crashes the process. A package, not a file path: Vitest
// 5 reads `@vitest-environment <name>` only for bare names, as `vitest-environment-<name>`.
export default { name: 'abort', viteEnvironment: 'ssr', setup() { return { teardown() { process.abort(); } }; } };
