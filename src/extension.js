'use strict';

const crypto = require('crypto');
const path = require('path');
const vscode = require('vscode');
const { CodexAppServer } = require('./codex-app-server');
const {
  flattenThread,
  flattenTurns,
  exactNetworkTarget,
  isCompleteFileReview,
  normalizeLegacyFileChanges,
  normalizeFileChanges,
  toThreadSummary,
  toViewItem,
  workspaceName,
} = require('./thread-view-model');
const { getWebviewHtml } = require('./webview');

const EXTENSION_VERSION = '0.1.0';
const HISTORY_SOURCES = ['cli', 'vscode', 'exec', 'appServer'];

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || 'Unknown error');
}

function approvalKey(requestId) {
  return String(requestId);
}

function nonNullObject(value) {
  const output = {};
  if (!value || typeof value !== 'object') {
    return output;
  }
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && item !== undefined) {
      output[key] = item;
    }
  }
  return output;
}

function exactActionText(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return JSON.stringify(value, null, 2);
  }
  if (value && typeof value === 'object') {
    return JSON.stringify(value, null, 2);
  }
  return '';
}

function fileReviewKey(threadId, itemId) {
  return `${String(threadId || '')}:${String(itemId || '')}`;
}

class CodexCliChatController {
  constructor(context) {
    this.context = context;
    this.panel = null;
    this.server = null;
    this.serverDisposables = [];
    this.threads = [];
    this.threadById = new Map();
    this.selectedThreadId = null;
    this.loadedThreadIds = new Set();
    this.pendingServerRequests = new Map();
    this.fileChangeReviews = new Map();
    this.activeTurn = null;
    this.turnStarting = false;
    this.stopRequested = false;
    this.turnsCompletedWhileStarting = new Set();
    this.connectPromise = null;
    this.connectionGeneration = 0;
    this.refreshPromise = null;
    this.restoreSelectionOnNextHistory = true;

    const workspaceFolders = vscode.workspace.workspaceFolders || [];
    const workspaceFolder = workspaceFolders.length === 1 ? workspaceFolders[0] : null;
    this.workspacePath = workspaceFolder?.uri.fsPath || '';
    this.workspaceName = workspaceFolder?.name || 'No single folder selected';
    this.workspaceProblem =
      workspaceFolders.length === 0
        ? 'Open one folder in VS Code before starting a new Codex chat.'
        : workspaceFolders.length > 1
          ? 'This window has multiple folders. Open the folder you want in its own VS Code window before starting a new chat.'
          : '';
    this.serverCwd = this.workspacePath || process.cwd();
  }

