// Throws if loaded before the fixture's setup file ran (APP_MODE unset), so a preload that
// tries it too early fails; test files, which load after setup, get it fine.
if (process.env.APP_MODE === undefined) throw new Error('poison-pkg: loaded before the setup file set APP_MODE');
export const ok = 1;
