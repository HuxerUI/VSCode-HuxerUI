import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { canBuild, chooseProject, Project, projectsForFile, selectProject } from './projects';
import { Sdk, SdkSelection } from './sdk';
import { HuxerTasks } from './tasks';
import { prepareWebPreviewToolchain, WebPreviewToolchain } from './toolchain';
import { PreviewBuild, PreviewSite } from './webPreviewBuild';
import { detectPreviewComponent, HotPreview, isPreviewSource, PreviewComponent, previewSource,
  selectPreviewComponent } from './webHotReload';

function projectRelative(root: vscode.Uri, file: vscode.Uri): string | undefined {
  if (root.scheme !== file.scheme || root.authority !== file.authority) return;
  const relative = path.relative(root.fsPath, file.fsPath);
  const parts = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || ['..', '.git', '.huxerui', 'dist'].includes(parts[0]) ||
      (parts[0] === 'build' && parts[1] === 'live-preview')) return;
  return parts.join('/');
}

function cppText(text: string): string { return text.replace(/^\uFEFF/, ''); }

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function renderPage(webview: vscode.Webview, site: vscode.Uri, html: string, socket?: string): string {
  const head = /<head\b[^>]*>/i;
  if (!head.test(html)) {
    throw new Error('The generated Web entry page is missing a head element.');
  }
  const source = webview.cspSource;
  const base = webview.asWebviewUri(site.with({ path: site.path + '/' })).toString();
  // The SDK's trusted shell boots the Emscripten ES module from an inline module script.
  const policy = [
    "default-src 'none'", 'base-uri ' + source,
    "script-src " + source + " 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src " + source + " 'unsafe-inline'",
    'connect-src ' + source + (socket ? ' ' + socket : ' https: http: wss: ws:'),
    'img-src ' + source + ' data: blob: https:',
    'font-src ' + source + ' data: https:', 'media-src ' + source + ' blob: https:', 'worker-src ' + source + ' blob:',
  ].join('; ');
  return html.replace(head, tag => tag + '<meta http-equiv="Content-Security-Policy" content="' +
    escapeHtml(policy) + '"><base href="' + escapeHtml(base) + '">');
}

class PreviewSession {
  private readonly controller = new AbortController();
  private readonly subscriptions: vscode.Disposable[];
  private requested = 0;
  private requestedAt = 0;
  private attempted = 0;
  private running?: Promise<void>;
  private published?: PreviewSite;
  private closing?: Promise<void>;
  private hot?: HotPreview;
  private fullRequested = 0;
  private lastFull = 0;
  private pendingComponent?: PreviewComponent;
  private lastComponent?: PreviewComponent;
  private readonly savedSources = new Map<string, Promise<string | undefined>>();
  private saveRouting = Promise.resolve();

