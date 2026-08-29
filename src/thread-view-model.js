'use strict';

const path = require('path');

const MAX_TEXT_LENGTH = 40_000;
const MAX_DIFF_PREVIEW_LENGTH = 200_000;

function boundedText(value, maxLength = MAX_TEXT_LENGTH) {
  const text = String(value ?? '');
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength)}\n\n[Long output shortened in this view]`;
}

function compactTitle(value) {
  const firstLine = String(value || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) {
    return '';
  }
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function workspaceName(cwd) {
  const value = String(cwd || '').replace(/[\\/]+$/u, '');
  return path.basename(value) || value || 'Unknown folder';
}

function threadTitle(thread) {
  return compactTitle(thread?.name) || compactTitle(thread?.preview) || 'Untitled chat';
}

function statusLabel(status) {
  if (!status || typeof status !== 'object') {
    return '';
  }
  if (status.type === 'active') {
    const flags = Array.isArray(status.activeFlags) ? status.activeFlags : [];
    return flags.includes('waitingOnApproval') ? 'Needs permission' : 'Working';
  }
  if (status.type === 'systemError') {
    return 'Needs attention';
  }
  return '';
}

function toThreadSummary(thread) {
  return {
    id: String(thread.id),
    title: threadTitle(thread),
    preview: boundedText(thread.preview || '', 300),
    cwd: String(thread.cwd || ''),
    workspace: workspaceName(thread.cwd),
    createdAt: Number(thread.createdAt || 0),
    updatedAt: Number(thread.updatedAt || thread.createdAt || 0),
    recencyAt: Number(thread.recencyAt || thread.updatedAt || thread.createdAt || 0),
    status: statusLabel(thread.status),
    source: thread.source || null,
  };
}

function extractUserText(content) {
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => {
      if (part?.type === 'text') {
        return part.text || '';
      }
      if (part?.type === 'image' || part?.type === 'localImage') {
        return `[Image: ${part.path || part.url || 'attached'}]`;
      }
      if (part?.type === 'audio' || part?.type === 'localAudio') {
        return `[Audio: ${part.path || part.url || 'attached'}]`;
      }
      if (part?.type === 'skill') {
        return `[Skill: ${part.name || 'attached'}]`;
      }
      if (part?.type === 'mention') {
        return `[App: ${part.name || 'mentioned'}]`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function countDiff(diff) {
  let additions = 0;
  let deletions = 0;
  for (const line of String(diff || '').split(/\r?\n/u)) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

function exactNetworkTarget(context) {
  if (!context || typeof context !== 'object') {
    return '';
  }
  const protocol = typeof context.protocol === 'string' ? context.protocol.trim() : '';
  const rawHost = typeof context.host === 'string' ? context.host.trim() : '';
  if (!/^[a-z][a-z0-9+.-]*$/iu.test(protocol) || !rawHost || /[\s/?#]/u.test(rawHost)) {
    return '';
  }

  let port = '';
  if (context.port !== undefined && context.port !== null && String(context.port).trim() !== '') {
    const numericPort = Number(context.port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
      return '';
    }
    port = `:${numericPort}`;
  }

  const host = rawHost.includes(':') && !(rawHost.startsWith('[') && rawHost.endsWith(']'))
    ? `[${rawHost}]`
    : rawHost;
  const target = `${protocol}://${host}${port}`;
  try {
    const parsed = new URL(target);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return '';
    }
  } catch {
    return '';
  }
  return target;
}

function normalizeFileChanges(changes) {
  if (!Array.isArray(changes)) {
    return [];
  }
  return changes.map((change) => {
    const rawDiff = String(change?.diff ?? '');
    const hasDiff = typeof change?.diff === 'string';
    const hasMeaningfulDiff = hasDiff && rawDiff.trim().length > 0;
    const diffWasShortened = rawDiff.length > MAX_DIFF_PREVIEW_LENGTH;
    const rawKind = change?.kind;
    const kind =
      typeof rawKind === 'string'
        ? rawKind
        : rawKind && typeof rawKind === 'object'
          ? String(rawKind.type || 'update')
          : 'update';
    const movePath = String(
      (rawKind && typeof rawKind === 'object' && (rawKind.move_path || rawKind.movePath)) ||
        change?.move_path ||
        change?.movePath ||
        '',
    );
    const counts = countDiff(rawDiff);
    const normalizedKind = kind.toLowerCase();
    const path = String(change?.path || '').trim();
    const moveIsComplete = normalizedKind !== 'move' || Boolean(movePath);
    const exactMoveWithoutDiff = normalizedKind === 'move' && Boolean(path) && Boolean(movePath) && hasDiff;
    return {
      path: path || 'Unknown file',
      kind,
      movePath,
      diff: diffWasShortened
        ? `${rawDiff.slice(0, MAX_DIFF_PREVIEW_LENGTH)}\n\n[Diff preview shortened. Use the terminal version to review the complete change.]`
        : rawDiff,
      reviewComplete:
        Boolean(path) && !diffWasShortened && moveIsComplete && (hasMeaningfulDiff || exactMoveWithoutDiff),
      additions: counts.additions,
      deletions: counts.deletions,
    };
  });
}

