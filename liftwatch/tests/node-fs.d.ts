// Minimal typing for the one Node API the tests use to read binary files (no @types/node).
declare module 'node:fs' {
  export function readFileSync(path: string | URL): Uint8Array;
}