  constructor(
    private readonly project: Project,
    private readonly sdk: Sdk,
    private readonly tools: WebPreviewToolchain,
    private readonly tasks: HuxerTasks,
    private readonly log: vscode.OutputChannel,
    private readonly build: PreviewBuild,
    private readonly panel: vscode.WebviewPanel,
    private readonly templates: string,
    private readonly pinnedComponent: PreviewComponent | undefined,
    private readonly automatic: boolean,
    initialComponent: PreviewComponent | undefined,
    onClose: () => void,
  ) {
    const resources = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(project.root,
      '{resources/**,platform/web/**,examples/preview/resources/**,examples/preview/platform/web/**}'));
    const changed = (uri: vscode.Uri, current?: string, previous?: Promise<string | undefined>) => {
      this.saveRouting = this.saveRouting.then(() => this.saved(uri, current, previous)).catch(error => {
        if (!this.controller.signal.aborted) {
          void vscode.window.showErrorMessage(String(error));
        }
      });
    };
    this.subscriptions = [
      resources, resources.onDidChange(uri => changed(uri)), resources.onDidCreate(uri => changed(uri)),
      resources.onDidDelete(uri => changed(uri)),
      panel.webview.onDidReceiveMessage(message => {
        const generation = this.hot?.registerOrigin(message);
        if (generation) void panel.webview.postMessage({ type: 'preview_origin_ready', hostGeneration: generation });
      }),
      panel.onDidDispose(onClose),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        if (!vscode.workspace.getWorkspaceFolder(project.root)) {
          panel.dispose();
        }
      }),
      vscode.workspace.onDidSaveTextDocument(document => {
        // Resource directories also contain binary files saved by external editors.
        // Use only the filesystem notification there so a text save is not counted twice.
        const relative = projectRelative(project.root, document.uri);
        if (!relative || /^(?:examples\/preview\/)?(?:resources|platform\/web)\//.test(relative)) return;
        if (this.automatic && isPreviewSource(relative)) {
          const key = document.uri.toString();
          const previous = this.savedSources.get(key);
          const current = cppText(document.getText());
          this.savedSources.set(key, Promise.resolve(current));
          changed(document.uri, current, previous);
        } else changed(document.uri);
      }),
    ];
    if (automatic) {
      const remember = (document: vscode.TextDocument) => {
        if (!projectRelative(project.root, document.uri) || !isPreviewSource(document.uri.fsPath)) return;
        this.savedSources.set(document.uri.toString(), document.isDirty
          ? fs.readFile(document.uri.fsPath, 'utf8').then(cppText, () => undefined)
          : Promise.resolve(cppText(document.getText())));
      };
      vscode.workspace.textDocuments.forEach(remember);
      this.subscriptions.push(vscode.workspace.onDidOpenTextDocument(remember),
        vscode.workspace.onDidCloseTextDocument(document => this.savedSources.delete(document.uri.toString())));
    }
    this.requestBuild(pinnedComponent ?? initialComponent, true);
  }

  private async saved(file: vscode.Uri, current?: string, previous?: Promise<string | undefined>): Promise<void> {
    const root = this.project.root;
    if (this.controller.signal.aborted || !projectRelative(root, file)) return;
    const owners = await projectsForFile(file);
    if (!owners.some(owner => owner.root.toString() === root.toString())) return;
    if (this.pinnedComponent) {
      this.requestBuild(this.hot && path.relative(this.pinnedComponent.source, file.fsPath) === ''
        ? this.pinnedComponent : undefined);
      return;
    }
    const before = await previous;
    if (current !== undefined && current === before) return;
    const source = current !== undefined && before !== undefined && await previewSource(file.fsPath, root.fsPath);
    this.requestBuild(source && current !== undefined ?
      detectPreviewComponent(source, current, before, undefined, this.project.platforms.includes('web')) : undefined);
  }

  reveal(): void {
    this.panel.reveal(vscode.ViewColumn.Beside, true);
    this.requestBuild(this.lastComponent, true);
  }

  private status(title: string, message: string): void {
    const name = path.basename(this.project.root.fsPath) + ' Preview';
    this.panel.title = title ? name + ' (' + title + ')' : name;
    if (!this.published) {
      this.panel.webview.html = '<!doctype html><html><head><meta charset="utf-8">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body><p>' +
        escapeHtml(message) + '</p></body></html>';
    }
  }

  private requestBuild(component?: PreviewComponent, forceFull = false): void {
    if (!this.controller.signal.aborted) {
      ++this.requested;
      this.requestedAt = Date.now();
      this.pendingComponent = component;
      if (component) this.lastComponent = component;
      if (!component || forceFull || !this.hot) this.fullRequested = this.requested;
      this.hot?.supersede(this.requested);
      this.schedule();
    }
  }

  private schedule(): void {
    this.running ??= this.run().finally(() => {
      this.running = undefined;
      if (!this.controller.signal.aborted && this.attempted < this.requested) {
        this.schedule();
      }
    });
  }

  private async discard(site: PreviewSite, hot?: HotPreview): Promise<void> {
    hot?.close();
    try {
      if (hot) await this.build.discardHot(site.directory);
      else await this.build.discard(site);
    } catch (error) {
      this.log.appendLine('Previous preview cleanup: ' + error);
    }
  }

  private async publish(site: PreviewSite, hot?: HotPreview): Promise<void> {
    const uri = vscode.Uri.joinPath(this.project.root, ...path.relative(
      this.project.root.fsPath, site.directory).split(path.sep));
    const webview = this.panel.webview;
    const html = renderPage(webview, uri, site.html, hot?.endpoint);
    const previous = this.published;
    const previousHot = this.hot;
    webview.options = { ...webview.options, localResourceRoots: [uri] };
    webview.html = html;
    this.published = site;
    this.hot = hot;
    if (previous) await this.discard(previous, previousHot);
  }

  private async run(): Promise<void> {
    const { signal } = this.controller;
    while (!signal.aborted && this.attempted < this.requested) {
      const attempted = this.attempted = this.requested;
      const started = Date.now();
      const requestedAt = this.requestedAt;
      let candidate: PreviewSite | undefined;
      let hotRequested = this.pendingComponent;
      try {
        if (this.hot && hotRequested && this.fullRequested <= this.lastFull) {
          if (this.hot.restartRequired) {
            this.status('Hard Reload Required', 'Restart hot preview to release accumulated modules.');
            continue;
          }
          this.status('Compiling Component', 'Compiling component…');
          let side: string | undefined;
          try {
            side = await this.hot.prepareComponent(hotRequested);
          } catch (error) {
            if (signal.aborted || attempted !== this.requested) continue;
            this.log.appendLine('Full preview fallback: ' + (error instanceof Error ? error.message : String(error)));
          }
          if (signal.aborted || attempted !== this.requested) continue;
          if (side) {
            const patch = await this.hot.buildPatch(attempted, side);
            if (signal.aborted || attempted !== this.requested) continue;
            if (!patch) throw new Error('Component compilation failed. See the Build Web Preview task terminal.');
            const compiled = Date.now();
            const outcome = await this.hot.apply(patch, signal);
            if (signal.aborted || attempted !== this.requested || outcome.state === 'stale') continue;
            if (outcome.state === 'composed') {
              this.status('', '');
              this.log.appendLine('Patch #' + attempted + ' (' + hotRequested.factory + ') built in ' + (compiled - started) +
                ' ms, Scope and frame callback in ' + (Date.now() - compiled) +
                ' ms, total ' + (Date.now() - requestedAt) + ' ms.');
              continue;
            }
            if (outcome.state === 'limit') {
              this.log.appendLine('Hot preview reached its module budget. Use Hard Reload to start a fresh session.');
              this.status('Hard Reload Required', 'Restart hot preview to release accumulated modules.');
              continue;
            }
            if (outcome.state === 'failed') this.log.appendLine('Full preview fallback: ' + outcome.message);
          }
          hotRequested = undefined;
          this.fullRequested = attempted;
        }
        this.status('Building', 'Building Web preview…');
        const app = await this.build.compile(this.project, this.sdk, this.tools, this.tasks, signal, !!hotRequested);
        const compiled = Date.now();
        if (signal.aborted || attempted !== this.requested) {
          continue;
        }
        candidate = await this.build.stage(app, attempted);
        if (signal.aborted || attempted !== this.requested) {
          continue;
        }
        if (hotRequested) {
          let hot: HotPreview | undefined;
          try {
            hot = await HotPreview.start(hotRequested, app, this.build, this.project, this.sdk, this.tools,
              this.tasks, this.templates, signal, () => {
                if (this.hot === hot) this.requestBuild(this.lastComponent, true);
              }, message => {
                if (this.hot !== hot) return;
                this.log.appendLine('Full preview fallback: ' + message);
                this.requestBuild();
              });
            const patch = await hot.buildPatch(attempted, await hot.prepareComponent(hotRequested));
            if (signal.aborted || attempted !== this.requested) continue;
            if (!patch) throw new Error('Could not build the initial component patch.');
            hot.supersede(attempted);
            await this.publish(hot.site, hot);
            this.lastFull = attempted;
            const outcome = await hot.apply(patch, signal);
            if (signal.aborted || attempted !== this.requested || outcome.state === 'stale') continue;
            if (outcome.state === 'composed') {
              this.status('', '');
              this.log.appendLine(app.target + ' hot preview started in ' + (Date.now() - started) + ' ms.');
              continue;
            }
            if (outcome.state === 'failed') throw new Error(outcome.message);
          } catch (error) {
            if (signal.aborted || attempted !== this.requested) continue;
            this.log.appendLine('Full preview fallback: ' + (error instanceof Error ? error.message : String(error)));
          } finally {
            if (hot && hot !== this.hot) await this.discard(hot.site, hot);
          }
        }
        await this.publish(candidate);
        this.lastFull = attempted;
        this.status('', '');
        this.log.appendLine(app.target + ' #' + attempted + ' built in ' + (compiled - started) +
          ' ms, staged and published in ' + (Date.now() - compiled) + ' ms.');
      } catch (error) {
        if (!signal.aborted && attempted === this.requested) {
          const message = error instanceof Error ? error.message : String(error);
          this.log.appendLine('Build #' + attempted + ' failed: ' + message);
          this.status('Build Failed', message);
          void vscode.window.showErrorMessage(message);
        }
      } finally {
        if (candidate && candidate !== this.published) {
          await this.build.discard(candidate).catch(error => console.error(error));
        }
      }
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.controller.abort();
      this.hot?.close();
      this.subscriptions.forEach(subscription => subscription.dispose());
      this.panel.dispose();
      this.closing = (this.running ?? Promise.resolve()).finally(() => this.build.close());
    }
    return this.closing;
  }
}