  open() {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One, false);
      this.focusChatLayout();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'codexCliChat.home',
      'CLI Chat View',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
      },
    );
    this.panel.webview.html = getWebviewHtml(this.panel.webview, this.context.extensionUri, vscode);
    this.panel.onDidDispose(
      () => {
        this.panel = null;
        this.handlePanelClosed();
      },
      null,
      this.context.subscriptions,
    );
    this.panel.webview.onDidReceiveMessage(
      (message) => this.handleWebviewMessage(message),
      null,
      this.context.subscriptions,
    );
    this.focusChatLayout();
  }

  focusChatLayout() {
    for (const command of [
      'workbench.action.closeSidebar',
      'workbench.action.closeAuxiliaryBar',
      'workbench.action.closePanel',
    ]) {
      vscode.commands.executeCommand(command).then(undefined, () => undefined);
    }
  }

  post(message) {
    if (!this.panel) {
      return;
    }
    this.panel.webview.postMessage(message).then(undefined, () => undefined);
  }

  handlePanelClosed() {
    const pendingRequestCount = this.pendingServerRequests.size;
    const declinedRequests = this.declinePendingRequestsOnClose();
    if (pendingRequestCount > 0) {
      this.disconnectServer();
      vscode.window.showInformationMessage(
        `${declinedRequests || pendingRequestCount} pending Codex ${pendingRequestCount === 1 ? 'request was' : 'requests were'} closed, and the Codex connection was stopped safely.`,
      );
      return;
    }
    if (!this.activeTurn && !this.turnStarting && this.pendingServerRequests.size === 0) {
      this.disconnectServer();
      return;
    }
    const message = 'Codex is still working. Reopen CLI Chat View to watch or stop it.';
    vscode.window
      .showInformationMessage(message, 'Reopen Chat')
      .then((choice) => {
        if (choice === 'Reopen Chat') this.open();
      });
  }

  declinePendingRequestsOnClose() {
    let declined = 0;
    for (const [key, request] of Array.from(this.pendingServerRequests.entries())) {
      if (!this.server?.ready) {
        this.pendingServerRequests.delete(key);
        continue;
      }
      try {
        if (request.method === 'item/tool/requestUserInput') {
          this.resolveQuestion(key, {});
        } else {
          this.resolveApproval(key, false);
        }
        declined += 1;
      } catch (error) {
        this.outputChannel().appendLine(`Could not decline pending request ${key}: ${errorMessage(error)}`);
        this.pendingServerRequests.delete(key);
      }
    }
    return declined;
  }

  postWorkspace() {
    this.post({
      type: 'workspace',
      path: this.workspacePath,
      name: this.workspaceName,
      problem: this.workspaceProblem,
      canStartNew: Boolean(this.workspacePath),
    });
  }

  postError(error) {
    this.post({ type: 'error', message: errorMessage(error) });
  }

  async handleWebviewMessage(message) {
    if (!message || typeof message.type !== 'string') {
      return;
    }

    try {
      switch (message.type) {
        case 'ready':
          this.postWorkspace();
          await this.connectAndLoad();
          await this.repostPendingRequests();
          break;
        case 'refresh':
          await this.refreshThreads(false);
          break;
        case 'selectThread':
          if (typeof message.threadId === 'string') {
            await this.selectThread(message.threadId);
          }
          break;
        case 'newChat':
          this.selectedThreadId = null;
          this.postBackgroundRunStatus();
          break;
        case 'continueLast':
          if (!this.threads.length) {
            await this.refreshThreads(false);
          }
          if (this.threads[0]?.id) {
            await this.selectThread(this.threads[0].id);
          }
          break;
        case 'sendMessage':
          if (typeof message.text === 'string') {
            await this.sendMessage(message.text);
          }
          break;
        case 'interrupt':
          await this.interruptTurn();
          break;
        case 'resolveApproval':
          if (message.requestId !== undefined && (message.action === 'allowOnce' || message.action === 'deny')) {
            this.resolveApproval(message.requestId, message.action === 'allowOnce');
          }
          break;
        case 'resolveQuestion':
          if (message.requestId !== undefined && message.answers && typeof message.answers === 'object') {
            this.resolveQuestion(message.requestId, message.answers);
          }
          break;
        case 'reconnect':
          await this.reconnect();
          break;
        case 'openTerminal':
          this.openTerminalFallback();
          break;
        case 'copyText':
          if (typeof message.text === 'string' && message.text.length <= 200_000) {
            await vscode.env.clipboard.writeText(message.text);
            this.post({ type: 'copied' });
          }
          break;
        case 'openLink':
          if (typeof message.url === 'string' && /^https?:\/\//iu.test(message.url)) {
            await vscode.env.openExternal(vscode.Uri.parse(message.url, true));
          }
          break;
        default:
          break;
      }
    } catch (error) {
      this.postError(error);
      this.postBackgroundRunStatus();
    }
  }

  createServer() {
    const configuredPath = vscode.workspace.getConfiguration('codexCliChat').get('codexPath', '');
    const server = new CodexAppServer({
      cwd: this.serverCwd,
      codexPath: configuredPath,
      clientVersion: EXTENSION_VERSION,
    });
    this.server = server;
    const whenCurrent = (callback) => (...args) => {
      if (this.server === server) callback(...args);
    };
    server.on('notification', whenCurrent((message) => this.handleNotification(message)));
    server.on('serverRequest', whenCurrent((message) => this.handleServerRequest(message)));
    server.on('stderr', whenCurrent((text) => this.handleServerLog(text)));
    server.on('protocolWarning', whenCurrent((text) => this.outputChannel().appendLine(text)));
    server.on('processError', whenCurrent((error) => this.outputChannel().appendLine(errorMessage(error))));
    server.on('exit', whenCurrent((event) => this.handleServerExit(event)));
    return server;
  }

  outputChannel() {
    if (!this._outputChannel) {
      this._outputChannel = vscode.window.createOutputChannel('CLI Chat View');
      this.context.subscriptions.push(this._outputChannel);
    }
    return this._outputChannel;
  }

  handleServerLog(text) {
    const value = String(text || '').trim();
    if (value) {
      this.outputChannel().appendLine(value);
    }
  }

  async ensureServer() {
    if (!vscode.workspace.isTrusted) {
      throw new Error('Trust this VS Code folder before connecting it to the Codex CLI.');
    }
    if (this.server?.ready) {
      return this.server.connectionInfo();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const generation = this.connectionGeneration;
    const connectionPromise = (async () => {
      const server = this.server || this.createServer();
      const info = await server.start();
      if (this.server !== server || generation !== this.connectionGeneration) {
        throw new Error('The previous Codex connection was replaced.');
      }
      this.loadedThreadIds.clear();
      this.post({ type: 'connection', connected: true, ...info });
      return info;
    })();
    this.connectPromise = connectionPromise;

    try {
      return await connectionPromise;
    } catch (error) {
      if (generation === this.connectionGeneration) {
        this.post({ type: 'connection', connected: false, version: '', path: '' });
        this.post({ type: 'status', state: 'disconnected', message: 'Codex CLI disconnected' });
      }
      throw error;
    } finally {
      if (this.connectPromise === connectionPromise) {
        this.connectPromise = null;
      }
    }
  }

  async connectAndLoad() {
    this.post({ type: 'status', state: 'connecting', message: 'Connecting to Codex...' });
    await this.ensureServer();
    await this.refreshThreads(this.restoreSelectionOnNextHistory);
    this.restoreSelectionOnNextHistory = false;
    if (this.selectedThreadId && this.threadById.has(this.selectedThreadId)) {
      await this.selectThread(this.selectedThreadId);
    }
    this.postBackgroundRunStatus();
  }

  async repostPendingRequests() {
    for (const request of this.pendingServerRequests.values()) {
      if (request.method === 'item/tool/requestUserInput') {
        await this.presentQuestionRequest(request);
      } else {
        await this.presentApprovalRequest(request);
      }
    }
  }

  async request(method, params, timeoutMs) {
    await this.ensureServer();
    let attempt = 0;
    while (true) {
      try {
        return await this.server.request(method, params, timeoutMs);
      } catch (error) {
        const code = error?.rpcError?.code;
        if (code !== -32001 || attempt >= 2) {
          throw error;
        }
        attempt += 1;
        await delay(200 * 2 ** attempt + Math.floor(Math.random() * 120));
      }
    }
  }

  async refreshThreads(restoreSelection = false) {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }
    const generation = this.connectionGeneration;
    const refreshPromise = this.refreshThreadsInternal(restoreSelection, generation);
    this.refreshPromise = refreshPromise;
    try {
      return await refreshPromise;
    } finally {
      if (this.refreshPromise === refreshPromise) {
        this.refreshPromise = null;
      }
    }
  }

  async refreshThreadsInternal(restoreSelection, generation) {
    const configuredLimit = vscode.workspace.getConfiguration('codexCliChat').get('historyLimit', 150);
    const maxItems = Math.max(10, Math.min(500, Number(configuredLimit) || 150));
    const threads = [];
    const seen = new Set();
    let cursor = null;

    do {
      const response = await this.request(
        'thread/list',
        {
          cursor,
          limit: Math.min(100, maxItems - threads.length),
          sortKey: 'recency_at',
          sortDirection: 'desc',
          sourceKinds: HISTORY_SOURCES,
          archived: false,
        },
        60_000,
      );

      for (const thread of response?.data || []) {
        if (!seen.has(thread.id)) {
          seen.add(thread.id);
          threads.push(thread);
        }
        if (threads.length >= maxItems) {
          break;
        }
      }
      cursor = threads.length < maxItems ? response?.nextCursor || null : null;
    } while (cursor);

    if (generation !== this.connectionGeneration) {
      return;
    }
    this.threads = threads;
    this.threadById = new Map(threads.map((thread) => [thread.id, thread]));
    this.post({
      type: 'history',
      threads: threads.map(toThreadSummary),
      restoreSelection,
    });
  }

  async readThreadWithTurns(threadId) {
    const metadata = await this.request('thread/read', { threadId, includeTurns: false }, 30_000);
    try {
      const turns = await this.listTurns(threadId);
      return { ...metadata.thread, turns };
    } catch (paginationError) {
      try {
        const legacy = await this.request('thread/read', { threadId, includeTurns: true }, 60_000);
        return legacy.thread;
      } catch {
        throw paginationError;
      }
    }
  }

  async listTurns(threadId) {
    const turns = [];
    let cursor = null;
    let pageCount = 0;
    do {
      const response = await this.request(
        'thread/turns/list',
        {
          threadId,
          cursor,
          limit: 50,
          sortDirection: 'asc',
          itemsView: 'full',
        },
        60_000,
      );
      turns.push(...(response?.data || []));
      cursor = response?.nextCursor || null;
      pageCount += 1;
    } while (cursor && pageCount < 20);
    return turns;
  }

  async selectThread(threadId) {
    const knownThread = this.threadById.get(threadId);
    if (!knownThread) {
      throw new Error('That Codex chat is no longer in the current history list. Refresh and try again.');
    }

    this.selectedThreadId = threadId;
    this.post({ type: 'status', state: 'loading', message: 'Loading chat...' });
    const thread = await this.readThreadWithTurns(threadId);
    if (this.selectedThreadId !== threadId) {
      return;
    }
    const summary = toThreadSummary(thread);
    this.post({ type: 'conversation', thread: summary, messages: flattenThread(thread) });
    this.postBackgroundRunStatus();
  }

  async ensureThreadForSend() {
    if (!this.selectedThreadId) {
      if (!this.workspacePath) {
        throw new Error(this.workspaceProblem || 'Open one folder in VS Code before starting a new Codex chat.');
      }
      const response = await this.request(
        'thread/start',
        {
          cwd: this.workspacePath,
          serviceName: 'codex_cli_chat',
        },
        60_000,
      );
      const thread = response.thread;
      this.selectedThreadId = thread.id;
      this.loadedThreadIds.add(thread.id);
      this.threadById.set(thread.id, thread);
      this.post({ type: 'newConversation', thread: toThreadSummary(thread) });
      return thread.id;
    }

    if (!this.loadedThreadIds.has(this.selectedThreadId)) {
      try {
        await this.request(
          'thread/resume',
          { threadId: this.selectedThreadId, excludeTurns: true },
          60_000,
        );
        this.loadedThreadIds.add(this.selectedThreadId);
      } catch (error) {
        if (error?.rpcError?.code === -32600) {
          throw new Error(
            'This chat is open in another Codex window, so its history is read-only here. Close the other Codex window, then reconnect to continue it.',
          );
        }
        throw error;
      }
    }
    return this.selectedThreadId;
  }

  async sendMessage(rawText) {
    const text = String(rawText || '').trim();
    if (!text) {
      return;
    }
    if (text.length > 100_000) {
      throw new Error('That message is too long for this interface.');
    }
    if (this.activeTurn || this.turnStarting) {
      throw new Error('Codex is already working. Stop or wait for that chat before sending another message.');
    }

    this.turnStarting = true;
    this.stopRequested = false;
    this.turnsCompletedWhileStarting.clear();
    this.post({ type: 'status', state: 'running', message: 'Codex is working...' });
    let threadId;
    let response;
    try {
      threadId = await this.ensureThreadForSend();
      const clientMessageId = crypto.randomUUID();
      response = await this.request(
        'turn/start',
        {
          threadId,
          clientUserMessageId: clientMessageId,
          input: [{ type: 'text', text, text_elements: [] }],
        },
        60_000,
      );
    } catch (error) {
      this.turnStarting = false;
      this.stopRequested = false;
      this.turnsCompletedWhileStarting.clear();
      if (this.activeTurn) {
        this.postBackgroundRunStatus();
      } else {
        this.post({ type: 'status', state: 'ready', turnId: null, message: 'Codex is ready' });
      }
      throw error;
    }

    this.turnStarting = false;
    const completedBeforeResponse = this.turnsCompletedWhileStarting.delete(response.turn.id);
    this.turnsCompletedWhileStarting.clear();
    this.activeTurn = completedBeforeResponse ? null : { threadId, turnId: response.turn.id };
    if (!completedBeforeResponse) {
      this.post({ type: 'status', state: 'running', turnId: response.turn.id, message: 'Codex is working...' });
    }

    const shouldStop = this.stopRequested && !completedBeforeResponse;
    this.stopRequested = false;
    if (shouldStop) {
      try {
        await this.interruptTurn();
      } catch (error) {
        this.postError(`Codex could not be stopped: ${errorMessage(error)}`);
        this.postBackgroundRunStatus();
      }
    }
  }

  async interruptTurn() {
    if (this.turnStarting && !this.activeTurn) {
      this.stopRequested = true;
      this.post({ type: 'status', state: 'stopping', message: 'Stopping as soon as Codex starts...' });
      return;
    }
    if (!this.activeTurn) {
      this.postBackgroundRunStatus();
      return;
    }
    this.post({ type: 'status', state: 'stopping', message: 'Stopping Codex...' });
    await this.request(
      'turn/interrupt',
      { threadId: this.activeTurn.threadId, turnId: this.activeTurn.turnId },
      30_000,
    );
  }

  postBackgroundRunStatus() {
    if (this.turnStarting) {
      this.post({
        type: 'status',
        state: this.stopRequested ? 'stopping' : 'running',
        message: this.stopRequested ? 'Stopping as soon as Codex starts...' : 'Codex is starting...',
      });
      return;
    }
    if (this.activeTurn) {
      const sameThread = this.selectedThreadId === this.activeTurn.threadId;
      this.post({
        type: 'status',
        state: 'running',
        turnId: this.activeTurn.turnId,
        message: sameThread ? 'Codex is working...' : 'Another chat is still working in the background.',
      });
      return;
    }
    this.post({ type: 'status', state: this.server?.ready ? 'ready' : 'disconnected', turnId: null });
  }

  isSelectedNotification(params) {
    return Boolean(params?.threadId && this.selectedThreadId && params.threadId === this.selectedThreadId);
  }

  handleNotification(message) {
    const method = message.method;
    const params = message.params || {};

    if (method === 'thread/status/changed') {
      const thread = this.threadById.get(params.threadId);
      if (thread) {
        thread.status = params.status;
        this.post({ type: 'history', threads: this.threads.map(toThreadSummary), restoreSelection: false });
      }
      return;
    }

    if (method === 'turn/started') {
      this.activeTurn = { threadId: params.threadId, turnId: params.turn?.id };
      if (this.isSelectedNotification(params)) {
        this.post({ type: 'status', state: 'running', turnId: params.turn?.id, message: 'Codex is working...' });
      }
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = toViewItem(params.item, { id: params.turnId });
      if (item?.kind === 'fileChange' && params.threadId && item.id && item.changes.length > 0) {
        this.fileChangeReviews.set(fileReviewKey(params.threadId, item.id), {
          turnId: String(params.turnId || ''),
          changes: item.changes,
        });
      }
      if (this.isSelectedNotification(params)) {
        if (item) {
          this.post({ type: 'appendItem', item });
        }
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      if (this.isSelectedNotification(params)) {
        this.post({ type: 'agentDelta', itemId: params.itemId, delta: params.delta || '' });
      }
      return;
    }

    if (method === 'item/commandExecution/outputDelta') {
      if (this.isSelectedNotification(params)) {
        this.post({ type: 'commandDelta', itemId: params.itemId, delta: params.delta || '' });
      }
      return;
    }

    if (method === 'serverRequest/resolved') {
      const key = approvalKey(params.requestId);
      const pendingRequest = this.pendingServerRequests.get(key);
      if (pendingRequest) {
        const pendingParams = pendingRequest.params || {};
        if (pendingRequest.method === 'item/fileChange/requestApproval') {
          this.fileChangeReviews.delete(fileReviewKey(pendingParams.threadId, pendingParams.itemId));
        }
        this.pendingServerRequests.delete(key);
        if (pendingRequest.method === 'item/tool/requestUserInput') {
          this.post({ type: 'questionResolved', requestId: key, answered: false });
        } else {
          this.post({ type: 'approvalResolved', requestId: key, allowed: false });
        }
      }
      return;
    }

    if (method === 'error') {
      if (!params.threadId || this.isSelectedNotification(params)) {
        this.postError(params.error?.message || 'Codex encountered an error.');
      }
      return;
    }

    if (method === 'turn/completed') {
      if (this.turnStarting && params.turn?.id) {
        this.turnsCompletedWhileStarting.add(params.turn.id);
      }
      if (this.activeTurn?.turnId === params.turn?.id) {
        this.activeTurn = null;
      }
      for (const [key, review] of this.fileChangeReviews.entries()) {
        if (review.turnId && review.turnId === String(params.turn?.id || '')) {
          this.fileChangeReviews.delete(key);
        }
      }
      if (this.isSelectedNotification(params)) {
        const status = params.turn?.status;
        if (status === 'failed' && params.turn?.error) {
          this.postError(params.turn.error.message || 'The Codex turn failed.');
        }
        this.post({
          type: 'status',
          state: 'ready',
          turnId: null,
          message: status === 'interrupted' ? 'Codex stopped' : 'Codex is ready',
        });
      } else {
        this.postBackgroundRunStatus();
      }
      const refresh = this.refreshThreads(false).catch((error) => this.outputChannel().appendLine(errorMessage(error)));
      if (!this.panel && this.pendingServerRequests.size === 0) {
        refresh.finally(() => {
          if (!this.panel && !this.activeTurn && !this.turnStarting && this.pendingServerRequests.size === 0) {
            this.disconnectServer();
          }
        });
      }
      return;
    }

    if (method === 'thread/name/updated' || method === 'thread/started') {
      this.refreshThreads(false).catch((error) => this.outputChannel().appendLine(errorMessage(error)));
    }
  }

  approvalPresentation(request) {
    const params = request.params || {};
    const thread = this.threadById.get(params.threadId || params.conversationId);
    const common = {
      requestId: approvalKey(request.id),
      threadId: params.threadId || params.conversationId || '',
      itemId: String(params.itemId || ''),
      chatTitle: thread ? toThreadSummary(thread).title : 'Active Codex chat',
      cwd: String(params.cwd || ''),
      reason: String(params.reason || ''),
      canAllow: false,
      canDeny: true,
    };

    switch (request.method) {
      case 'item/commandExecution/requestApproval': {
        const network = params.networkApprovalContext;
        const isWriteStdin = params.kind === 'writeStdin';
        const decisions = Array.isArray(params.availableDecisions)
          ? params.availableDecisions.filter((decision) => typeof decision === 'string')
          : null;
        const requestedAction = exactActionText(params.command);
        const networkTarget = exactNetworkTarget(network);
        const target = isWriteStdin
          ? requestedAction
          : network
            ? networkTarget
            : requestedAction;
        const exactTargetAvailable = Boolean(target);
        return {
          ...common,
          canAllow: exactTargetAvailable && (!decisions || decisions.includes('accept')),
          canDeny: !decisions || decisions.includes('decline') || decisions.includes('cancel'),
          title: isWriteStdin ? 'Interact with a running command' : 'Codex needs your permission',
          prompt: isWriteStdin
            ? 'Allow this exact command interaction?'
            : network
              ? 'Allow this network access?'
              : 'Run this command?',
          target: target || 'The exact requested action is unavailable. Use the terminal version to review it.',
        };
      }
      case 'item/fileChange/requestApproval': {
        const changes =
          this.fileChangeReviews.get(fileReviewKey(params.threadId, params.itemId))?.changes || [];
        return {
          ...common,
          approvalType: 'fileChange',
          requiresDiff: true,
          title: 'Review file changes',
          prompt: 'Allow the proposed file changes shown above?',
          target: params.grantRoot ? `Requested write location: ${params.grantRoot}` : 'Proposed file changes',
          changes,
          canAllow: Boolean(params.itemId) && isCompleteFileReview(changes),
        };
      }
      case 'item/permissions/requestApproval': {
        const permissions = nonNullObject(params.permissions);
        return {
          ...common,
          title: 'Codex needs additional permission',
          prompt: 'Allow these permissions for this turn?',
          target: JSON.stringify(permissions, null, 2),
          canAllow: Object.keys(permissions).length > 0,
        };
      }
      case 'execCommandApproval': {
        const target = exactActionText(params.command);
        return {
          ...common,
          title: 'Codex needs your permission',
          prompt: 'Run this command?',
          target: target || 'The exact requested command is unavailable. Use the terminal version to review it.',
          canAllow: Boolean(target),
        };
      }
      case 'applyPatchApproval':
        {
          const changes = normalizeLegacyFileChanges(params.fileChanges);
        return {
          ...common,
          approvalType: 'fileChange',
          title: 'Review file changes',
          prompt: 'Allow these file changes?',
          target: Object.keys(params.fileChanges || {}).join('\n') || 'Proposed file changes',
          changes,
          canAllow: changes.length > 0 && changes.every((change) => change.reviewComplete),
        };
        }
      default:
        return null;
    }
  }

  questionPresentation(request) {
    const params = request.params || {};
    const thread = this.threadById.get(params.threadId);
    const questions = (Array.isArray(params.questions) ? params.questions : []).slice(0, 3).map((question, index) => ({
      id: String(question?.id || `question_${index + 1}`),
      header: String(question?.header || 'Question').slice(0, 80),
      question: String(question?.question || 'What should Codex use?').slice(0, 2_000),
      isOther: Boolean(question?.isOther),
      isSecret: Boolean(question?.isSecret),
      options: Array.isArray(question?.options)
        ? question.options.slice(0, 12).map((option) => ({
            label: String(option?.label || '').slice(0, 300),
            description: String(option?.description || '').slice(0, 1_000),
          }))
        : null,
    }));
    return {
      requestId: approvalKey(request.id),
      threadId: String(params.threadId || ''),
      chatTitle: thread ? toThreadSummary(thread).title : 'Active Codex chat',
      questions,
    };
  }

  async bindRequestToVisibleThread(request) {
    const params = request.params || {};
    const targetThreadId = params.threadId || params.conversationId || '';
    if (targetThreadId && targetThreadId !== this.selectedThreadId) {
      if (!this.threadById.has(targetThreadId)) {
        await this.refreshThreads(false);
      }
      if (!this.threadById.has(targetThreadId)) {
        throw new Error(
          'Codex requested input for a chat that is not available in history. Use the terminal version to review it safely.',
        );
      }
      await this.selectThread(targetThreadId);
    }

    if (targetThreadId && targetThreadId !== this.selectedThreadId) {
      throw new Error('The Codex request could not be bound to the visible chat. It was not approved or answered.');
    }
  }

  async presentApprovalRequest(request) {
    await this.bindRequestToVisibleThread(request);
    this.post({ type: 'approval', approval: this.approvalPresentation(request) });
    this.post({ type: 'status', state: 'approval', message: 'Codex needs your permission' });
  }

  async presentQuestionRequest(request) {
    await this.bindRequestToVisibleThread(request);
    this.post({ type: 'question', questionRequest: this.questionPresentation(request) });
    this.post({ type: 'status', state: 'question', message: 'Codex has a question' });
  }

  handleServerRequest(request) {
    const supported = new Set([
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      'execCommandApproval',
      'applyPatchApproval',
    ]);

    if (supported.has(request.method)) {
      const key = approvalKey(request.id);
      this.pendingServerRequests.set(key, request);
      this.presentApprovalRequest(request).catch((error) => {
        this.outputChannel().appendLine(errorMessage(error));
        this.postError(error);
        this.resolveApproval(key, false);
      });
      return;
    }

    if (request.method === 'item/tool/requestUserInput') {
      const key = approvalKey(request.id);
      this.pendingServerRequests.set(key, request);
      this.presentQuestionRequest(request).catch((error) => {
        this.outputChannel().appendLine(errorMessage(error));
        this.postError(error);
        this.resolveQuestion(key, {});
      });
      return;
    }

    if (request.method === 'mcpServer/elicitation/request') {
      this.server.respond(request.id, { _meta: null, action: 'decline', content: null });
      this.postError('An app requested an interactive form. This first version declined it; use the terminal version for app forms.');
      return;
    }

    this.server.respondError(request.id, -32601, `Unsupported Codex request: ${request.method}`);
    this.postError(`Codex requested ${request.method}, which this first version does not support. Use the terminal version to continue.`);
  }

  resolveApproval(requestId, allowed) {
    const key = approvalKey(requestId);
    const request = this.pendingServerRequests.get(key);
    if (!request || !this.server?.ready) {
      this.postError('That permission request is no longer active.');
      return;
    }

    const presentation = this.approvalPresentation(request);
    const isBoundToVisibleThread = Boolean(
      presentation?.threadId && presentation.threadId === this.selectedThreadId,
    );
    if (allowed && (!isBoundToVisibleThread || presentation?.canAllow !== true)) {
      this.postError(
        'Allow was blocked because the exact action is unavailable, incomplete, or no longer bound to the visible chat. You can deny it here or review it in the terminal version.',
      );
      return;
    }
    if (!allowed && presentation?.canDeny === false) {
      this.postError('This request does not offer a decline or cancel choice. Close the chat tab to stop the connection safely.');
      return;
    }

    const params = request.params || {};
    let result;
    switch (request.method) {
      case 'item/commandExecution/requestApproval': {
        const decisions = Array.isArray(params.availableDecisions)
          ? params.availableDecisions.filter((decision) => typeof decision === 'string')
          : null;
        if (allowed && decisions && !decisions.includes('accept')) {
          this.postError('This request does not offer a one-time approval choice, so it was not changed.');
          return;
        }
        const denyDecision = decisions && !decisions.includes('decline') && decisions.includes('cancel') ? 'cancel' : 'decline';
        result = { decision: allowed ? 'accept' : denyDecision };
        break;
      }
      case 'item/fileChange/requestApproval':
        result = { decision: allowed ? 'accept' : 'decline' };
        break;
      case 'item/permissions/requestApproval':
        result = {
          permissions: allowed ? nonNullObject(params.permissions) : {},
          scope: 'turn',
        };
        break;
      case 'execCommandApproval':
      case 'applyPatchApproval':
        result = { decision: allowed ? 'approved' : { denied: { rejection: 'Declined by user' } } };
        break;
      default:
        return;
    }

    this.server.respond(request.id, result);
    this.pendingServerRequests.delete(key);
    if (request.method === 'item/fileChange/requestApproval') {
      this.fileChangeReviews.delete(fileReviewKey(params.threadId, params.itemId));
    }
    this.post({ type: 'approvalResolved', requestId: key, allowed });
    this.post({ type: 'status', state: 'running', message: 'Codex is working...' });
  }

  resolveQuestion(requestId, suppliedAnswers) {
    const key = approvalKey(requestId);
    const request = this.pendingServerRequests.get(key);
    if (!request || request.method !== 'item/tool/requestUserInput' || !this.server?.ready) {
      this.postError('That question is no longer active.');
      return;
    }

    const knownQuestions = new Map(
      (Array.isArray(request.params?.questions) ? request.params.questions : []).map((question) => [String(question.id), question]),
    );
    const answers = {};
    for (const [questionId, value] of Object.entries(suppliedAnswers || {})) {
      if (!knownQuestions.has(questionId) || !Array.isArray(value)) {
        continue;
      }
      answers[questionId] = {
        answers: value
          .filter((answer) => typeof answer === 'string')
          .slice(0, 12)
          .map((answer) => answer.slice(0, 10_000)),
      };
    }

    this.server.respond(request.id, { answers });
    this.pendingServerRequests.delete(key);
    this.post({ type: 'questionResolved', requestId: key, answered: Object.keys(answers).length > 0 });
    this.post({ type: 'status', state: 'running', message: 'Codex is working...' });
  }

  handleServerExit(event) {
    this.loadedThreadIds.clear();
    this.pendingServerRequests.clear();
    this.fileChangeReviews.clear();
    this.activeTurn = null;
    this.turnStarting = false;
    this.stopRequested = false;
    this.turnsCompletedWhileStarting.clear();
    if (!event.expected) {
      this.post({ type: 'connection', connected: false, version: '', path: '' });
      this.post({ type: 'status', state: 'disconnected', message: 'Codex CLI disconnected' });
      this.postError(`Codex CLI disconnected${event.code === null ? '' : ` with exit code ${event.code}`}.`);
    }
  }

  async reconnect() {
    this.disconnectServer();
    this.post({ type: 'connection', connected: false, version: '', path: '' });
    this.post({ type: 'status', state: 'connecting', message: 'Connecting to Codex...' });
    await this.connectAndLoad();
    if (this.selectedThreadId && this.threadById.has(this.selectedThreadId)) {
      await this.selectThread(this.selectedThreadId);
    }
  }

  disconnectServer() {
    this.connectionGeneration += 1;
    const server = this.server;
    this.server = null;
    server?.removeAllListeners();
    server?.stop();
    this.loadedThreadIds.clear();
    this.pendingServerRequests.clear();
    this.fileChangeReviews.clear();
    this.activeTurn = null;
    this.turnStarting = false;
    this.stopRequested = false;
    this.turnsCompletedWhileStarting.clear();
    this.connectPromise = null;
    this.refreshPromise = null;
  }

  openTerminalFallback() {
    if (!this.workspacePath) {
      vscode.window.showInformationMessage(this.workspaceProblem || 'Open one folder before starting Codex.');
      return;
    }
    const terminal = vscode.window.createTerminal({
      name: 'Codex CLI',
      cwd: this.workspacePath,
      location: vscode.TerminalLocation.Editor,
    });
    terminal.show(false);
    terminal.sendText('codex --no-alt-screen', true);
  }

  dispose() {
    this.disconnectServer();
  }
}

let controller;

function activate(context) {
  controller = new CodexCliChatController(context);
  context.subscriptions.push(
    vscode.commands.registerCommand('codexCliChat.open', () => controller.open()),
    vscode.commands.registerCommand('codexCliChat.reconnect', async () => {
      controller.open();
      await controller.reconnect();
    }),
    { dispose: () => controller.dispose() },
  );

  const openOnStartup = vscode.workspace.getConfiguration('codexCliChat').get('openOnStartup', false);
  if (openOnStartup && vscode.workspace.isTrusted) {
    setTimeout(() => controller.open(), 250);
  }
}

function deactivate() {
  controller?.dispose();
  controller = null;
}

module.exports = { activate, deactivate, CodexCliChatController };
