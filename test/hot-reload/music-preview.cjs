const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

async function until(check, description, timeout = 120000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + description);
}

async function checkMedia(site, baseline = false, libraryTest = !baseline) {
  const uri = vscode.Uri.file(site);
  const panel = vscode.window.createWebviewPanel('huxerui.musicTest', 'Music runtime test', vscode.ViewColumn.One,
    { enableScripts: true, localResourceRoots: [uri] });
  const web = panel.webview;
  const base = web.asWebviewUri(vscode.Uri.joinPath(uri, 'huxer_music.js')).toString();
  let timer;
  let messages;
  const stages = [];
  try {
    const received = new Promise((resolve, reject) => {
      messages = web.onDidReceiveMessage(data => {
        if (data.stage) stages.push(data.stage);
        else if (data.error) reject(new Error(stages.join(' → ') + ': ' + data.error));
        else resolve(data);
      });
      timer = setTimeout(() => reject(new Error('Timed out waiting for media validation after ' + stages.join(' → '))), 65000);
    });
    const csp = web.cspSource;
    web.html = `<!doctype html><html><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp} 'unsafe-inline' 'wasm-unsafe-eval'; connect-src ${csp}; style-src 'unsafe-inline'; img-src ${csp} data: blob:; media-src ${csp} blob:; worker-src blob:">
      <style>html,body,#huxerui-root{height:100%;width:100%;margin:0}#huxerui-root{min-width:1040px;min-height:720px}</style>
      </head><body><div id="huxerui-root"></div><script type="module">
      const api = acquireVsCodeApi();
      const stage = name => api.postMessage({ stage: name });
      stage('script started');
      const elements = [];
      const original = document.createElement;
      document.createElement = function (name, ...args) {
        const element = original.call(this, name, ...args);
        if (element instanceof HTMLMediaElement) elements.push(element);
        return element;
      };
      const until = async (check, description) => {
        const end = performance.now() + 15000;
        while (performance.now() < end) {
          const result = check();
          if (result) return result;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('Timed out waiting for ' + description);
      };
      const apply = async (app, url, revision, diagnostics) => {
        const name = 'patch-' + revision + '.wasm';
        const response = await fetch(new URL(name, url));
        if (!response.ok) throw new Error('Could not download ' + name);
        app.FS.writeFile(name, new Uint8Array(await response.arrayBuffer()));
        app._preview_load(revision);
        await until(() => {
          const loaded = app._preview_loaded();
          if (loaded < 0 || diagnostics.some(line => line.startsWith('Aborted('))) throw new Error(diagnostics.join(' '));
          return loaded === revision;
        }, 'application Side module');
        if (!app._preview_commit(revision)) throw new Error('Could not publish the Side entry');
        await until(() => {
          const fault = diagnostics.find(line => line.includes('recomposition failed'));
          if (fault) throw new Error(fault);
          return app._preview_composed() === revision;
        }, 'updated application Scope');
      };
      try {
        const url = ${JSON.stringify(base)};
        const { default: create } = await import(url);
        stage('module imported');
        const diagnostics = [];
        const app = await create({
          huxeruiStorageKey: 'dev.huxerui.music.test',
          locateFile: name => new URL(name, url).href,
          printErr: error => diagnostics.push(String(error)),
        });
        stage('Wasm instantiated');
        let attachedPlayer;
        let originalLoad;
        const bundleFactory = app.createMediaPlayerBundle;
        app.createMediaPlayerBundle = (...args) => {
          diagnostics.push('Media bundle created');
          const bundle = bundleFactory.apply(app, args);
          const makePlayer = bundle.factory.create;
          bundle.factory.create = (...playerArgs) => {
            diagnostics.push('Media player created');
            const player = makePlayer.apply(bundle.factory, playerArgs);
            attachedPlayer = player;
            for (const method of ['load', 'error']) {
              const action = player[method];
              player[method] = function (...actionArgs) {
                diagnostics.push(String(method === 'error' ? actionArgs.slice(0, 2).join(' ') : method));
                if (method === 'load') originalLoad = actionArgs[0];
                return action.apply(this, actionArgs);
              };
            }
            return player;
          };
          return bundle;
        };
        if (!app.mountHuxerUI('#huxerui-root')) throw new Error('Music mount failed: ' + diagnostics.join(' '));
        stage('app mounted');
        const canvas = document.querySelector('#huxerui-root canvas');
        if (${libraryTest}) {
          await until(() => diagnostics.includes('music-test-page:0'), 'desktop layout');
          await apply(app, url, 1, diagnostics);
          const { left, top } = canvas.getBoundingClientRect();
          const click = { bubbles: true, clientX: left + 60, clientY: top + 184,
            pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
          canvas.dispatchEvent(new PointerEvent('pointerdown', { ...click, buttons: 1 }));
          canvas.dispatchEvent(new PointerEvent('pointerup', { ...click, buttons: 0 }));
          await until(() => diagnostics.includes('music-test-page:2'), 'Your Library page');
          stage('library selected');
        }
        await until(() => originalLoad, 'application media request');
        let source = 'application request';
        if (diagnostics.some(line => line.includes('Use FileReference for browser files'))) {
          // The ordinary Web build also rejects this virtual filesystem source.
          // Feed the same packaged MP3 through the existing browser Media player.
          const media = app.FS.readFile('/huxerui/app/raw/good-to-go.mp3');
          const audioUrl = URL.createObjectURL(new Blob([media], { type: 'audio/mpeg' }));
          const P = app.HuxerUI.PlatformPayload;
          await attachedPlayer.load(P.object({
            generation: originalLoad.requireField('generation'),
            headers: P.object({}),
            kind: P.string('url'),
            value: P.string(audioUrl),
          }));
          source = 'bundled MP3 via an object URL';
        }
        const track = await until(() => elements.find(element => element.readyState >= 2), 'bundled track metadata')
          .catch(error => { throw Error(error.message + '. Media: ' +
            JSON.stringify(elements.map(element => [element.readyState, element.error?.message])) +
            '. Diagnostics: ' + diagnostics.join(' | ')); });
        stage('track decoded');
        track.muted = true;
        const started = track.play();
        await Promise.race([started, until(() => !track.paused && track.currentTime > 0, 'media play request')]);
        await until(() => track.currentTime > 0.05, 'audio playback');
        const before = track.currentTime;
        const player = attachedPlayer;
        stage('audio playing');
        if (${baseline}) {
          api.postMessage({ baselineAudio: true });
        } else {
          await apply(app, url, 2, diagnostics);
          if (${libraryTest} && !diagnostics.includes('music-test-patched-page:2')) {
            throw new Error('Patch did not preserve Your Library');
          }
          if (canvas !== document.querySelector('#huxerui-root canvas') || player !== attachedPlayer || track.paused) {
            throw new Error('Patch discarded the canvas or stopped the original track');
          }
          await until(() => track.currentTime > before + 0.1, 'audio playback after patch');
          api.postMessage({ sameCanvas: true, retainedLibrary: ${libraryTest}, continuousAudio: true, source,
            secondsBefore: before, secondsAfter: track.currentTime });
        }
      } catch (error) { api.postMessage({ error: String(error.stack || error) }); }
      </script></body></html>`;
    return await received;
  } finally {
    clearTimeout(timer);
    messages?.dispose();
    panel.dispose();
  }
}

