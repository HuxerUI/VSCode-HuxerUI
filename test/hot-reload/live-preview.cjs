// Run with VS Code --extensionDevelopmentPath and --extensionTestsPath in a fixture workspace.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async () => {
  const workspace = vscode.workspace.workspaceFolders[0].uri;
  const build = path.join(workspace.fsPath, 'build', 'live-preview');
  const result = path.join(workspace.fsPath, 'result.json');
  const phases = [];
  const snapshot = async () => {
    const sites = path.join(build, '.preview-sites');
    const dirs = await fs.readdir(sites).catch(() => []);
    const session = dirs.find(name => name.startsWith('session-'));
    const children = session ? await fs.readdir(path.join(sites, session)).catch(() => []) : [];
    const hot = children.find(name => name.startsWith('hot-'));
    const patches = hot ? await fs.readdir(path.join(sites, session, hot, 'site')).catch(() => []) : [];
    const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs)
      .find(tab => tab.input instanceof vscode.TabInputWebview && tab.label.includes('Preview'));
    return { hot, patches, session, full: children.filter(name => name.startsWith('site-')), label: tab?.label, tab };
  };
  const wait = async (phase, check, timeout = 45000) => {
    const deadline = Date.now() + timeout;
    let state;
    do {
      state = await snapshot();
      if (check(state)) {
        const { tab, ...data } = state;
        phases.push({ phase, ...data });
        return state;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    const { tab, ...data } = state;
    throw new Error(phase + ': ' + JSON.stringify(data));
  };
  const save = async (document, source) => {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), source);
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(await document.save());
  };
  try {
    const component = vscode.workspace.getConfiguration('huxerui', workspace).get('preview.hotReload');
    if (!component?.source) {
      await assert.rejects(fs.stat(path.join(workspace.fsPath, '.vscode', 'settings.json')), { code: 'ENOENT' });
    }
    const sourcePath = component?.source ??
      await fs.stat(path.join(workspace.fsPath, 'component.cpp')).then(() => 'component.cpp', error => {
        if (error.code !== 'ENOENT') throw error;
        return 'examples/preview/component.cpp';
      });
    const source = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(workspace, sourcePath));
    const original = source.getText();
    await vscode.window.showTextDocument(source);
    const settled = ({ label }) => label?.endsWith(' Preview');
    if (process.env.HUXERUI_PREVIEW_BENCHMARK === '1') {
      const variants = {
        structure: n => original.replace('Text("First"),', n % 2 ? 'Text("First"), Text("Extra"),' : 'Text("First"), Spacer(),'),
        logic: n => original.replace('++count;', 'count += ' + n + ';'),
        style: n => original.replace('Text("First")', 'Text("First").With(Frame{' + (120 + n) + ', 30})'),
      };
      let revision = 0;
      const measurements = {};
      for (const [kind, editSource] of Object.entries(variants)) {
        await vscode.commands.executeCommand('huxerui.preview');
        const startPatch = 'patch-' + (++revision) + '.wasm';
        const host = await wait('opened for ' + kind, state => state.hot && state.patches.includes(startPatch) && settled(state));
        const times = [];
        for (let n = 1; n <= 20; n++) {
          const nextPatch = 'patch-' + (++revision) + '.wasm';
          const started = performance.now();
          await save(source, editSource(n));
          await wait(kind + ' ' + n, state => state.hot === host.hot && state.patches.includes(nextPatch) && settled(state), 15000);
          times.push(Math.round(performance.now() - started));
        }
        const sorted = times.slice().sort((a, b) => a - b);
        measurements[kind] = { samples: times, medianMs: (sorted[9] + sorted[10]) / 2, p95Ms: sorted[18] };
      }
      await fs.writeFile(result, JSON.stringify({ passed: true, measurements }, null, 2));
      return;
    }
    await vscode.commands.executeCommand('huxerui.preview');
    const active = await wait('opened hot preview', state => state.hot && state.patches.includes('patch-1.wasm') && settled(state));
    await save(source, original.replace('First', 'Second'));
    await wait('updated same site', state => state.hot === active.hot && state.patches.includes('patch-2.wasm') && settled(state));
    await save(source, original.replace('First', 'Third'));
    await save(source, original.replace('First', 'Fourth'));
    const rapid = await wait('latest rapid save',
      state => state.hot === active.hot && state.patches.includes('patch-4.wasm') && settled(state));
    assert.equal(rapid.tab, active.tab);
    await save(source, original.replace('auto count = UseState(0);', 'auto count = UseState(0);\n#error invalid preview component'));
    await wait('failed compile kept previous site', state => state.hot === active.hot && state.label?.includes('Build Failed'));
    await save(source, original.replace('First', 'Recovered'));
    await wait('next save recovered', state => state.hot === active.hot && state.patches.includes('patch-6.wasm') && settled(state));
    let revision = 6;
    if (!component?.source) {
      const cards = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(source.uri, '..', 'cards.cpp'));
      const initialCards = cards.getText();
      const detail = initialCards.replace('Detail original', 'Detail changed independently');
      await save(cards, detail);
      const checkPatch = async (label, content) => {
        const file = 'patch-' + (++revision) + '.wasm';
        const state = await wait(label, item => item.hot === active.hot && item.patches.includes(file) && settled(item));
        assert.equal(state.tab, active.tab);
        const bytes = await fs.readFile(path.join(build, '.preview-sites', state.session, state.hot, 'site', file));
        assert.ok(bytes.includes(content), 'Expected selected factory to have compiled ' + content);
      };
      await checkPatch('switched to a different source in the same Webview', 'Detail changed independently');
      const overview = detail.replace('Overview original', 'Overview changed independently');
      await save(cards, overview);
      await checkPatch('identified a different factory in the same source', 'Overview changed independently');
      await save(cards, overview.replace('Detail changed', 'Detail edited').replace('Overview changed', 'Overview edited'));
      const fallback = 'site-' + (++revision);
      await wait('multiple changed components fell back', state => !state.hot && state.full.includes(fallback) && settled(state));
      await save(source, original.replace('First', 'Automatic after fallback'));
      const reentry = 'patch-' + (++revision) + '.wasm';
      await wait('next suitable save reenabled hot preview',
        state => state.hot && state.hot !== active.hot && state.patches.includes(reentry) && settled(state));
    }
    const app = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(source.uri, '..', 'app.cpp'));
    await save(app, app.getText() + '\n// Full preview configuration change.\n');
    const ordinary = 'site-' + (++revision);
    await wait('non-component save fell back', state => !state.hot && state.full.includes(ordinary) && settled(state));
    await vscode.window.showTextDocument(source);
    await vscode.commands.executeCommand('huxerui.preview');
    const restart = 'patch-' + (++revision) + '.wasm';
    await wait('reopened with a fresh hot host', state => state.hot && state.hot !== active.hot &&
      state.patches.includes(restart) && settled(state));
    await save(source, original.replace('Text("First")', 'Text(AppLabel())'));
    const missing = 'site-' + (++revision);
    const full = await wait('missing Side symbol fell back', state => !state.hot && state.full.includes(missing) && settled(state));
    assert.ok(await vscode.window.tabGroups.close(full.tab));
    await wait('closed session', state => !state.tab && !state.full.length && !state.hot, 10000);
    await fs.writeFile(result, JSON.stringify({ passed: true, phases }, null, 2));
  } catch (error) {
    await fs.writeFile(result, JSON.stringify({ passed: false, error: String(error.stack || error), phases }, null, 2));
    throw error;
  }
};
