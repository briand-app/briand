#!/usr/bin/env node
import { runCli } from '../scripts/briand-hooks.mjs';

runCli(process.argv.slice(2)).then(
  exitCode => {
    process.exit(exitCode ?? 0);
  },
  err => {
    const command = process.argv[2] || '';
    if (command === 'hook') {
      process.exit(0);
    }
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  },
);
