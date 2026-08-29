'use strict';

const fs = require('node:fs');
const extensionManifest = require('../package.json');

const port = Number(process.argv[2]);
const screenshotPath = process.argv[3] || '';

if (!Number.isInteger(port) || port <= 0) {
  throw new Error('Usage: node inspect-cdp.js <port> [screenshot-path]');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let nextId = 1;

    socket.addEventListener('error', () => reject(new Error('CDP websocket connection failed.')), { once: true });
    socket.addEventListener(
      'open',
      () => {
        socket.addEventListener('message', (event) => {
          const message = JSON.parse(String(event.data));
          if (!message.id || !pending.has(message.id)) return;
          const item = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) item.reject(new Error(message.error.message));
          else item.resolve(message.result);
        });
        resolve({
          close: () => socket.close(),
          send(method, params = {}) {
            const id = nextId++;
            return new Promise((resolveRequest, rejectRequest) => {
              pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
              socket.send(JSON.stringify({ id, method, params }));
            });
          },
        });
      },
      { once: true },
    );
  });
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await response.json();
  const extensionId = `${extensionManifest.publisher}.${extensionManifest.name}`;
  const webview = targets.find(
    (target) => target.type === 'iframe' && String(target.url || '').includes(`extensionId=${extensionId}`),
  );
  const page =
    targets.find((target) => target.type === 'page' && String(target.title || '').includes('CLI Chat View')) ||
    targets.find((target) => target.type === 'page');
  if (!webview || !page) {
    throw new Error('The CLI Chat View webview target was not available.');
  }

  const webviewClient = await connect(webview.webSocketDebuggerUrl);
  const evaluation = await webviewClient.send('Runtime.evaluate', {
    expression: `(() => {
      const outer = document;
      const inner = outer.querySelector('iframe')?.contentDocument;
      const doc = inner || outer;
      return ({
      title: doc.title,
      readyState: doc.readyState,
      heading: doc.querySelector('h1')?.textContent || '',
      connection: doc.querySelector('#connection-label')?.textContent || '',
      status: doc.querySelector('#run-status')?.textContent || '',
      historyRows: doc.querySelectorAll('.thread-row').length,
      hasComposer: Boolean(doc.querySelector('#message-input')),
      bodyWidth: doc.body?.getBoundingClientRect().width || 0,
      bodyHeight: doc.body?.getBoundingClientRect().height || 0,
      horizontalOverflow: (doc.documentElement?.scrollWidth || 0) > (doc.documentElement?.clientWidth || 0),
      errorsVisible: Array.from(doc.querySelectorAll('.notice-card')).map((node) => node.textContent || ''),
      bodyText: (doc.body?.innerText || '').slice(0, 1_000),
      htmlSnippet: (doc.body?.innerHTML || '').slice(0, 2_000),
      frames: Array.from(outer.querySelectorAll('iframe')).map((frame) => ({
        src: frame.src,
        title: frame.title,
        name: frame.name
      }))
    });
    })()`,
    returnByValue: true,
  });

  if (screenshotPath) {
    const pageClient = await connect(page.webSocketDebuggerUrl);
    await pageClient.send('Page.enable');
    const screenshot = await pageClient.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    pageClient.close();
  }
  webviewClient.close();

  process.stdout.write(
    `${JSON.stringify({
      pageTitle: page.title,
      webview: evaluation?.result?.value || null,
      screenshotPath: screenshotPath || null,
    })}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
