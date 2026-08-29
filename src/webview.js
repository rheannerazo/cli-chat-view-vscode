'use strict';

const crypto = require('crypto');

function getWebviewHtml(webview, extensionUri, vscode) {
  const nonce = crypto.randomBytes(18).toString('base64');
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'styles.css'));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'app.js'));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    "img-src data:",
    "connect-src 'none'",
    "font-src 'none'",
  ].join('; ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="${styleUri}">
    <title>CLI Chat View</title>
  </head>
  <body>
    <div class="app-shell">
      <aside class="history-pane" aria-label="Codex chats">
        <header class="brand">
          <div>
            <h1>Codex</h1>
            <p>Using your Codex CLI</p>
          </div>
          <button type="button" class="quiet compact" id="refresh" aria-label="Refresh previous chats">Refresh</button>
        </header>

        <nav class="chat-actions" aria-label="Chat actions">
          <button type="button" class="primary" id="new-chat">New chat</button>
          <button type="button" id="continue-last">Continue last</button>
        </nav>

        <label class="search">
          <span class="sr-only">Search previous chats</span>
          <input id="search" type="search" placeholder="Search previous chats" autocomplete="off">
        </label>

        <section class="history-section" aria-labelledby="previous-chats-heading">
          <h2 id="previous-chats-heading">Previous chats</h2>
          <div class="history-loading" id="history-loading" aria-live="polite">Connecting to Codex...</div>
          <ol class="thread-list" id="thread-list"></ol>
        </section>

        <footer class="connection-status" aria-live="polite">
          <strong id="connection-label">Connecting to Codex...</strong>
          <small id="connection-version"></small>
          <button type="button" class="quiet" id="reconnect" hidden>Reconnect</button>
          <button type="button" class="quiet" id="terminal-fallback">Open terminal version</button>
        </footer>
      </aside>

      <main class="chat-pane">
        <header class="chat-header">
          <div class="chat-heading">
            <h2 id="chat-title" tabindex="-1">New chat</h2>
            <p id="workspace-label">Working in this VS Code folder</p>
          </div>
          <output class="run-status" id="run-status">Connecting to Codex...</output>
        </header>

        <section class="transcript" id="transcript" aria-label="Chat transcript" aria-busy="false">
          <ol class="messages" id="messages"></ol>
          <button type="button" class="jump-latest" id="jump-latest" hidden>Jump to latest</button>
        </section>

        <section class="empty-state" id="empty-state">
          <h3>What would you like Codex to do?</h3>
          <p id="empty-description">Start a new chat or choose one of your previous Codex CLI chats.</p>
        </section>

        <form class="composer" id="composer">
          <label class="sr-only" for="message-input">Message Codex</label>
          <textarea
            id="message-input"
            rows="1"
            maxlength="100000"
            placeholder="Ask Codex to work in this folder..."
          ></textarea>
          <div class="composer-footer">
            <p id="composer-help">Enter to send, Shift+Enter for a new line</p>
            <button type="submit" class="send" id="send">Send</button>
          </div>
        </form>
      </main>

      <div class="sr-only" aria-live="polite" id="announcer"></div>
    </div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}

module.exports = { getWebviewHtml };
