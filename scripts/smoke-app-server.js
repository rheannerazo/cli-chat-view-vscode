'use strict';

const { CodexAppServer } = require('../src/codex-app-server');

async function main() {
  const server = new CodexAppServer({
    cwd: process.cwd(),
    clientVersion: '0.1.0-smoke',
  });

  let warnings = 0;
  server.on('protocolWarning', () => {
    warnings += 1;
  });

  try {
    const info = await server.start();
    const history = await server.request(
      'thread/list',
      {
        limit: 3,
        sortKey: 'recency_at',
        sortDirection: 'desc',
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
        archived: false,
      },
      60_000,
    );

    const threads = Array.isArray(history?.data) ? history.data : [];
    if (threads[0]?.id) {
      const read = await server.request(
        'thread/read',
        { threadId: threads[0].id, includeTurns: false },
        30_000,
      );
      if (read?.thread?.id !== threads[0].id) {
        throw new Error('thread/read returned the wrong thread.');
      }
      const turns = await server.request(
        'thread/turns/list',
        {
          threadId: threads[0].id,
          limit: 1,
          sortDirection: 'asc',
          itemsView: 'full',
        },
        30_000,
      );
      if (!Array.isArray(turns?.data)) {
        throw new Error('thread/turns/list did not return a turn list.');
      }
    }

    process.stdout.write(
      `${JSON.stringify({
        connected: true,
        version: info.version,
        historyCount: threads.length,
        historyReadable: threads.length === 0 || Boolean(threads[0]?.id),
        protocolWarnings: warnings,
      })}\n`,
    );
  } finally {
    server.stop();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
