import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const crate = 'crates/threeik-core';
const target = 'wasm32-unknown-unknown';
execFileSync(
  'cargo',
  [
    'build',
    '--locked',
    '--release',
    '--target',
    target,
    '--manifest-path',
    crate + '/Cargo.toml',
    '--target-dir',
    crate + '/target',
  ],
  { stdio: 'inherit' },
);
const bytes = readFileSync(crate + '/target/' + target + '/release/threeik_core.wasm');
writeFileSync('src/fullbody/kernel.js', "export default '" + bytes.toString('base64') + "'\n");
