const options = JSON.parse(document.getElementById('preview-options').textContent);
const vscode = acquireVsCodeApi();
const root = document.getElementById('huxerui-root');
let socket;
let app;
let fault;
let latest = 0;
let composed = 0;
let loads = 0;
let queued;
let running = false;
let download;

function send(type, revision, detail) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type, revision, detail, protocolVersion: 1,
      hostGeneration: options.hostGeneration, sessionId: options.sessionId }));
  }
}

function reportFault(message) {
  fault ??= String(message);
  send('failed', running ? latest : composed, fault);
}

window.addEventListener('error', event => reportFault(event.error?.message || event.message));
window.addEventListener('unhandledrejection', event => reportFault(event.reason?.message || event.reason));
function runtimeDiagnostic(message) {
  if (/HuxerUI (initial composition|recomposition|Web mount) failed|^Aborted\(/.test(message)) reportFault(message);
}
window.addEventListener('huxerui-preview-diagnostic', event => runtimeDiagnostic(event.detail));
document.getElementById('preview-restart').addEventListener('click', () => send('restart', composed));

function sleep() {
  return new Promise(resolve => setTimeout(resolve, 16));
}

async function waitFor(read, revision, description) {
  const end = performance.now() + 10000;
  while (read() !== revision) {
    if (fault || read() === -revision || performance.now() >= end) {
      throw new Error(fault || 'Timed out waiting for ' + description);
    }
    await sleep();
  }
}

async function apply(patch) {
  const { revision } = patch;
  if (revision === composed) {
    send('composed', revision);
    return;
  }
  if (revision < latest || fault) return;
  if (loads >= 32) {
    send('limit', revision);
    return;
  }
  try {
    const name = 'patch-' + revision + '.wasm';
    if (app._preview_loaded() !== revision) {
      download = new AbortController();
      const response = await fetch(new URL(patch.url, import.meta.url), { signal: download.signal });
      if (!response.ok) throw new Error('Could not download patch (' + response.status + ')');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== patch.byteLength) throw new Error('Patch size mismatch');
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') !== patch.sha256) {
        throw new Error('Patch checksum mismatch');
      }
      if (revision !== latest) return;
      app.FS.writeFile(name, bytes);
      loads += 1;
      try {
        app._preview_load(revision);
        await waitFor(() => app._preview_loaded(), revision, 'dynamic loader');
      } finally {
        app.FS.unlink(name);
      }
    }
    if (revision !== latest || socket.readyState !== WebSocket.OPEN) return;
    if (!app._preview_commit(revision)) throw new Error('Patch entry could not be committed');
    await waitFor(() => app._preview_composed(), revision, 'Scope recomposition');
    // This reports a completed Scope and a browser frame callback. The
    // platform does not expose a stable SDK hook for first-pixel timing.
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (fault) throw new Error(fault);
    composed = revision;
    send('composed', revision);
  } catch (error) {
    if (error.name === 'AbortError' && revision !== latest) return;
    fault ??= String(error.message || error);
    send('failed', revision, fault);
  } finally {
    download = undefined;
  }
}

async function processQueue() {
  if (running || !app) return;
  running = true;
  while (queued) {
    const patch = queued;
    queued = undefined;
    await apply(patch);
  }
  running = false;
}

function connect() {
  socket = new WebSocket(options.socket);
  socket.addEventListener('open', () => {
    if (fault) send('failed', composed, fault);
    else if (app) send('ready', composed);
  });
  socket.addEventListener('close', () => setTimeout(connect, 500));
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.protocolVersion !== 1 || message.hostGeneration !== options.hostGeneration ||
        message.sessionId !== options.sessionId ||
        !Number.isSafeInteger(message.revision) || message.revision < latest) return;
    if (message.revision > latest) {
      latest = message.revision;
      download?.abort();
    }
    if (message.type === 'reload_patch' && message.abiVersion === 1 &&
        message.url === 'patch-' + message.revision + '.wasm' &&
        message.entry === '__huxerui_preview_entry' && message.hostFingerprint === options.hostFingerprint) {
      queued = message;
      void processQueue();
    }
  });
}

function registerOrigin() {
  return new Promise((resolve, reject) => {
    const onMessage = event => {
      if (event.data?.type !== 'preview_origin_ready' || event.data.hostGeneration !== options.hostGeneration) return;
      clearTimeout(timeout);
      window.removeEventListener('message', onMessage);
      resolve();
    };
    const timeout = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      reject(new Error('Could not register the preview Webview origin'));
    }, 3000);
    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'preview_origin', origin: window.origin, hostGeneration: options.hostGeneration });
  });
}

try {
  await registerOrigin();
  connect();
  if (options.application) {
    await waitFor(() => globalThis.huxeruiPreviewModule?._preview_composed() ?? -1, 0, 'application Scope');
    app = globalThis.huxeruiPreviewModule;
  } else {
    const { default: create } = await import('./host.js');
    const module = await create({
      huxeruiStorageKey: options.storageKey,
      printErr: message => {
        runtimeDiagnostic(message);
        console.error(message);
      },
    });
    await document.fonts.ready;
    if (!module.mountHuxerUI('#huxerui-root')) throw new Error('HuxerUI Web session could not be mounted');
    await waitFor(() => module._preview_composed(), 0, 'initial Scope');
    app = module;
  }
  if (fault) send('failed', 0, fault);
  else send('ready', 0);
} catch (error) {
  reportFault(error.message || error);
}