exports.run = async () => {
  const workspace = vscode.workspace.workspaceFolders[0].uri;
  if (process.env.HUXERUI_MUSIC_MEDIA_SITE) {
    const outcome = path.join(workspace.fsPath, 'music-media-result.json');
    try {
      const playback = await checkMedia(process.env.HUXERUI_MUSIC_MEDIA_SITE, process.env.HUXERUI_MUSIC_MEDIA_BASELINE === '1', false);
      await fs.writeFile(outcome, JSON.stringify({ passed: true, playback }, null, 2));
    } catch (error) {
      await fs.writeFile(outcome, JSON.stringify({ passed: false, error: String(error.stack || error) }, null, 2));
      throw error;
    }
    return;
  }
  const result = path.join(workspace.fsPath, 'music-preview-result.json');
  const sites = path.join(workspace.fsPath, 'build', 'live-preview', '.preview-sites');
  const snapshot = async (revision, only) => {
    const session = (await fs.readdir(sites).catch(() => [])).find(name => name.startsWith('session-'));
    if (!session) return;
    const directory = path.join(sites, session);
    const children = await fs.readdir(directory).catch(() => []);
    const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs).find(item => item.label.endsWith(' Preview'));
    if (!tab) return;
    const hot = children.find(name => name.startsWith('hot-'));
    if (!hot && children.some(name => name.startsWith('site-'))) throw new Error('Huxer-Music fell back to full preview.');
    if (!hot || (only && only.hot !== hot)) return;
    const site = path.join(directory, hot, 'site');
    const patch = path.join(site, 'patch-' + revision + '.wasm');
    if (await fs.stat(patch).then(file => file.isFile(), () => false)) return { hot, site, tab, patch };
  };
  const sourceUri = vscode.Uri.joinPath(workspace, 'src', 'app.cpp');
  const shell = vscode.Uri.joinPath(workspace, 'platform', 'web', 'index.html.in').fsPath;
  const [originalText, html] = await Promise.all([fs.readFile(sourceUri.fsPath, 'utf8'), fs.readFile(shell, 'utf8')]);
  try {
    const state = 'const State<AppPage> page = UseState(AppPage::ForYou);';
    assert.ok(originalText.includes(state));
    await fs.writeFile(sourceUri.fsPath, '#include <cstdio>\n' + originalText.replace(state,
      state + '\n  std::fprintf(stderr, "music-test-page:%d\\n", static_cast<int>(page.Get()));'));
    await fs.writeFile(shell, html.replace('</style>', '#huxerui-root{min-width:1040px;min-height:720px}</style>'));
    const source = await vscode.workspace.openTextDocument(sourceUri);
    const text = source.getText();
    await vscode.window.showTextDocument(source);
    await vscode.commands.executeCommand('huxerui.preview');
    const original = await until(() => snapshot(1), 'Huxer-Music dynamic preview');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(source.uri, new vscode.Range(source.positionAt(0), source.positionAt(text.length)),
      text.replace('music-test-page:%d', 'music-test-patched-page:%d'));
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(await source.save());
    const patch = await until(() => snapshot(2, original), 'Huxer-Music patch in the same Webview');
    assert.equal(patch.tab, original.tab);
    assert.ok((await fs.readFile(patch.patch)).includes('music-test-patched-page:'));
    assert.ok((await fs.readFile(path.join(patch.site, 'huxer_music.html'), 'utf8')).includes('Huxer-Music'));
    const playback = await checkMedia(patch.site);
    await fs.writeFile(result, JSON.stringify({ passed: true, sameWebview: true, playback }, null, 2));
  } catch (error) {
    await fs.writeFile(result, JSON.stringify({ passed: false, error: String(error.stack || error) }, null, 2));
    throw error;
  } finally {
    await Promise.all([fs.writeFile(sourceUri.fsPath, originalText), fs.writeFile(shell, html)]);
  }
};
