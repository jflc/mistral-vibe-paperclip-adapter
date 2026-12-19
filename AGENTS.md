# Repository Guidelines

## Project Structure & Module Organization

This standalone TypeScript adapter runs Mistral Vibe CLI on the Paperclip host.

- `src/index.ts` and `src/metadata.ts` define the package entry point and adapter metadata.
- `src/server/` contains the server adapter, configuration validation, process execution, environment diagnostics, session management, skill mounting, and export parsing.
- `src/ui-parser.ts` parses streaming transcripts and must remain browser-safe.
- `test/*.test.ts` contains unit and integration tests. `test/fixtures/fake-vibe.mjs` simulates the Vibe executable.
- `dist/` contains generated JavaScript and type declarations. `README.md` documents installation and configuration.

## Build, Test, and Development Commands

Use Node.js 24.11.0 or newer.

- `npm ci` installs dependencies from the lockfile.
- `npm run typecheck` checks source and test types without emitting files.
- `npm test` runs the full test suite.
- `npm run build` cleans and rebuilds `dist/` with TypeScript.
- `npm run check` runs type checking, tests, and the build. Run it before submitting changes.

For local integration testing, build the adapter and install its absolute repository path through Paperclip's Adapter Manager. Use an authenticated Vibe CLI that supports the required flags in `README.md`.

## Coding Style & Naming Conventions

Use strict TypeScript, two-space indentation, double quotes, semicolons, and trailing commas in multiline objects. Follow the existing `camelCase` function and variable names, `PascalCase` types, and lowercase module filenames. Use ES modules with `.js` extensions in relative imports and type-only imports where appropriate. No dedicated formatter or linter is configured.

## Testing Guidelines

Tests use `node:test` and `node:assert/strict`, executed through `tsx`. Name files `<module>.test.ts` and give cases descriptive behavior-based names. Run an individual suite with `npx tsx --test test/session.test.ts`. Use the fake CLI and temporary directories for execution tests, with no live model API calls. Cover changed behavior and edge cases, particularly session retry, secret redaction, and cleanup. No numerical coverage threshold is configured.

## Commit & Pull Request Guidelines

Follow the recent commit convention of concise, imperative messages such as `feat: add session validation`. Keep commits focused. Describe behavior changes and verification in pull requests, link relevant issues, and update configuration documentation when necessary.

## Security & Configuration

Use a dedicated `vibeHome` per agent and Paperclip secret environment references for credentials. Preserve execution limits, approval policies, skill ownership checks, and sanitized export handling.
