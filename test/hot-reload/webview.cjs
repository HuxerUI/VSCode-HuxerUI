// VS Code --extensionTestsPath entry. Set HUXERUI_WEB_PROBE to probe.py --web's output.
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');

exports.run = async function run() {
  const directory = await fs.realpath(process.env.HUXERUI_WEB_PROBE);
  const result = path.join(directory, 'webview-result.json');
  const root = vscode.Uri.file(directory);
  const panel = vscode.window.createWebviewPanel('huxerui.probe', 'HuxerUI Scope test', vscode.ViewColumn.One,
    { enableScripts: true, localResourceRoots: [root] });
  const web = panel.webview;
  const base = web.asWebviewUri(vscode.Uri.joinPath(root, 'host.mjs')).toString();
  let timer;
  const events = [];
  const revisions = process.env.HUXERUI_PROBE_MAIN_MODULE === '0' ? [] : [1, 2];
  try {
    const done = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for Webview')), 60000);
      web.onDidReceiveMessage(message => {
        events.push(message);
        if (message.error) reject(new Error(message.error));
        if (message.done) resolve();
      });
    });
    const source = web.cspSource;
    web.html = `<!doctype html><html><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source} 'unsafe-inline' 'wasm-unsafe-eval'; connect-src ${source}; style-src ${source} 'unsafe-inline'; img-src ${source} data: blob:; font-src ${source} data:; worker-src ${source} blob:">
      <style>html,body,#root{width:100%;height:100%;margin:0}</style></head><body><div id="root"></div>
      <script type="module">
        const api = acquireVsCodeApi();
        const send = message => api.postMessage(message);
        window.addEventListener('error', event => send({ error: String(event.error?.stack || event.message) }));
        window.addEventListener('unhandledrejection', event => send({ error: String(event.reason?.stack || event.reason) }));
        try {
          const url = ${JSON.stringify(base)};
          const { default: create } = await import(url);
          const app = await create({ huxeruiStorageKey: 'dev.huxerui.preview.probe', locateFile: name => new URL(name, url).href,
            printErr: diagnostic => send({ diagnostic }) });
          if (!app.mountHuxerUI('#root')) throw Error('Mount failed');
          const canvas = document.querySelector('#root canvas');
          if (!canvas) throw Error('No HuxerUI canvas after mount');
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          let previousImage;
          const observe = async version => {
            const until = performance.now() + 10000;
            while (performance.now() <= until) {
              if (app._probe_composed() === -2) throw Error('Failed to load ' + version);
              await frame();
              if (app._probe_composed() !== version) continue;
              if (document.querySelector('#root canvas') !== canvas) throw Error('Preview canvas was replaced');
              const image = canvas.toDataURL();
              if (image !== 'data:,' && image !== previousImage) {
                previousImage = image;
                send({ composed: version, canvasChanged: true });
                return;
              }
            }
            throw Error('No updated canvas for version ' + version);
          };
          await observe(0);
          for (const version of ${JSON.stringify(revisions)}) {
            const name = 'patch' + version + '.wasm';
            const response = await fetch(new URL(name, url));
            if (!response.ok) throw Error('Patch download failed: ' + response.status);
            app.FS.writeFile(name, new Uint8Array(await response.arrayBuffer()));
            app._probe_load(version);
            await observe(version);
          }
          send({ done: true });
        } catch (error) { send({ error: String(error.stack || error) }); }
      </script></body></html>`;
    await done;
    assert.deepEqual(events.filter(event => 'composed' in event).map(event => event.composed), [0, ...revisions]);
    await fs.writeFile(result, JSON.stringify({ success: true, events }, null, 2));
  } catch (error) {
    await fs.writeFile(result, JSON.stringify({ success: false, error: String(error), events }, null, 2));
    throw error;
  } finally {
    clearTimeout(timer);
    panel.dispose();
  }
};
