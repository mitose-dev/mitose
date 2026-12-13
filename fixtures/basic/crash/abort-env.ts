// a test environment whose teardown crashes the process (runs after Vitest sends "stop")
export default { name: 'abort-env', viteEnvironment: 'ssr', setup() { return { teardown() { process.abort(); } }; } };
