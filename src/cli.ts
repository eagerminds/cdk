#!/usr/bin/env node
import { run } from './cli/main.js';

process.exitCode = run(process.argv.slice(2));
