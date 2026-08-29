# Contributing

Thanks for helping improve CLI Chat View.

## Before opening a pull request

1. Keep the extension backed by the installed Codex CLI and app-server protocol.
2. Do not add API-key forms, telemetry, third-party AI providers, or a separate transcript database.
3. Preserve exact approval previews. If an action cannot be displayed completely, the interface must keep approval disabled.
4. Run `npm test` and `npm run smoke` locally.
5. Never include credentials, private chat content, personal paths, or workspace data in tests, screenshots, or issues.

The smoke test is read-only. It connects to the installed Codex app server, lists saved chats, and reads one chat without starting a model turn.
