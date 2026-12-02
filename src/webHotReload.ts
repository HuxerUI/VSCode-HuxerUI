import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import * as path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import type { Project } from './projects';
import type { Sdk } from './sdk';
import type { HuxerTasks } from './tasks';
import type { WebPreviewToolchain } from './toolchain';
import type { PreviewBuild, PreviewSite, WebApp } from './webPreviewBuild';

export interface PreviewComponent {
  source: string;
  factory: string;
  application?: true;
}

interface ComponentBody {
  factory: string;
  declaration: number;
  start: number;
  end: number;
}

export function isPreviewSource(file: string): boolean {
  return /\.(cpp|cc|cxx)$/i.test(file);
}

function componentBodies(source: string, allowArguments: boolean): ComponentBody[] {
  // Retain offsets so braces in strings, comments and preprocessor directives
  // cannot change the ranges used to compare the two saved versions.
  const literals = /\/\*(?:[\s\S]*?\*\/|[\s\S]*$)|\/\/(?:\\\r?\n|[^\r\n])*|\b(?:u8|[uUL])?R"(?<delimiter>[^\s()\\"]{0,16})\([\s\S]*?\)\k<delimiter>"|"(?:\\[\s\S]|[^"\\\r\n])*"|(?<![\w'])(?:u8|[uUL])?'(?:\\[\s\S]|[^'\\\r\n])*'|^[ \t]*#(?:\\\r?\n|[^\r\n])*/gm;
  const code = source.replace(literals, token => token.replace(/[^\r\n]/g, ' '));
  const names = new Map<number, string>();
  for (const match of code.matchAll(/\bnamespace\s*((?:[a-zA-Z_]\w*(?:\s*::\s*[a-zA-Z_]\w*)*)?)\s*\{/g)) {
    names.set(match.index + match[0].length - 1, match[1].replace(/\s/g, ''));
  }
  const declarations = new Map<number, { name: string; offset: number }>();
  const factory = new RegExp(
    /\[\[\s*huxerui\s*::\s*composable\s*\]\]\s*(?:(?:static|inline)\s+)*(?:(?:::)?huxerui\s*::\s*)?View\s+([a-zA-Z_]\w*(?:\s*::\s*[a-zA-Z_]\w*)*)\s*\(/.source +
    (allowArguments ? /(?:[^(){};]|\([^(){};]*\))*/.source : /\s*(?:void\s*)?/.source) +
    /\)\s*(?:noexcept\s*)?\{/.source, 'g');
  for (const match of code.matchAll(factory)) {
    declarations.set(match.index + match[0].length - 1,
      { name: match[1].replace(/\s/g, ''), offset: match.index });
  }
  const stack: { namespace?: string; component?: Omit<ComponentBody, 'end'> }[] = [];
  const bodies: ComponentBody[] = [];
  for (const { index, 0: brace } of code.matchAll(/[{}]/g)) {
    if (brace === '{') {
      const declaration = declarations.get(index);
      const component = declaration && stack.every(item => item.namespace !== undefined)
        ? {
          factory: stack.map(item => item.namespace).filter(Boolean).concat(declaration.name).join('::'),
          declaration: declaration.offset, start: index + 1,
        } : undefined;
      stack.push({ namespace: names.get(index), component });
    } else {
      const component = stack.pop()?.component;
      if (component) bodies.push({ ...component, end: index });
    }
  }
  const counts = new Map<string, number>();
  for (const body of bodies) counts.set(body.factory, (counts.get(body.factory) ?? 0) + 1);
  return bodies.filter(body => counts.get(body.factory) === 1);
}

export function detectPreviewComponent(source: string, text: string, previous?: string,
                                       caret?: number, application = false): PreviewComponent | undefined {
  if (!isPreviewSource(source)) return;
  const declaration = /^\s*const\s+(?:huxerui::)?Application\s+application\s*\{\s*([a-zA-Z_]\w*(?:::[a-zA-Z_]\w*)*)\s*,\s*[a-zA-Z_]\w*(?:::[a-zA-Z_]\w*)*\s*\(\s*\)\s*\}\s*;/gm;
  const app = application ? [...text.matchAll(declaration)] : [];
  if (application && app.length !== 1) return;
  if (application && previous === undefined) return { source, factory: app[0][1], application: true };
  const current = componentBodies(text, application);
  let matches = current;
  if (previous !== undefined) {
    if (text === previous) return;
    const sharedDirectives = (value: string) => (value.match(
      /^[ \t]*#[ \t]*(?:define|undef|include|include_next|pragma)\b(?:\\\r?\n|[^\r\n])*/gm) ?? []).join('\n');
    if (sharedDirectives(text) !== sharedDirectives(previous)) return;
    const onlyBodyChanged = (base: string, changed: string, body: ComponentBody) =>
      changed.length >= body.start + base.length - body.end &&
      changed.startsWith(base.slice(0, body.start)) && changed.endsWith(base.slice(body.end));
    const before = componentBodies(previous, application);
    matches = current.filter(body => {
      const old = before.find(candidate => candidate.factory === body.factory);
      return onlyBodyChanged(text, previous, body) && (!old || onlyBodyChanged(previous, text, old));
    });
    if (!matches.length) {
      // Keep reporting compiler diagnostics for an edit inside a known body
      // even if the new text temporarily has an unmatched brace.
      matches = before.filter(body => !current.some(item => item.factory === body.factory) &&
        onlyBodyChanged(previous, text, body));
    }
  } else if (current.length > 1 && caret !== undefined) {
    matches = current.filter(body => body.declaration <= caret && caret <= body.end);
  }
  if (matches.length === 1) {
    return application ? { source, factory: app[0][1], application: true } : { source, factory: matches[0].factory };
  }
}

interface CompileGroup {
  language: string;
  compileCommandFragments?: { fragment: string }[];
  includes?: { path: string; isSystem?: boolean }[];
  defines?: { define: string }[];
  precompileHeaders?: unknown[];
}

function inside(root: string, value: string): boolean {
  const relative = path.relative(root, value);
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function exists(value: string): Promise<boolean> {
  return fs.stat(value).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
}

export async function selectPreviewComponent(setting: unknown, root: string): Promise<PreviewComponent | undefined> {
  if (setting === undefined || setting === null) return;
  const { source, factory } = setting as Partial<PreviewComponent>;
  if (typeof source !== 'string' || !isPreviewSource(source) || path.isAbsolute(source) ||
      typeof factory !== 'string' || !/^(?:[a-zA-Z_]\w*::)*[a-zA-Z_]\w*$/.test(factory)) {
    throw new Error('Set huxerui.preview.hotReload to a project-relative C++ source and a no-argument View factory.');
  }
  const file = await previewSource(path.resolve(root, source), root);
  if (!file) {
    throw new Error('The hot preview component must be a file inside the project.');
  }
  return { source: file, factory };
}

export async function previewSource(file: string, root: string): Promise<string | undefined> {
  if (!isPreviewSource(file) || !inside(root, file)) return;
  try {
    const resolved = await fs.realpath(file);
    if (inside(await fs.realpath(root), resolved) && (await fs.stat(resolved)).isFile()) return resolved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function compileGroup(build: string, app: WebApp, component: PreviewComponent): Promise<CompileGroup> {
  const reply = path.join(build, '.cmake', 'api', 'v1', 'reply');
  const read = async (file: string) => {
    if (typeof file !== 'string' || path.basename(file) !== file) throw new Error('Invalid CMake File API path.');
    return JSON.parse(await fs.readFile(path.join(reply, file), 'utf8'));
  };
  const index = (await fs.readdir(reply)).filter(file => /^index-.*\.json$/.test(file)).sort().at(-1);
  if (!index) throw new Error('CMake did not produce a preview code model.');
  const model = await read((await read(index)).reply['codemodel-v2'].jsonFile);
  const config = model.configurations.find((item: { name: string }) => item.name === 'Debug');
  const targetRef = config?.targets.find((item: { name: string }) => item.name === app.target);
  if (!targetRef) throw new Error('Could not locate the Debug preview target in CMake.');
  const target = await read(targetRef.jsonFile);
  const original = path.resolve(component.source);
  const name = path.basename(original);
  const paths = [original, original.replaceAll('\\', '/')];
  const hashes = new Set(paths.map(value => createHash('sha256').update(value).digest('hex').slice(0, 16)));
  const generatedPaths = [...hashes].map(hash => path.join(build, 'hcg', app.target, hash, name));
  const sources = target.sources.filter((item: { path: string; compileGroupIndex?: number }) => {
    if (typeof item.compileGroupIndex !== 'number') return false;
    const resolved = path.resolve(model.paths.source, item.path);
    return path.relative(original, resolved) === '' ||
      generatedPaths.some(generated => path.relative(generated, resolved) === '' ||
        path.relative(generated, path.resolve(build, item.path)) === '');
  });
  const group = sources.length === 1 && target.compileGroups[sources[0].compileGroupIndex] as CompileGroup;
  if (!group || group.language !== 'CXX' || group.precompileHeaders?.length) {
    throw new Error('The selected source needs a standalone C++ compile group in the preview target.');
  }
  const link: string[] = target.link?.commandFragments?.map((part: { fragment: string }) => part.fragment) ?? [];
  const usesWebBridge = link.some((flag, index) => {
    const script = flag === '--pre-js' ? link[index + 1] : /^--pre-js(?:=|\s+)(.+)$/.exec(flag)?.[1];
    return script && !/[\\/]HuxerUIWeb(?:PlatformRegistry|FileSystem)\.js"?$/.test(script);
  });
  if ((!component.application && usesWebBridge) ||
      /(?:-pthread|USE_PTHREADS|WASM_WORKERS|-fwasm-exceptions|--js-library)/.test(link.join(' '))) {
    throw new Error('The application uses a Web bridge or an ABI setting outside the single-component preview.');
  }
  return group;
}

function quote(value: string): string {
  if (/[;\r\n]|\$[<{]/.test(value)) throw new Error('Unsupported CMake compile argument in hot preview.');
  let equals = '=';
  while (value.includes(']' + equals + ']')) equals += '=';
  return '[' + equals + '[' + value + ']' + equals + ']';
}

function componentConfig(component: PreviewComponent, group: CompileGroup): string {
  const flags = group.compileCommandFragments?.map(item => item.fragment) ?? [];
  if (flags.some(flag => /(?:-pthread|-fwasm-exceptions|-flto|USE_PTHREADS|WASM_WORKERS|-Xclang|@|\n|\r)/.test(flag))) {
    throw new Error('The selected component uses an incompatible compile flag.');
  }
  const includes = group.includes ?? [];
  const set = (key: string, values: string[]) => 'set(' + key + ' ' + values.map(quote).join(' ') + ')';
  return [
    set('preview_source', [component.source.replaceAll('\\', '/')]),
    set('preview_factory', [component.factory]),
    set('preview_application', [component.application ? 'ON' : 'OFF']),
    set('preview_include', [path.dirname(component.source), ...includes.filter(item => !item.isSystem).map(item => item.path)]),
    set('preview_system_include', includes.filter(item => item.isSystem).map(item => item.path)),
    set('preview_define', group.defines?.map(item => item.define) ?? []),
    ...flags.map(flag => 'separate_arguments(_flag NATIVE_COMMAND ' + quote(flag) + ')\nlist(APPEND preview_option ${_flag})'),
  ].join('\n');
}

async function fingerprint(resources: string, files: string[], base: string[]): Promise<string> {
  const hash = createHash('sha256').update(JSON.stringify(base));
  for (const file of files) hash.update(await fs.readFile(file));
  const walk = async (directory: string) => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) {
        hash.update(path.relative(resources, file) + '\0');
        hash.update(createHash('sha256').update(await fs.readFile(file)).digest());
      } else throw new Error('Unexpected link in preview resources.');
    }
  };
  await walk(resources);
  return hash.digest('hex');
}

interface Patch {
  type: 'reload_patch';
  revision: number;
  hostFingerprint: string;
  entry: '__huxerui_preview_entry';
  abiVersion: 1;
  url: string;
  byteLength: number;
  sha256: string;
}

type Outcome = { state: 'composed' | 'stale' | 'limit' } | { state: 'failed'; message: string };

class PreviewSocket {
  private readonly generation = randomUUID();
  private readonly token = randomBytes(32).toString('hex');
  private readonly listener = createServer((_request, response) => response.writeHead(404).end());
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  private peer?: WebSocket;
  private patch?: Patch;
  private latest = 0;
  private acknowledged = 0;
  private connected = false;
  private atLimit = false;
  private error?: string;
  private origin?: string;
  private wake?: () => void;
  private disposed = false;
  endpoint = '';

  constructor(private readonly sessionId: string) {}

  async start(onRestart: () => void, onFault: (message: string) => void): Promise<void> {
    const fail = (message: string) => {
      if (this.error || this.disposed) return;
      this.error = message;
      if (this.wake) this.wake();
      else onFault(message);
    };
    this.listener.on('upgrade', (request, socket, head) => {
      if (request.url !== '/' + this.token || request.headers.host !== this.endpoint.slice('ws://'.length) ||
          !this.origin || request.headers.origin !== this.origin || this.disposed) {
        socket.destroy();
        return;
      }
      this.sockets.handleUpgrade(request, socket, head, peer => {
        this.peer?.terminate();
        this.peer = peer;
        this.connected = false;
        peer.on('error', () => peer.terminate());
        peer.on('close', () => {
          if (this.peer === peer) {
            this.peer = undefined;
            this.connected = false;
          }
        });
        peer.on('message', data => {
          if (this.peer !== peer) return;
          let message;
          try { message = JSON.parse(data.toString()); } catch { return peer.terminate(); }
          const { type, revision, protocolVersion, hostGeneration, sessionId, detail } = message ?? {};
          if (protocolVersion !== 1 || hostGeneration !== this.generation || sessionId !== this.sessionId ||
              !Number.isSafeInteger(revision) || revision < 0 || revision > this.latest) return;
          if (type === 'ready') {
            this.connected = true;
            this.acknowledged = Math.max(revision, this.acknowledged);
            this.send({ type: 'supersede', revision: this.latest });
            if (this.patch) this.send(this.patch);
          } else if (type === 'composed' && this.patch?.revision === revision) {
            this.acknowledged = revision;
          } else if (type === 'limit' && this.patch?.revision === revision) {
            this.atLimit = true;
          } else if (type === 'failed') {
            fail(typeof detail === 'string' && detail ? detail.slice(0, 1500) : 'Hot preview runtime failed.');
          } else if (type === 'restart' && this.connected) {
            onRestart();
          }
          this.wake?.();
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.listener.once('error', reject);
      this.listener.listen(0, '127.0.0.1', () => {
        this.listener.removeListener('error', reject);
        resolve();
      });
    });
    const address = this.listener.address();
    if (!address || typeof address === 'string') throw new Error('Could not start the preview WebSocket.');
    this.endpoint = 'ws://127.0.0.1:' + address.port;
    this.listener.on('error', error => fail(error.message));
  }

  pageOptions(hostFingerprint: string, storageKey: string, application: boolean): string {
    return JSON.stringify({ socket: this.endpoint + '/' + this.token, hostGeneration: this.generation,
      hostFingerprint, storageKey, application, sessionId: this.sessionId }).replaceAll('<', '\\u003c');
  }

  registerOrigin(message: { type?: string; hostGeneration?: string; origin?: string }): string | undefined {
    if (message?.type !== 'preview_origin' || message.hostGeneration !== this.generation ||
        typeof message.origin !== 'string' || !/^(?:https|vscode-webview):\/\/[a-z\d.-]+$/i.test(message.origin)) return;
    if (this.origin && this.origin !== message.origin) return;
    this.origin = message.origin;
    return this.generation;
  }

  private send(message: Patch | { type: 'supersede'; revision: number }): void {
    if (this.connected && this.peer?.readyState === WebSocket.OPEN) {
      this.peer.send(JSON.stringify({ ...message, protocolVersion: 1, hostGeneration: this.generation,
        sessionId: this.sessionId }));
    }
  }

  supersede(revision: number): void {
    this.latest = revision;
    if (this.patch && this.patch.revision < revision) this.patch = undefined;
    this.send({ type: 'supersede', revision });
    this.wake?.();
  }

  async apply(patch: Patch, signal: AbortSignal): Promise<Outcome> {
    if (patch.revision !== this.latest || signal.aborted || this.disposed) return { state: 'stale' };
    this.patch = patch;
    this.send(patch);
    const result = await new Promise<Outcome>(resolve => {
      const finish = (value: Outcome) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', check);
        this.wake = undefined;
        resolve(value);
      };
      const check = () => {
        if (signal.aborted || this.disposed || this.latest !== patch.revision) finish({ state: 'stale' });
        else if (this.atLimit) finish({ state: 'limit' });
        else if (this.error) finish({ state: 'failed', message: this.error });
        else if (this.acknowledged === patch.revision) finish({ state: 'composed' });
      };
      const timeout = setTimeout(() => finish({ state: 'failed',
        message: this.connected ? 'Timed out applying patch.' : 'Preview WebSocket did not connect.' }), 15000);
      this.wake = check;
      signal.addEventListener('abort', check, { once: true });
      check();
    });
    if (this.patch === patch) this.patch = undefined;
    return result;
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.wake?.();
    this.peer?.terminate();
    this.sockets.close();
    this.listener.close();
  }

  get restartRequired(): boolean { return this.atLimit; }
}

export class HotPreview {
  private readonly socket: PreviewSocket;
  private readonly sideBuilds = new Map<string, { directory: string; factory: string }>();
  readonly site: PreviewSite;

  private constructor(
    sessionId: string, private readonly directories: { host: string; site: string; side: string },
    private readonly hostFingerprint: string, private readonly run: (args: string[]) => Promise<boolean>,
    private readonly configureSide: (component: PreviewComponent, directory: string, initial: boolean) => Promise<void>,
  ) {
    this.site = { directory: directories.site, html: '' };
    this.socket = new PreviewSocket(sessionId);
  }

  static async start(
    component: PreviewComponent, app: WebApp, build: PreviewBuild, project: Project, sdk: Sdk,
    tools: WebPreviewToolchain, tasks: HuxerTasks, templates: string, signal: AbortSignal,
    onRestart: () => void, onFault: (message: string) => void,
  ): Promise<HotPreview> {
    const cwd = (project.preview ?? project.root).fsPath;
    if (!component.application && await exists(path.join(cwd, 'platform', 'web'))) {
      throw new Error('This project provides a Web platform entry. Using the full application preview.');
    }
    const sdkArchive = path.join(sdk.root, 'share', 'huxerui', 'platform', 'web', 'emscripten-4.0.19', 'libhuxerui.a');
    const merged = path.join(build.buildDir, 'huxerui-resources', app.target, 'package');
    const resources = await exists(merged) ? merged : path.join(sdk.root, 'share', 'huxerui', 'resources');
    const sdkConfig = path.join(sdk.root, 'lib', 'cmake', 'HuxerUI');
    const templateFiles = ['CMakeLists.txt', 'host.cpp', 'embind-4.0.19.js'];
    if (component.application) templateFiles.push('application.cmake', 'application-entry.cmake', 'application-module.js');
    const hostFingerprint = await fingerprint(resources, [sdkArchive, tools.toolchainFile,
      ...['HuxerUIConfig.cmake', 'HuxerUIWebPlatformRegistry.js', 'HuxerUIWebFileSystem.js'].map(name => path.join(sdkConfig, name)),
      ...templateFiles.map(name => path.join(templates, name))],
    [sdk.root, sdk.version, tools.toolchainFile, tools.generator, resources,
      component.application ? component.source : 'component']);
    signal.throwIfAborted();
    // Application builds repeat the project's resource subdirectories under
    // the host directory. A short cache key keeps those paths usable on Windows.
    const directories = await build.hotDirectories(component.application ? hostFingerprint.slice(0, 16) : hostFingerprint);
    const run = async (args: string[]) => {
      signal.throwIfAborted();
      const code = await tasks.buildForPreview(project, { executable: tools.cmake, args, cwd, env: tools.env }, signal);
      signal.throwIfAborted();
      return code === 0;
    };
    const compile = (dir: string, option: string) =>
      run(['-S', templates, '-B', dir, '-G', tools.generator, '-DCMAKE_BUILD_TYPE=Debug',
        '-DCMAKE_TOOLCHAIN_FILE=' + tools.toolchainFile, '-DPREVIEW_SDK=' + sdk.root,
        '-DHuxerUI_DIR=' + sdkConfig, option]);
    const hot = new HotPreview(path.basename(build.siteDirectory), directories, hostFingerprint, run,
      async (next, directory, initial) => {
        const group = await compileGroup(build.buildDir, app, next);
        const config = path.join(directory, 'component.cmake');
        await fs.writeFile(config, componentConfig(next, group));
        if (initial && !await compile(directory, '-DPREVIEW_COMPONENT_CONFIG=' + config)) {
          throw new Error('Could not configure the selected component for dynamic preview.');
        }
      });
    try {
      await hot.prepareComponent(component);
      let shell: string | undefined;
      if (component.application) {
        const application = await build.compile(project, sdk, tools, tasks, signal, false, {
          directory: directories.host,
          configure: [
            '-DCMAKE_PROJECT_INCLUDE=' + path.join(templates, 'application.cmake'),
            '-DHUXERUI_PREVIEW_TEMPLATES=' + templates.replaceAll('\\', '/'),
            '-DHUXERUI_PREVIEW_TARGET=' + app.target,
            '-DHUXERUI_PREVIEW_SOURCE=' + component.source.replaceAll('\\', '/'),
            ...await build.cachedDependencies(),
          ],
        });
        shell = (await build.stage(application, 0, hot.site.directory)).html;
      } else {
        const hostFiles = ['host.js', 'host.wasm', 'host.data'];
        const cached = path.join(directories.host, '.ready');
        if (!await exists(cached) || !(await Promise.all(hostFiles.map(name => exists(path.join(directories.host, name))))).every(Boolean)) {
          if (!await compile(directories.host, '-DPREVIEW_RESOURCES=' + resources) ||
              !await run(['--build', directories.host, '--config', 'Debug', '--target', 'host', '--parallel'])) {
            throw new Error('Could not build the dynamic preview host. See the Build Web Preview task terminal.');
          }
          await Promise.all(hostFiles.map(name => fs.access(path.join(directories.host, name))));
          await fs.writeFile(cached, '');
        }
        await Promise.all(hostFiles.map(name => fs.copyFile(path.join(directories.host, name), path.join(hot.site.directory, name))));
      }
      await fs.copyFile(path.join(templates, 'browser.js'), path.join(hot.site.directory, 'browser.js'));
      await hot.socket.start(onRestart, onFault);
      hot.site.html = hot.page(app.bundleIdentifier, shell);
      return hot;
    } catch (error) {
      hot.close();
      await build.discardHot(hot.site.directory);
      throw error;
    }
  }

  get endpoint(): string { return this.socket.endpoint; }
  get restartRequired(): boolean { return this.socket.restartRequired; }

  registerOrigin(message: Parameters<PreviewSocket['registerOrigin']>[0]): string | undefined {
    return this.socket.registerOrigin(message);
  }

  supersede(revision: number): void { this.socket.supersede(revision); }

  async prepareComponent(component: PreviewComponent): Promise<string> {
    const cached = this.sideBuilds.get(component.source);
    if (cached?.factory === component.factory) return cached.directory;
    const directory = cached?.directory ?? path.join(this.directories.side,
      createHash('sha256').update(component.source).digest('hex').slice(0, 16));
    if (!cached) {
      await fs.mkdir(directory, { recursive: true });
      if (path.relative(directory, await fs.realpath(directory)) !== '') {
        throw new Error('Unexpected path for the component build directory.');
      }
    }
    // CMake monitors the included component configuration. Switching the
    // entry in one file can reuse the same precompiled header and build graph.
    await this.configureSide(component, directory, !cached);
    this.sideBuilds.set(component.source, { directory, factory: component.factory });
    return directory;
  }

  async buildPatch(revision: number, side: string): Promise<Patch | undefined> {
    if (!await this.run(['--build', side, '--config', 'Debug', '--target', 'patch', '--parallel'])) return;
    const name = 'patch-' + revision + '.wasm';
    const bytes = await fs.readFile(path.join(side, 'patch.wasm'));
    const patch = { type: 'reload_patch', revision, hostFingerprint: this.hostFingerprint,
      entry: '__huxerui_preview_entry', abiVersion: 1, url: name, byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') } as const;
    const published = path.join(this.site.directory, name);
    await fs.writeFile(published + '.tmp', bytes, { flag: 'wx' });
    await fs.rename(published + '.tmp', published);
    return patch;
  }

  apply(patch: Patch, signal: AbortSignal): Promise<Outcome> { return this.socket.apply(patch, signal); }

  close(): void { this.socket.close(); }

  private page(storageKey: string, shell?: string): string {
    const options = this.socket.pageOptions(this.hostFingerprint, storageKey, shell !== undefined);
    const reload = '<button id="preview-restart" type="button">Hard Reload</button>';
    const scripts = `<script id="preview-options" type="application/json">${options}</script>
<script type="module" src="./browser.js"></script>`;
    if (shell !== undefined) {
      if (!/<\/body\s*>/i.test(shell)) throw new Error('The Web application shell needs a closing body tag.');
      return shell.replace(/<\/body\s*>/i, closing =>
        '<style>#preview-restart{position:fixed;right:8px;top:8px;z-index:1000}</style>' + reload + scripts + closing);
    }
    return `<!doctype html><html><head><meta charset="utf-8"><title>HuxerUI Preview</title>
<style>
  html,body{height:100%;margin:0}
  body{display:grid;grid-template-rows:auto minmax(0,1fr);overflow:hidden}
  #toolbar{padding:4px 8px} #preview-restart{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;padding:4px 9px;cursor:pointer}
  #huxerui-root{overflow:hidden}
</style></head><body>
<div id="toolbar">${reload}</div>
<div id="huxerui-root"></div>${scripts}
</body></html>`;
  }
}