function normalizeLegacyFileChanges(fileChanges) {
  if (!fileChanges || typeof fileChanges !== 'object' || Array.isArray(fileChanges)) {
    return [];
  }
  return normalizeFileChanges(
    Object.entries(fileChanges).map(([filePath, change]) => {
      const rawType = change?.kind || change?.type || 'update';
      const typeLabel = (
        typeof rawType === 'string' ? rawType : String(rawType?.type || 'update')
      ).toLowerCase();
      let diff;
      if (typeLabel === 'update' || typeLabel === 'move') {
        diff = typeof change?.unified_diff === 'string' ? change.unified_diff : typeLabel === 'move' ? '' : undefined;
      } else if (typeLabel === 'add' || typeLabel === 'delete') {
        if (typeof change?.content === 'string') {
          diff = change.content
            .split(/\r?\n/u)
            .map((line) => `${typeLabel === 'delete' ? '-' : '+'}${line}`)
            .join('\n');
        }
      }
      return {
        path: filePath,
        kind: rawType,
        movePath: change?.move_path || change?.movePath || '',
        diff,
      };
    }),
  );
}

function isCompleteFileReview(changes) {
  return Array.isArray(changes) && changes.length > 0 && changes.every((change) => change?.reviewComplete === true);
}

function toViewItem(item, turn = {}) {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const base = {
    id: String(item.id || `${item.type || 'item'}-${Math.random().toString(16).slice(2)}`),
    turnId: String(turn.id || ''),
    turnStatus: String(turn.status || ''),
  };

  switch (item.type) {
    case 'userMessage':
      return { ...base, kind: 'user', text: boundedText(extractUserText(item.content), 100_000) };
    case 'agentMessage':
      return {
        ...base,
        kind: 'assistant',
        text: boundedText(item.text || '', 100_000),
        phase: item.phase || null,
      };
    case 'plan':
      return { ...base, kind: 'plan', text: boundedText(item.text || '') };
    case 'reasoning':
      return {
        ...base,
        kind: 'reasoning',
        text: boundedText(Array.isArray(item.summary) ? item.summary.join('\n\n') : ''),
      };
    case 'commandExecution':
      return {
        ...base,
        kind: 'command',
        command: boundedText(item.command || '', 8_000),
        cwd: String(item.cwd || ''),
        status: String(item.status || 'inProgress'),
        output: boundedText(item.aggregatedOutput || ''),
        exitCode: item.exitCode ?? null,
        durationMs: item.durationMs ?? null,
      };
    case 'fileChange':
      return {
        ...base,
        kind: 'fileChange',
        status: String(item.status || 'inProgress'),
        changes: normalizeFileChanges(item.changes),
      };
    case 'mcpToolCall':
      return {
        ...base,
        kind: 'tool',
        label: `${item.server || 'Tool'}: ${item.tool || 'call'}`,
        status: String(item.status || 'inProgress'),
        detail: boundedText(JSON.stringify(item.arguments ?? {}, null, 2), 10_000),
      };
    case 'webSearch':
      return {
        ...base,
        kind: 'tool',
        label: 'Web search',
        status: 'completed',
        detail: boundedText(item.query || item.action?.query || ''),
      };
    case 'contextCompaction':
      return { ...base, kind: 'notice', text: 'Codex compacted this chat to keep working.' };
    case 'imageView':
      return { ...base, kind: 'tool', label: 'Viewed an image', status: 'completed', detail: String(item.path || '') };
    default:
      return {
        ...base,
        kind: 'tool',
        label: String(item.type || 'Codex activity'),
        status: String(item.status || 'completed'),
        detail: '',
      };
  }
}

function flattenTurns(turns) {
  const output = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    for (const item of Array.isArray(turn?.items) ? turn.items : []) {
      const viewItem = toViewItem(item, turn);
      if (viewItem && !(viewItem.kind === 'reasoning' && !viewItem.text)) {
        output.push(viewItem);
      }
    }
  }
  return output;
}

function flattenThread(thread) {
  return flattenTurns(thread?.turns || []);
}

module.exports = {
  boundedText,
  compactTitle,
  countDiff,
  exactNetworkTarget,
  extractUserText,
  flattenThread,
  flattenTurns,
  isCompleteFileReview,
  normalizeLegacyFileChanges,
  normalizeFileChanges,
  statusLabel,
  threadTitle,
  toThreadSummary,
  toViewItem,
  workspaceName,
};
