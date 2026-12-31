'use strict';

const { FILES, FORBIDDEN, OUT_DIR } = require('./fetch-clang-wasm');
const { validateArtifacts } = require('./clang-artifact-utils');

function main() {
  const errors = validateArtifacts(OUT_DIR, FILES, FORBIDDEN, true);
  if (errors.length) {
    console.error('Clang WASM artifact preflight failed:');
    for (const error of errors) console.error(`- ${error}`);
    console.error('\nRun `npm run fetch-clang` to install the pinned toolchain.');
    process.exitCode = 1;
    return;
  }
  console.log(`Clang WASM artifact preflight passed (${OUT_DIR}).`);
}

if (require.main === module) main();
module.exports = { main };
