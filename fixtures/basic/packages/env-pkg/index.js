// reads an env var that the setup file sets, while loading
export const mode = process.env.APP_MODE ?? 'unset';
