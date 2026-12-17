#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };

if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-v')) {
  process.stdout.write(`${pkg.version}\n`);
  process.exit(0);
}

const [NodeRuntime, NodeServices, Effect, FetchHttpClient, Layer, Stdio, app, servers, output] =
  await Promise.all([
    import('@effect/platform-node/NodeRuntime'),
    import('@effect/platform-node/NodeServices'),
    import('effect/Effect'),
    import('effect/http/FetchHttpClient'),
    import('effect/Layer'),
    import('effect/Stdio'),
    import('./app.ts'),
    import('./mail/servers.ts'),
    import('./output.ts'),
  ]);

const layer = Layer.mergeAll(FetchHttpClient.layer, servers.MailServers.layerTls, app.CliLayer);
Stdio.Stdio.use(({ args }) =>
  Effect.flatMap(args, output.runCommand(app.cli, { version: pkg.version })),
).pipe(Effect.provide(layer.pipe(Layer.provideMerge(NodeServices.layer))), NodeRuntime.runMain);