export class WebPreviews implements vscode.Disposable {
  private readonly log = vscode.window.createOutputChannel('HuxerUI Web Preview');
  private readonly sessions = new Map<string, PreviewSession>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly closing = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly sdks: SdkSelection, private readonly tasks: HuxerTasks,
              private readonly templates: string) {}

  async open(): Promise<void> {
    const activeEditor = vscode.window.activeTextEditor;
    const project = await selectProject(candidates => {
      const available = candidates.filter(p => p.buildSystem === 'cmake' && canBuild('web'));
      if (!available.length) {
        throw new Error('Open a HuxerUI CMake application or a library with examples/preview on a supported host.');
      }
      return chooseProject(available);
    });
    if (!project || this.disposed) {
      return;
    }
    const key = project.root.toString();
    const session = this.sessions.get(key);
    if (session) {
      session.reveal();
      return;
    }
    const pending = this.opening.get(key);
    if (pending) {
      return pending;
    }
    const opening = this.start(project, key, activeEditor).finally(() => this.opening.delete(key));
    this.opening.set(key, opening);
    await opening;
  }

  private async start(project: Project, key: string, editor?: vscode.TextEditor): Promise<void> {
    await this.closing.get(key);
    const sdk = await this.sdks.resolve(project.root);
    const tools = sdk && await prepareWebPreviewToolchain(this.tasks, project, sdk);
    if (!sdk || !tools || this.disposed || !vscode.workspace.getWorkspaceFolder(project.root)) {
      return;
    }
    const setting = vscode.workspace.getConfiguration('huxerui', project.root).get('preview.hotReload');
    const hasOverride = setting != null && (typeof setting !== 'object' || Object.keys(setting).length > 0);
    const supported = !vscode.env.remoteName && vscode.env.uiKind === vscode.UIKind.Desktop &&
      process.platform === 'win32' && process.arch === 'x64' && sdk.type === 'installed' &&
      ['0.5.0', '0.5.5'].includes(sdk.version);
    const automatic = supported && !hasOverride;
    let pinned: PreviewComponent | undefined;
    let initial: PreviewComponent | undefined;
    if (supported) {
      try {
        if (!automatic) {
          pinned = await selectPreviewComponent(setting, project.root.fsPath);
        } else if (editor && projectRelative(project.root, editor.document.uri)) {
          const source = await previewSource(editor.document.uri.fsPath, project.root.fsPath);
          if (source) {
            const dirty = editor.document.isDirty;
            const text = dirty ? await fs.readFile(source, 'utf8') : editor.document.getText();
            initial = detectPreviewComponent(source, cppText(text), undefined,
              dirty ? undefined : editor.document.offsetAt(editor.selection.active), project.platforms.includes('web'));
          }
        }
      } catch (error) {
        this.log.appendLine('Full preview fallback: ' + (error instanceof Error ? error.message : String(error)));
      }
    } else if (hasOverride) {
      this.log.appendLine('Full preview fallback: hot preview requires local Windows x64 and HuxerUI 0.5.0 or 0.5.5.');
    }
    const build = await PreviewBuild.open(project);
    if (this.disposed || !vscode.workspace.getWorkspaceFolder(project.root)) {
      await build.close();
      return;
    }
    let panel: vscode.WebviewPanel | undefined;
    try {
      panel = vscode.window.createWebviewPanel('huxerui.preview', 'HuxerUI Preview',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
      const session = new PreviewSession(project, sdk, tools, this.tasks, this.log, build, panel,
        this.templates, pinned, automatic, initial, () => this.close(key));
      this.sessions.set(key, session);
    } catch (error) {
      panel?.dispose();
      await build.close();
      throw error;
    }
  }

  private close(key: string): void {
    const session = this.sessions.get(key);
    if (session) {
      this.sessions.delete(key);
      const cleanup = session.close().catch(error => console.error(error)).finally(() => this.closing.delete(key));
      this.closing.set(key, cleanup);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const key of this.sessions.keys()) {
      this.close(key);
    }
    await Promise.allSettled([...this.opening.values(), ...this.closing.values()]);
    this.log.dispose();
  }
}
