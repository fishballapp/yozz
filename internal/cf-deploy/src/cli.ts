#!/usr/bin/env node
import { parseCliArgs, runDeploy, runExec, runMigrate } from './deploy.ts';

const command = parseCliArgs(process.argv.slice(2));

if (command.kind === 'deploy') {
  await runDeploy(command);
} else if (command.kind === 'migrate') {
  await runMigrate(command);
} else {
  await runExec(command);
}
