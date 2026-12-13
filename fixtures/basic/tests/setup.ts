import 'expect-ext';
process.env.APP_MODE = 'from-setup';
vi.mock('../src/guard', () => ({}));
