'use strict';

const { EventEmitter } = require('events');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const DEFAULT_TIMEOUT_MS = 30_000;

function cleanLines(value) {
  return String(value || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function describeExecutable(executablePath) {
  const resolved = path.resolve(executablePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Codex CLI was not found at ${resolved}`);
  }

  const expectedName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  if (path.basename(resolved).toLowerCase() !== expectedName) {
    throw new Error(
      `CLI Chat View will only start an executable named ${expectedName}. Leave the Codex path setting empty to search PATH automatically.`,
    );
  }

  return { command: resolved, displayPath: resolved };
}

function isCodexVersionText(value) {
  return /^codex-cli\s+\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(String(value || '').trim());
}

function windowsTarget() {
  if (process.arch === 'arm64') {
    return {
      packageName: 'codex-win32-arm64',
      triple: 'aarch64-pc-windows-msvc',
    };
  }
  return {
    packageName: 'codex-win32-x64',
    triple: 'x86_64-pc-windows-msvc',
  };
}

function resolveNativeFromNpmWrapper(wrapperPath) {
  if (process.platform !== 'win32') {
    return null;
  }
  const extension = path.extname(wrapperPath).toLowerCase();
  if (extension !== '.cmd' && extension !== '.ps1' && extension !== '') {
    return null;
  }

  const npmBin = path.dirname(path.resolve(wrapperPath));
  const codexRoot = path.join(npmBin, 'node_modules', '@openai', 'codex');
  const target = windowsTarget();
  const candidates = [
    path.join(
      codexRoot,
      'node_modules',
      '@openai',
      target.packageName,
      'vendor',
      target.triple,
      'bin',
      'codex.exe',
    ),
    path.join(codexRoot, 'vendor', target.triple, 'bin', 'codex.exe'),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function resolveCodexExecutable(configuredPath = '') {
  const explicitPath = String(configuredPath || '').trim();
  if (explicitPath) {
    const npmExecutable = resolveNativeFromNpmWrapper(explicitPath);
    if (npmExecutable) {
      return describeExecutable(npmExecutable);
    }
    return describeExecutable(explicitPath);
  }

  if (process.platform === 'win32') {
    const result = spawnSync('where.exe', ['codex'], {
      encoding: 'utf8',
      windowsHide: true,
    });

    const candidates = cleanLines(result.stdout);
    const npmExecutable = candidates
      .map((candidate) => resolveNativeFromNpmWrapper(candidate))
      .find(Boolean);
    if (npmExecutable) {
      return describeExecutable(npmExecutable);
    }

    const nativeExecutable = candidates.find(
      (candidate) => path.extname(candidate).toLowerCase() === '.exe' && fs.existsSync(candidate),
    );

    if (!nativeExecutable) {
      throw new Error(
        'Codex CLI was found only as a command wrapper. Set CLI Chat View: Codex Path to the native codex.exe file.',
      );
    }

    return describeExecutable(nativeExecutable);
  }

  const result = spawnSync('which', ['codex'], { encoding: 'utf8' });
  const candidate = cleanLines(result.stdout)[0];
  if (!candidate) {
    throw new Error('Codex CLI was not found on PATH.');
  }
  return describeExecutable(candidate);
}

function readCodexVersion(command) {
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  const versionText = cleanLines(result.stdout)[0] || cleanLines(result.stderr)[0];
  if (result.error || result.status !== 0 || !isCodexVersionText(versionText)) {
    throw new Error('The selected executable did not identify itself as a supported Codex CLI binary.');
  }
  return versionText;
}

class CodexAppServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.cwd = options.cwd || process.cwd();
    this.configuredPath = options.codexPath || '';
    this.clientVersion = options.clientVersion || '0.1.0';
    this.child = null;
    this.lineReader = null;
    this.pending = new Map();
    this.nextRequestId = 1;
    this.startPromise = null;
    this.ready = false;
    this.stopping = false;
    this.executable = null;
    this.version = null;
  }

  async start() {
    if (this.ready && this.child) {
      return this.connectionInfo();
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async startInternal() {
    this.stopping = false;
    this.executable = resolveCodexExecutable(this.configuredPath);
    this.version = readCodexVersion(this.executable.command);

    const child = spawn(this.executable.command, ['app-server', '--stdio'], {
      cwd: this.cwd,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    this.lineReader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lineReader.on('line', (line) => this.handleLine(line));
    child.stderr.on('data', (chunk) => this.emit('stderr', String(chunk)));
    child.on('error', (error) => this.handleProcessError(error));
    child.on('exit', (code, signal) => this.handleExit(code, signal));

    try {
      await this.request(
        'initialize',
        {
          clientInfo: {
            name: 'codex_cli_chat',
            title: 'CLI Chat View',
            version: this.clientVersion,
          },
          capabilities: {
            experimentalApi: false,
            requestAttestation: false,
          },
        },
        20_000,
      );
      this.notify('initialized');
      this.ready = true;
      this.emit('ready', this.connectionInfo());
      return this.connectionInfo();
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  connectionInfo() {
    return {
      path: this.executable?.displayPath || '',
      version: this.version || 'Codex CLI',
    };
  }

  request(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      return Promise.reject(new Error('Codex CLI is not connected.'));
    }

    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex did not answer ${method} within ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    const message = { method };
    if (params !== undefined) {
      message.params = params;
    }
    this.write(message);
  }

  respond(id, result) {
    this.write({ id, result });
  }

  respondError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) {
      error.data = data;
    }
    this.write({ id, error });
  }

  write(message) {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      throw new Error('Codex CLI is not connected.');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
  }

  handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) {
      return;
    }

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      this.emit('protocolWarning', `Ignored non-JSON output from Codex: ${trimmed.slice(0, 500)}`);
      return;
    }

    if (message.method && Object.prototype.hasOwnProperty.call(message, 'id')) {
      this.emit('serverRequest', message);
      return;
    }

    if (message.method) {
      this.emit('notification', message);
      return;
    }

    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        this.emit('protocolWarning', `Codex returned an unknown request id: ${String(message.id)}`);
        return;
      }

      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const detail = message.error.message || JSON.stringify(message.error);
        const error = new Error(`${pending.method} failed: ${detail}`);
        error.rpcError = message.error;
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
    }
  }

  handleProcessError(error) {
    this.emit('processError', error);
    this.rejectPending(error);
  }

  handleExit(code, signal) {
    const expected = this.stopping;
    this.ready = false;
    this.child = null;
    this.lineReader?.close();
    this.lineReader = null;
    this.rejectPending(new Error(`Codex CLI exited with code ${String(code)}.`));
    this.emit('exit', { code, signal, expected });
  }

  rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  stop() {
    this.stopping = true;
    this.ready = false;
    const child = this.child;
    this.child = null;
    this.lineReader?.close();
    this.lineReader = null;
    this.rejectPending(new Error('Codex CLI connection closed.'));
    if (!child) {
      return;
    }

    if (child.stdin.writable) {
      child.stdin.end();
    }
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
    }, 1_500);
    forceTimer.unref?.();
  }
}

module.exports = {
  CodexAppServer,
  cleanLines,
  describeExecutable,
  isCodexVersionText,
  readCodexVersion,
  resolveCodexExecutable,
  resolveNativeFromNpmWrapper,
};
