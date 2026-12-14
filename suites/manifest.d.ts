// Types for a suite manifest. suites/schema.json is the source of truth; keep the two in
// step (harness/test/validate.test.mjs checks that every schema property appears here).

/** A relative path without '..'. */
export type RelativePath = string;

export interface SuiteManifest {
  $schema?: string;
  /** Lowercase letters, digits and dashes. */
  name: string;
  description?: string;
  /** public: cloned from a public repo, manifest committed. private: local checkout, manifest outside the repo. */
  visibility: 'public' | 'private';
  source: Source;
  /** Where the run command starts, relative to the checkout root. */
  cwd: RelativePath;
  packageManager: PackageManager;
  vitest: VitestSpec;
  overlay: Overlay;
  run: Run;
  exclude?: Exclusion[];
  expected: Expected;
  /** Each arm as its difference from stock. Must contain "stock", which sets nothing. */
  arms: Record<string, Arm>;
}

export interface Source {
  /** https clone URL. Public suites only. */
  repo?: string;
  /** Absolute path (or ~/...) of a local checkout. Private suites only. */
  path?: string;
  /** Full 40-character commit SHA. */
  commit: string;
}

export interface PackageManager {
  name: 'pnpm';
  /** Exact version, e.g. "12.18.0". */
  version: string;
  /** Arguments for installing, run with exactly `version` at the checkout root (corepack pnpm@<version>, or pnpm with <version>). Public suites only. */
  install?: string[];
}

export interface VitestSpec {
  /** Exact Vitest version that must be installed. */
  version: string;
  /** Directory Vitest runs in, relative to the checkout root. Defaults to cwd. */
  root?: RelativePath;
}

export interface Overlay {
  /** Template, relative to the manifest's directory. */
  template: RelativePath;
  /** Where prepare writes the filled template, relative to the checkout root. */
  target: RelativePath;
}

export interface Run {
  /** Command up to and including `vitest run`. */
  command: string[];
  /** Passed as --project <name>. */
  projects?: string[];
  /** List of test files, relative to the manifest's directory; entries are relative to vitest.root. */
  files?: RelativePath;
  /** Extra CLI arguments for every arm. `{overlay}` is replaced by the overlay's absolute path. */
  args?: string[];
  /** Extra environment for every arm. Not for secrets. */
  env?: Record<string, string>;
}

export interface Exclusion {
  /** Glob, passed as --exclude. */
  files: string;
  reason: string;
}

export interface Expected {
  tests: number;
  files?: number;
}

export interface Arm {
  description?: string;
  env?: Record<string, string>;
  args?: string[];
}

/** Machine-dependent settings, supplied by the run environment, never by a manifest. */
export interface RunEnvironment {
  /** Prefix for the whole command, e.g. a wrapper that pins CPUs. */
  wrapper: string[];
  /** Extra CLI arguments, e.g. a worker count. */
  args: string[];
  env: Record<string, string>;
}
