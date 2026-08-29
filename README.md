# CLI Chat View for VS Code

CLI Chat View is an unofficial VS Code interface for the Codex CLI already installed on your computer. It gives the CLI a focused chat screen with searchable conversation history while keeping Codex as the engine underneath.

Unofficial community project. Not affiliated with, endorsed by, or sponsored by OpenAI. This extension interoperates with Codex CLI and is not the official Codex IDE extension.

## Why it exists

The Codex CLI is powerful, but a terminal-first interface can feel unfamiliar. This extension provides a simpler chat layout without replacing the CLI, creating another account, or storing a second copy of your conversations.

## Features

- Full-width chat interface that automatically hides the usual VS Code sidebars and panels when opened
- Searchable history from existing Codex CLI, VS Code, exec, and app-server chats
- New chat and Continue last actions
- Streaming assistant messages, command output, and file-change activity
- Exact one-time approval cards for commands, network requests, permissions, and file changes
- In-chat questions when Codex needs a choice
- Stop control for an active turn
- Terminal fallback that launches the interactive Codex CLI

## Safety choices

- Uses the installed `codex app-server --stdio` process
- Reuses the existing Codex login, settings, sandbox, and saved conversations
- The extension itself does not add telemetry, API-key forms, third-party AI providers, or another transcript database
- Disables approval when the exact requested action or complete file change cannot be shown
- Stops the app-server connection if a pending approval is abandoned by closing the chat tab
- Runs only in trusted VS Code workspaces and accepts a machine-level Codex executable path only

The Codex CLI and any tools you configure may make network requests under their own settings and terms. This extension does not change those settings.

## Requirements

- Visual Studio Code 1.135.0 or newer
- The [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) installed and available on `PATH`
- A working Codex CLI sign-in

Version 0.1.0 has been tested with Codex CLI 0.151.0 on Windows. The executable resolver also includes Linux and macOS paths, but those platforms have not yet received the same live verification. Windows npm installations are resolved to the native `codex.exe` behind the command wrapper.

## Install a packaged release

1. Download the `.vsix` file from the repository's Releases page.
2. In VS Code, open **Extensions**.
3. Open the Extensions menu and choose **Install from VSIX...**.
4. Select the downloaded file.
5. Open the folder where you want Codex to work.

Run **Open CLI Chat View** from the Command Palette, or press `Ctrl+Alt+C` on Windows and Linux. On macOS, press `Cmd+Alt+C`.

Set `codexCliChat.openOnStartup` to `true` if you want the chat to open automatically for a workspace.

## Build from source

Building requires Node.js 22 or newer. The lockfile pins the development toolchain.

```text
npm ci
npm test
npm run smoke
npm run package
code --install-extension dist/cli-chat-view-0.1.0.vsix
```

The smoke test requires an installed, signed-in Codex CLI. It initializes the app server, lists saved conversations, and reads one conversation. It does not start a model turn.

## Current scope

The first release intentionally omits chat deletion, archiving, import and export, model settings, sandbox settings, and interactive MCP app forms. Use the terminal fallback when an unsupported interaction appears.

## How it works

The extension communicates with the official [Codex App Server](https://learn.chatgpt.com/docs/app-server) over JSONL on standard input and output. The app server provides conversation history, streaming events, tool activity, approvals, and user-input requests.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Please follow [SECURITY.md](SECURITY.md) for vulnerability reports and never include private Codex chats or credentials in a public issue.

## License

MIT. See [LICENSE](LICENSE).

The OpenAI and Codex names are owned by OpenAI. The MIT license covers this project's code, not OpenAI's marks.
