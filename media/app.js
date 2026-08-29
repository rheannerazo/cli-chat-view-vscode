(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const savedState = vscode.getState() || {};
  const state = {
    connected: false,
    connectionVersion: '',
    connectionPath: '',
    workspacePath: '',
    workspaceName: 'this VS Code folder',
    workspaceProblem: '',
    canStartNew: false,
    threads: [],
    selectedId: savedState.selectedId || null,
    selectedThread: null,
    messages: [],
    runState: 'connecting',
    activeTurnId: null,
    pendingApprovals: new Set(),
    search: '',
    renderScheduled: false,
    dirtyMessageIds: new Set(),
  };

  const elements = {
    refresh: document.getElementById('refresh'),
    newChat: document.getElementById('new-chat'),
    continueLast: document.getElementById('continue-last'),
    search: document.getElementById('search'),
    historyLoading: document.getElementById('history-loading'),
    threadList: document.getElementById('thread-list'),
    connectionLabel: document.getElementById('connection-label'),
    connectionVersion: document.getElementById('connection-version'),
    reconnect: document.getElementById('reconnect'),
    terminalFallback: document.getElementById('terminal-fallback'),
    chatTitle: document.getElementById('chat-title'),
    workspaceLabel: document.getElementById('workspace-label'),
    runStatus: document.getElementById('run-status'),
    transcript: document.getElementById('transcript'),
    messages: document.getElementById('messages'),
    emptyState: document.getElementById('empty-state'),
    emptyDescription: document.getElementById('empty-description'),
    jumpLatest: document.getElementById('jump-latest'),
    composer: document.getElementById('composer'),
    input: document.getElementById('message-input'),
    send: document.getElementById('send'),
    composerHelp: document.getElementById('composer-help'),
    announcer: document.getElementById('announcer'),
  };

  function post(type, data = {}) {
    vscode.postMessage({ type, ...data });
  }

  function savePresentationState() {
    vscode.setState({ selectedId: state.selectedId });
  }

  function announce(text) {
    elements.announcer.textContent = '';
    setTimeout(() => {
      elements.announcer.textContent = String(text || '');
    }, 30);
  }

  function formatTime(seconds) {
    if (!seconds) {
      return '';
    }
    const date = new Date(seconds * 1000);
    const today = new Date();
    if (date.toDateString() === today.toDateString()) {
      return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
    }
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
  }

  function dateGroup(seconds) {
    if (!seconds) {
      return 'Earlier';
    }
    const date = new Date(seconds * 1000);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) {
      return 'Today';
    }
    if (date.toDateString() === yesterday.toDateString()) {
      return 'Yesterday';
    }
    return 'Earlier';
  }

  function filteredThreads() {
    const query = state.search.trim().toLowerCase();
    if (!query) {
      return state.threads;
    }
    return state.threads.filter((thread) =>
      [thread.title, thread.workspace, thread.cwd, thread.preview]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query)),
    );
  }

  function renderHistory() {
    const threads = filteredThreads();
    elements.threadList.replaceChildren();
    elements.continueLast.disabled = state.pendingApprovals.size > 0 || state.threads.length === 0;
    elements.newChat.disabled = state.pendingApprovals.size > 0 || !state.canStartNew;

    if (!threads.length) {
      elements.historyLoading.hidden = false;
      elements.historyLoading.textContent = state.connected
        ? state.search
          ? 'No previous chats match that search.'
          : 'Your previous Codex chats will appear here.'
        : 'Connect to Codex to see previous chats.';
      return;
    }

    elements.historyLoading.hidden = true;
    let lastGroup = '';
    for (const thread of threads) {
      const group = dateGroup(thread.recencyAt || thread.updatedAt || thread.createdAt);
      if (group !== lastGroup) {
        const groupItem = document.createElement('li');
        groupItem.className = 'thread-group';
        groupItem.textContent = group;
        elements.threadList.appendChild(groupItem);
        lastGroup = group;
      }

      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'thread-row';
      button.disabled = state.pendingApprovals.size > 0;
      button.setAttribute('aria-current', thread.id === state.selectedId ? 'true' : 'false');
      button.title = `${thread.title}\n${thread.cwd || ''}`.trim();
      button.addEventListener('click', () => {
        state.selectedId = thread.id;
        state.selectedThread = thread;
        state.messages = [];
        state.dirtyMessageIds.clear();
        savePresentationState();
        renderHistory();
        renderMessages();
        updateConversationHeader();
        setRunState('loading');
        post('selectThread', { threadId: thread.id });
      });

      const title = document.createElement('span');
      title.className = 'thread-title';
      title.textContent = thread.title;
      button.appendChild(title);

      const meta = document.createElement('span');
      meta.className = 'thread-meta';
      const workspace = document.createElement('span');
      workspace.className = 'thread-workspace';
      workspace.textContent = thread.workspace || 'Unknown folder';
      const time = document.createElement('span');
      time.textContent = thread.status || formatTime(thread.recencyAt || thread.updatedAt || thread.createdAt);
      if (thread.status) {
        time.className = 'thread-status';
      }
      meta.append(workspace, time);
      button.appendChild(meta);
      item.appendChild(button);
      elements.threadList.appendChild(item);
    }
  }

  function isNearBottom() {
    const remaining = elements.transcript.scrollHeight - elements.transcript.scrollTop - elements.transcript.clientHeight;
    return remaining < 100;
  }

  function scrollToLatest() {
    elements.transcript.scrollTop = elements.transcript.scrollHeight;
    elements.jumpLatest.hidden = true;
  }

  function appendInlineMarkdown(container, text) {
    const value = String(text || '');
    const expression = /(`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\))/giu;
    let cursor = 0;
    let match;
    while ((match = expression.exec(value))) {
      container.appendChild(document.createTextNode(value.slice(cursor, match.index)));
      if (match[2] !== undefined) {
        const code = document.createElement('code');
        code.textContent = match[2];
        container.appendChild(code);
      } else if (match[3] !== undefined) {
        const strong = document.createElement('strong');
        strong.textContent = match[3];
        container.appendChild(strong);
      } else {
        const url = match[5];
        const link = document.createElement('a');
        link.href = url;
        link.textContent = match[4];
        link.rel = 'noreferrer noopener';
        link.addEventListener('click', (event) => {
          event.preventDefault();
          post('openLink', { url });
        });
        container.appendChild(link);
      }
      cursor = expression.lastIndex;
    }
    container.appendChild(document.createTextNode(value.slice(cursor)));
  }

  function appendPlainText(container, text) {
    const lines = String(text || '').split(/\r?\n/u);
    let paragraph = [];
    const flushParagraph = () => {
      if (!paragraph.length) return;
      const block = document.createElement('p');
      appendInlineMarkdown(block, paragraph.join('\n'));
      container.appendChild(block);
      paragraph = [];
    };

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.trim()) {
        flushParagraph();
        continue;
      }
      const heading = /^(#{1,3})\s+(.+)$/u.exec(line);
      if (heading) {
        flushParagraph();
        const element = document.createElement(`h${Math.min(6, heading[1].length + 2)}`);
        appendInlineMarkdown(element, heading[2]);
        container.appendChild(element);
        continue;
      }
      const listItem = /^\s*(?:([-*])|(\d+)\.)\s+(.+)$/u.exec(line);
      if (listItem) {
        flushParagraph();
        const ordered = Boolean(listItem[2]);
        const list = document.createElement(ordered ? 'ol' : 'ul');
        while (index < lines.length) {
          const candidate = /^\s*(?:([-*])|(\d+)\.)\s+(.+)$/u.exec(lines[index]);
          if (!candidate || Boolean(candidate[2]) !== ordered) break;
          const item = document.createElement('li');
          appendInlineMarkdown(item, candidate[3]);
          list.appendChild(item);
          index += 1;
        }
        index -= 1;
        container.appendChild(list);
        continue;
      }
      const quote = /^>\s?(.*)$/u.exec(line);
      if (quote) {
        flushParagraph();
        const blockquote = document.createElement('blockquote');
        appendInlineMarkdown(blockquote, quote[1]);
        container.appendChild(blockquote);
        continue;
      }
      paragraph.push(line);
    }
    flushParagraph();
  }

  function renderTextWithCode(container, text) {
    const value = String(text || '');
    const expression = /```([^\n`]*)\n?([\s\S]*?)```/gu;
    let cursor = 0;
    let match;
    while ((match = expression.exec(value))) {
      appendPlainText(container, value.slice(cursor, match.index));
      const wrapper = document.createElement('div');
      wrapper.className = 'code-block';
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = match[2].replace(/\n$/u, '');
      if (match[1]) {
        code.dataset.language = match[1].trim();
      }
      pre.appendChild(code);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'quiet copy-code';
      copy.textContent = 'Copy';
      copy.addEventListener('click', () => {
        post('copyText', { text: code.textContent });
        copy.textContent = 'Copied';
        setTimeout(() => {
          copy.textContent = 'Copy';
        }, 1_500);
      });
      wrapper.append(pre, copy);
      container.appendChild(wrapper);
      cursor = expression.lastIndex;
    }
    appendPlainText(container, value.slice(cursor));
  }

  function makeMessage(item, label, className) {
    const row = document.createElement('li');
    row.className = `message ${className}`;
    row.dataset.itemId = item.id;
    const heading = document.createElement('span');
    heading.className = 'message-label';
    heading.textContent = label;
    const text = document.createElement('div');
    text.className = 'message-text';
    renderTextWithCode(text, item.text || '');
    row.append(heading, text);
    return row;
  }

  function statusText(status) {
    switch (status) {
      case 'completed':
        return 'finished';
      case 'failed':
        return 'failed';
      case 'declined':
        return 'not allowed';
      default:
        return 'working';
    }
  }

  function renderCommand(item) {
    const row = document.createElement('li');
    row.className = 'message';
    row.dataset.itemId = item.id;
    const details = document.createElement('details');
    details.className = 'tool-card';
    details.open = item.status === 'inProgress' || item.status === 'failed';
    const summary = document.createElement('summary');
    summary.textContent = `Command ${statusText(item.status)}: ${item.command || 'shell command'}`;
    const meta = document.createElement('div');
    meta.className = 'tool-meta';
    const pieces = [];
    if (item.cwd) pieces.push(`Folder: ${item.cwd}`);
    if (item.exitCode !== null && item.exitCode !== undefined) pieces.push(`Exit code: ${item.exitCode}`);
    if (item.durationMs) pieces.push(`${Math.round(item.durationMs / 100) / 10} seconds`);
    meta.textContent = pieces.join(' | ');
    details.append(summary, meta);
    if (item.output) {
      const output = document.createElement('pre');
      output.className = 'tool-output';
      output.textContent = item.output;
      details.appendChild(output);
    }
    row.appendChild(details);
    return row;
  }

  function appendFileChanges(container, changes) {
    const list = document.createElement('div');
    list.className = 'file-list';
    for (const change of changes || []) {
      const details = document.createElement('details');
      details.className = 'file-diff';
      const summary = document.createElement('summary');
      const kind = change.kind ? `${change.kind}: ` : '';
      const destination = change.movePath ? ` -> ${change.movePath}` : '';
      summary.textContent = `${kind}${change.path || 'Unknown file'}${destination}`;
      if (change.additions || change.deletions) {
        const counts = document.createElement('span');
        counts.className = 'file-counts';
        counts.textContent = ` (+${change.additions}, -${change.deletions})`;
        summary.appendChild(counts);
      }
      details.appendChild(summary);
      if (change.diff) {
        const diff = document.createElement('pre');
        diff.className = 'file-diff-content';
        diff.textContent = change.diff;
        details.appendChild(diff);
      }
      list.appendChild(details);
    }
    container.appendChild(list);
  }

  function changesAreComplete(changes) {
    return Array.isArray(changes) && changes.length > 0 && changes.every((change) => change.reviewComplete === true);
  }

  function renderFileChange(item) {
    const row = document.createElement('li');
    row.className = 'message';
    row.dataset.itemId = item.id;
    const card = document.createElement('details');
    card.className = 'tool-card';
    card.open = item.status === 'inProgress' || item.status === 'failed';
    const title = document.createElement('summary');
    const count = Array.isArray(item.changes) ? item.changes.length : 0;
    const verb = item.status === 'completed' ? 'Changed' : item.status === 'failed' ? 'Failed to change' : 'Changing';
    title.textContent = `${verb} ${count} ${count === 1 ? 'file' : 'files'}`;
    card.appendChild(title);
    appendFileChanges(card, item.changes || []);
    row.appendChild(card);
    return row;
  }

  function renderTool(item) {
    const row = document.createElement('li');
    row.className = 'message';
    row.dataset.itemId = item.id;
    const details = document.createElement('details');
    details.className = 'tool-card';
    details.open = item.status === 'inProgress';
    const summary = document.createElement('summary');
    summary.textContent = `${item.label || 'Codex activity'}${item.status ? ` (${statusText(item.status)})` : ''}`;
    details.appendChild(summary);
    if (item.detail) {
      const detail = document.createElement('div');
      detail.className = 'tool-detail';
      detail.textContent = item.detail;
      details.appendChild(detail);
    }
    row.appendChild(details);
    return row;
  }

  function renderApproval(item) {
    const row = document.createElement('li');
    row.className = 'message';
    row.dataset.itemId = item.id;
    const card = document.createElement('section');
    card.className = 'approval-card';
    card.setAttribute('aria-label', 'Codex permission request');
    const title = document.createElement('h3');
    title.textContent = item.title || 'Codex needs your permission';
    const prompt = document.createElement('p');
    prompt.textContent = item.prompt || 'Allow this action?';
    const target = document.createElement('pre');
    target.className = 'approval-target';
    target.textContent = item.target || 'Requested action';
    card.append(title, prompt, target);
    if (item.cwd) {
      const cwd = document.createElement('div');
      cwd.className = 'approval-detail';
      cwd.textContent = `Folder: ${item.cwd}`;
      card.appendChild(cwd);
    }
    if (item.chatTitle) {
      const chat = document.createElement('div');
      chat.className = 'approval-detail';
      chat.textContent = `Chat: ${item.chatTitle}`;
      card.appendChild(chat);
    }
    if (item.reason) {
      const reason = document.createElement('div');
      reason.className = 'approval-detail';
      reason.textContent = `Why Codex requested this: ${item.reason}`;
      card.appendChild(reason);
    }
    if (Array.isArray(item.changes) && item.changes.length) {
      const exact = changesAreComplete(item.changes);
      const reviewTitle = document.createElement('strong');
      reviewTitle.className = 'approval-review-title';
      reviewTitle.textContent = exact ? 'Exact proposed changes' : 'Proposed changes (preview incomplete)';
      card.appendChild(reviewTitle);
      appendFileChanges(card, item.changes);
      if (!exact) {
        const incomplete = document.createElement('div');
        incomplete.className = 'approval-detail approval-missing';
        incomplete.textContent = 'This view cannot show the complete exact change, so Allow once is disabled. Use the terminal version to review it.';
        card.appendChild(incomplete);
      }
    } else if (item.requiresDiff) {
      const missing = document.createElement('div');
      missing.className = 'approval-detail approval-missing';
      missing.textContent = 'The exact diff is not available in this view, so Allow once is disabled. Use the terminal version to review it.';
      card.appendChild(missing);
    }

    if (item.resolution) {
      const resolved = document.createElement('div');
      resolved.className = 'approval-detail';
      resolved.textContent = item.resolution;
      card.appendChild(resolved);
    } else {
      const actions = document.createElement('div');
      actions.className = 'approval-actions';
      const deny = document.createElement('button');
      deny.type = 'button';
      deny.className = 'deny';
      deny.textContent = "Don't allow";
      deny.disabled = item.canDeny === false;
      const allow = document.createElement('button');
      allow.type = 'button';
      allow.className = 'allow';
      allow.textContent = 'Allow once';
      allow.disabled = item.canAllow === false;
      const resolve = (action) => {
        deny.disabled = true;
        allow.disabled = true;
        post('resolveApproval', { requestId: item.requestId, action });
      };
      deny.addEventListener('click', () => resolve('deny'));
      allow.addEventListener('click', () => resolve('allowOnce'));
      actions.append(deny, allow);
      card.appendChild(actions);
    }
    row.appendChild(card);
    return row;
  }

  function renderQuestion(item) {
    const row = document.createElement('li');
    row.className = 'message';
    row.dataset.itemId = item.id;
    const card = document.createElement('section');
    card.className = 'approval-card question-card';
    card.setAttribute('aria-label', 'Question from Codex');
    const title = document.createElement('h3');
    title.textContent = 'Codex has a question';
    card.appendChild(title);

    if (item.chatTitle) {
      const chat = document.createElement('div');
      chat.className = 'approval-detail';
      chat.textContent = `Chat: ${item.chatTitle}`;
      card.appendChild(chat);
    }

    if (item.resolution) {
      const resolved = document.createElement('div');
      resolved.className = 'approval-detail';
      resolved.textContent = item.resolution;
      card.appendChild(resolved);
      row.appendChild(card);
      return row;
    }

    const form = document.createElement('form');
    form.className = 'question-form';
    const readers = [];
    for (const [questionIndex, question] of (item.questions || []).entries()) {
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'question-field';
      const legend = document.createElement('legend');
      legend.textContent = question.header || `Question ${questionIndex + 1}`;
      const prompt = document.createElement('p');
      prompt.className = 'question-prompt';
      prompt.id = `question-prompt-${item.requestId}-${questionIndex}`;
      prompt.textContent = question.question || 'What should Codex use?';
      fieldset.append(legend, prompt);

      if (Array.isArray(question.options) && question.options.length) {
        const controls = [];
        const radioName = `question-${item.requestId}-${questionIndex}`;
        for (const option of question.options) {
          const label = document.createElement('label');
          label.className = 'question-option';
          const radio = document.createElement('input');
          radio.type = 'radio';
          radio.name = radioName;
          radio.value = option.label;
          radio.setAttribute('aria-describedby', prompt.id);
          const copy = document.createElement('span');
          const optionLabel = document.createElement('strong');
          optionLabel.textContent = option.label;
          const description = document.createElement('small');
          description.textContent = option.description || '';
          copy.append(optionLabel, description);
          label.append(radio, copy);
          fieldset.appendChild(label);
          controls.push(radio);
        }

        let otherRadio = null;
        let otherInput = null;
        if (question.isOther) {
          const other = document.createElement('div');
          other.className = 'question-option question-other';
          const radioLabel = document.createElement('label');
          radioLabel.className = 'question-other-choice';
          otherRadio = document.createElement('input');
          otherRadio.type = 'radio';
          otherRadio.name = radioName;
          otherRadio.value = '__other__';
          otherRadio.setAttribute('aria-describedby', prompt.id);
          const otherText = document.createElement('span');
          otherText.textContent = 'Other';
          radioLabel.append(otherRadio, otherText);
          otherInput = document.createElement('input');
          otherInput.type = question.isSecret ? 'password' : 'text';
          otherInput.placeholder = 'Another answer';
          otherInput.autocomplete = 'off';
          otherInput.setAttribute('aria-label', `Another answer for ${question.header || `question ${questionIndex + 1}`}`);
          otherInput.addEventListener('focus', () => {
            otherRadio.checked = true;
          });
          other.append(radioLabel, otherInput);
          fieldset.appendChild(other);
          controls.push(otherRadio);
        }

        readers.push({
          id: question.id,
          read: () => {
            const selected = controls.find((control) => control.checked);
            if (!selected) return [];
            if (selected === otherRadio) {
              const value = otherInput?.value.trim() || '';
              return value ? [value] : [];
            }
            return [selected.value];
          },
          focus: () => controls[0]?.focus(),
        });
      } else {
        const input = document.createElement('input');
        input.className = 'question-text';
        input.type = question.isSecret ? 'password' : 'text';
        input.placeholder = question.isSecret ? 'Your private answer' : 'Type your answer';
        input.autocomplete = 'off';
        input.setAttribute('aria-labelledby', prompt.id);
        fieldset.appendChild(input);
        readers.push({
          id: question.id,
          read: () => {
            const value = input.value.trim();
            return value ? [value] : [];
          },
          focus: () => input.focus(),
        });
      }
      form.appendChild(fieldset);
    }

    const actions = document.createElement('div');
    actions.className = 'approval-actions';
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'deny';
    skip.textContent = 'Skip';
    const answer = document.createElement('button');
    answer.type = 'submit';
    answer.className = 'allow';
    answer.textContent = 'Answer Codex';
    const updateAnswerState = () => {
      answer.disabled = readers.length === 0 || readers.some((reader) => reader.read().length === 0);
    };
    const finish = (answers) => {
      for (const control of form.querySelectorAll('input, button')) {
        control.disabled = true;
      }
      post('resolveQuestion', { requestId: item.requestId, answers });
    };
    skip.addEventListener('click', () => finish({}));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const missing = readers.find((reader) => reader.read().length === 0);
      if (missing) {
        announce('Please answer every question, or choose Skip.');
        missing.focus();
        return;
      }
      const answers = {};
      for (const reader of readers) {
        const value = reader.read();
        if (value.length) answers[reader.id] = value;
      }
      finish(answers);
    });
    form.addEventListener('input', updateAnswerState);
    form.addEventListener('change', updateAnswerState);
    actions.append(skip, answer);
    form.appendChild(actions);
    updateAnswerState();
    card.appendChild(form);
    row.appendChild(card);
    return row;
  }

  function renderNotice(item) {
    const row = document.createElement('li');
    row.className = 'message';
    row.dataset.itemId = item.id;
    const card = document.createElement('div');
    card.className = 'notice-card';
    card.textContent = item.text || 'Codex status changed.';
    row.appendChild(card);
    return row;
  }

  function renderOneMessage(item) {
    switch (item.kind) {
      case 'user':
        return makeMessage(item, 'You', 'user');
      case 'assistant':
        return makeMessage(item, 'Codex', 'assistant');
      case 'plan':
        return makeMessage(item, 'Plan', 'assistant');
      case 'reasoning':
        return makeMessage(item, 'What Codex is doing', 'assistant');
      case 'command':
        return renderCommand(item);
      case 'fileChange':
        return renderFileChange(item);
      case 'tool':
        return renderTool(item);
      case 'approval':
        return renderApproval(item);
      case 'question':
        return renderQuestion(item);
      default:
        return renderNotice(item);
    }
  }

  function renderMessages() {
    state.renderScheduled = false;
    const shouldStick = isNearBottom();
    const existing = new Map(
      Array.from(elements.messages.children).map((node) => [node.dataset.itemId || '', node]),
    );
    for (const [index, item] of state.messages.entries()) {
      let row = existing.get(item.id);
      if (!row || state.dirtyMessageIds.has(item.id)) {
        const replacement = renderOneMessage(item);
        if (row?.isConnected) row.replaceWith(replacement);
        row = replacement;
      }
      const currentAtIndex = elements.messages.children[index] || null;
      if (row !== currentAtIndex) {
        elements.messages.insertBefore(row, currentAtIndex);
      }
    }
    while (elements.messages.children.length > state.messages.length) {
      elements.messages.lastElementChild?.remove();
    }
    state.dirtyMessageIds.clear();
    elements.emptyState.hidden = state.messages.length > 0;
    if (shouldStick) {
      requestAnimationFrame(scrollToLatest);
    } else if (state.messages.length) {
      elements.jumpLatest.hidden = false;
    }
  }

  function scheduleRenderMessages() {
    if (state.renderScheduled) {
      return;
    }
    state.renderScheduled = true;
    requestAnimationFrame(renderMessages);
  }

  function upsertItem(item) {
    const index = state.messages.findIndex((candidate) => candidate.id === item.id);
    if (index >= 0) {
      const prior = state.messages[index];
      state.messages[index] = {
        ...prior,
        ...item,
        output: item.output || prior.output || '',
      };
    } else {
      state.messages.push(item);
    }
    state.dirtyMessageIds.add(item.id);
    if (item.kind === 'fileChange' && Array.isArray(item.changes)) {
      for (const approval of state.messages.filter(
        (candidate) => candidate.kind === 'approval' && candidate.requiresDiff && candidate.itemId === item.id,
      )) {
        approval.changes = item.changes;
        approval.canAllow = changesAreComplete(item.changes);
        state.dirtyMessageIds.add(approval.id);
      }
    }
    scheduleRenderMessages();
  }

  function appendDelta(itemId, field, delta, fallbackKind) {
    const index = state.messages.findIndex((candidate) => candidate.id === itemId);
    if (index < 0) {
      state.messages.push({ id: itemId, kind: fallbackKind, [field]: String(delta || '') });
    } else {
      state.messages[index][field] = `${state.messages[index][field] || ''}${delta || ''}`;
    }
    state.dirtyMessageIds.add(itemId);
    scheduleRenderMessages();
  }

  function setRunState(nextState, message) {
    state.runState = nextState;
    const labels = {
      connecting: 'Connecting to Codex...',
      loading: 'Loading chat...',
      ready: 'Codex is ready',
      running: 'Codex is working...',
      approval: 'Codex needs your permission',
      question: 'Codex has a question',
      stopping: 'Stopping Codex...',
      disconnected: 'Codex CLI disconnected',
    };
    elements.runStatus.textContent = message || labels[nextState] || 'Codex is ready';
    elements.transcript.setAttribute('aria-busy', nextState === 'running' ? 'true' : 'false');
    const blocked =
      nextState === 'approval' ||
      nextState === 'question' ||
      nextState === 'connecting' ||
      nextState === 'loading' ||
      nextState === 'disconnected';
    const running = nextState === 'running';
    const stopping = nextState === 'stopping';
    const folderBlocked = !state.selectedId && !state.canStartNew;
    elements.input.disabled = blocked || running || stopping || folderBlocked;
    elements.send.disabled = blocked || stopping || (folderBlocked && !running);
    elements.send.textContent = nextState === 'running' || nextState === 'stopping' ? 'Stop' : 'Send';
    const navigationBlocked = state.pendingApprovals.size > 0;
    elements.newChat.disabled = navigationBlocked || !state.canStartNew;
    elements.continueLast.disabled = navigationBlocked || state.threads.length === 0;
    elements.search.disabled = navigationBlocked;
    elements.refresh.disabled = navigationBlocked;
    for (const button of elements.threadList.querySelectorAll('button')) {
      button.disabled = navigationBlocked;
    }
    elements.composerHelp.textContent =
      nextState === 'approval'
        ? "Choose Allow or Don't allow above to continue."
        : nextState === 'question'
          ? 'Answer the question above to continue.'
          : running
            ? 'Codex is working. Click Stop if you want to interrupt it.'
            : stopping
              ? 'Waiting for Codex to stop...'
              : folderBlocked
                ? state.workspaceProblem || 'Open one folder before starting a new chat.'
                : 'Enter to send, Shift+Enter for a new line';
    elements.reconnect.hidden = state.connected || nextState === 'connecting';
  }

  function updateConnection() {
    elements.connectionLabel.textContent = state.connected
      ? 'Codex CLI connected'
      : state.runState === 'connecting'
        ? 'Connecting to Codex...'
        : 'Codex CLI disconnected';
    elements.connectionVersion.textContent = state.connectionVersion || '';
    elements.reconnect.hidden = state.connected || state.runState === 'connecting';
  }

  function updateConversationHeader() {
    elements.chatTitle.textContent = state.selectedThread?.title || 'New chat';
    const cwd = state.selectedThread?.cwd || state.workspacePath;
    elements.workspaceLabel.textContent = cwd ? `Working in: ${cwd}` : `Working in: ${state.workspaceName}`;
  }

  function autoSizeInput() {
    elements.input.style.height = 'auto';
    elements.input.style.height = `${Math.min(elements.input.scrollHeight, 192)}px`;
  }

  function sendMessage() {
    if (state.runState === 'running') {
      setRunState('stopping');
      post('interrupt');
      return;
    }
    if (state.runState === 'stopping' || state.runState === 'approval') {
      return;
    }
    const text = elements.input.value.trim();
    if (!text) {
      return;
    }
    elements.input.value = '';
    autoSizeInput();
    setRunState('running');
    post('sendMessage', { text });
  }

  elements.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });
  elements.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage();
    }
  });
  elements.input.addEventListener('input', autoSizeInput);
  elements.search.addEventListener('input', () => {
    state.search = elements.search.value;
    renderHistory();
    const count = filteredThreads().length;
    announce(`${count} previous ${count === 1 ? 'chat' : 'chats'} found.`);
  });
  elements.refresh.addEventListener('click', () => post('refresh'));
  elements.newChat.addEventListener('click', () => {
    state.selectedId = null;
    state.selectedThread = null;
    state.messages = [];
    savePresentationState();
    renderHistory();
    renderMessages();
    updateConversationHeader();
    setRunState(state.connected ? 'ready' : 'disconnected');
    elements.input.focus();
    post('newChat');
  });
  elements.continueLast.addEventListener('click', () => post('continueLast'));
  elements.reconnect.addEventListener('click', () => {
    setRunState('connecting');
    post('reconnect');
  });
  elements.terminalFallback.addEventListener('click', () => post('openTerminal'));
  elements.jumpLatest.addEventListener('click', scrollToLatest);
  elements.transcript.addEventListener('scroll', () => {
    if (isNearBottom()) {
      elements.jumpLatest.hidden = true;
    }
  });

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message.type !== 'string') {
      return;
    }
    switch (message.type) {
      case 'workspace':
        state.workspacePath = String(message.path || '');
        state.workspaceName = String(message.name || 'this VS Code folder');
        state.workspaceProblem = String(message.problem || '');
        state.canStartNew = Boolean(message.canStartNew);
        elements.emptyDescription.textContent = state.workspaceProblem
          ? `${state.workspaceProblem} You can still open a previous chat.`
          : 'Start a new chat or choose one of your previous Codex CLI chats.';
        updateConversationHeader();
        renderHistory();
        setRunState(state.runState);
        break;
      case 'connection':
        state.connected = Boolean(message.connected);
        state.connectionVersion = String(message.version || '');
        state.connectionPath = String(message.path || '');
        if (!state.connected && state.pendingApprovals.size) {
          for (const item of state.messages) {
            if ((item.kind === 'approval' || item.kind === 'question') && !item.resolution) {
              item.resolution = 'Connection closed. Reconnect to continue.';
              state.dirtyMessageIds.add(item.id);
            }
          }
          state.pendingApprovals.clear();
          scheduleRenderMessages();
        }
        updateConnection();
        if (state.connected && state.runState !== 'running' && state.runState !== 'approval') {
          setRunState('ready');
        }
        break;
      case 'history':
        state.threads = Array.isArray(message.threads) ? message.threads : [];
        renderHistory();
        if (message.restoreSelection && state.selectedId && state.threads.some((thread) => thread.id === state.selectedId)) {
          post('selectThread', { threadId: state.selectedId });
        }
        break;
      case 'conversation':
        state.selectedThread = message.thread || null;
        state.selectedId = state.selectedThread?.id || null;
        state.messages = Array.isArray(message.messages) ? message.messages : [];
        state.dirtyMessageIds = new Set(state.messages.map((item) => item.id));
        savePresentationState();
        renderHistory();
        renderMessages();
        updateConversationHeader();
        setRunState('ready');
        elements.chatTitle.focus();
        break;
      case 'newConversation':
        state.selectedThread = message.thread || state.selectedThread;
        state.selectedId = state.selectedThread?.id || state.selectedId;
        savePresentationState();
        renderHistory();
        updateConversationHeader();
        break;
      case 'appendItem':
        if (message.item) upsertItem(message.item);
        break;
      case 'agentDelta':
        appendDelta(String(message.itemId), 'text', message.delta, 'assistant');
        break;
      case 'commandDelta':
        appendDelta(String(message.itemId), 'output', message.delta, 'command');
        break;
      case 'approval': {
        const approval = message.approval;
        if (!approval) break;
        if (approval.itemId && approval.approvalType === 'fileChange') {
          const sourceItem = state.messages.find(
            (item) => item.id === approval.itemId && item.kind === 'fileChange' && Array.isArray(item.changes),
          );
          approval.requiresDiff = true;
          approval.changes = sourceItem?.changes || approval.changes || [];
          approval.canAllow = changesAreComplete(approval.changes);
        }
        state.pendingApprovals.add(String(approval.requestId));
        upsertItem({
          id: `approval-${approval.requestId}`,
          kind: 'approval',
          ...approval,
        });
        setRunState('approval');
        announce('Codex needs your permission. Review the request in the chat.');
        break;
      }
      case 'approvalResolved': {
        const requestId = String(message.requestId);
        state.pendingApprovals.delete(requestId);
        const index = state.messages.findIndex((item) => item.id === `approval-${requestId}`);
        if (index >= 0) {
          state.messages[index].resolution = message.allowed ? 'Allowed once, running...' : 'Not allowed';
          state.dirtyMessageIds.add(state.messages[index].id);
          scheduleRenderMessages();
        }
        setRunState(state.pendingApprovals.size ? 'approval' : 'running');
        break;
      }
      case 'question': {
        const questionRequest = message.questionRequest;
        if (!questionRequest) break;
        state.pendingApprovals.add(String(questionRequest.requestId));
        upsertItem({
          id: `question-${questionRequest.requestId}`,
          kind: 'question',
          ...questionRequest,
        });
        setRunState('question');
        announce('Codex has a question. Review it in the chat.');
        break;
      }
      case 'questionResolved': {
        const requestId = String(message.requestId);
        state.pendingApprovals.delete(requestId);
        const index = state.messages.findIndex((item) => item.id === `question-${requestId}`);
        if (index >= 0) {
          state.messages[index].resolution = message.answered ? 'Answer sent, running...' : 'Skipped';
          state.dirtyMessageIds.add(state.messages[index].id);
          scheduleRenderMessages();
        }
        setRunState(state.pendingApprovals.size ? 'question' : 'running');
        break;
      }
      case 'status':
        if (message.turnId !== undefined) {
          state.activeTurnId = message.turnId || null;
        }
        const wasWorking = ['running', 'stopping', 'approval', 'question'].includes(state.runState);
        setRunState(message.state || 'ready', message.message);
        if (message.state === 'ready' && wasWorking) {
          announce('Codex finished working.');
        }
        break;
      case 'error':
        upsertItem({
          id: `error-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          kind: 'notice',
          text: String(message.message || 'Codex encountered an error.'),
        });
        if (!state.connected) {
          setRunState('disconnected');
        }
        announce(String(message.message || 'Codex encountered an error.'));
        break;
      case 'copied':
        announce('Copied.');
        break;
      default:
        break;
    }
  });

  updateConnection();
  updateConversationHeader();
  renderHistory();
  renderMessages();
  setRunState('connecting');
  post('ready');
})();
