// Reads an env var at load that nothing in the fixture sets.
export const region = process.env.MT_REGION ?? 'none';
