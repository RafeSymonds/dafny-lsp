import { Disposable, Uri, Diagnostic, EventEmitter, Event, commands, DocumentSymbol } from 'vscode';
import { DocumentSymbol as LspDocumentSymbol, HandleDiagnosticsSignature, LanguageClient, LanguageClientOptions, ServerOptions, SymbolInformation, TextDocumentPositionParams } from 'vscode-languageclient/node';

import Configuration from '../configuration';
import { ConfigurationConstants } from '../constants';
import { DafnyDocumentFilter } from '../tools/vscode';
import { ICompilationStatusParams, IVerificationCompletedParams, IVerificationStartedParams } from './api/compilationStatus';
import { IVerificationTraceItem, IVerificationTraceParams } from './api/verificationTrace';
import { IGhostDiagnosticsParams } from './api/ghostDiagnostics';
import { IVerificationGutterStatusParams as IVerificationGutterStatusParams } from './api/verificationGutterStatusParams';
import { IVerificationSymbolStatusParams } from './api/verificationSymbolStatusParams';
import { DafnyInstaller } from './dafnyInstallation';
import * as os from 'os';

const LanguageServerId = 'dafny-vscode';
const LanguageServerName = 'Dafny Language Server';

function getLanguageServerLaunchArgsNew(): string[] {
  const oldVerifyOnValue = Configuration.get<string>(ConfigurationConstants.LanguageServer.AutomaticVerification);
  const map: Record<string, string> = {
    never: 'Never',
    onchange: 'Change',
    onsave: 'Save'
  };
  const verifyOn: string = map[oldVerifyOnValue];

  const launchArgs = Configuration.get<string[]>(ConfigurationConstants.LanguageServer.LaunchArgs);
  const specifiedCores = parseInt(Configuration.get<string>(ConfigurationConstants.LanguageServer.VerificationVirtualCores));
  // This is a temporary fix to prevent 0 cores from being used, since the languages server currently does not handle 0 cores correctly: https://github.com/dafny-lang/dafny/pull/3276
  const cores = isNaN(specifiedCores) || specifiedCores === 0 ? Math.ceil((os.cpus().length + 1) / 2) : Math.max(1, specifiedCores);
  return [
    `--verify-on:${verifyOn}`,
    `--verification-time-limit:${Configuration.get<string>(ConfigurationConstants.LanguageServer.VerificationTimeLimit)}`,
    getVerifierCachingPolicy(),
    `--cores:${cores}`,
    `--notify-ghostness:${Configuration.get<string>(ConfigurationConstants.LanguageServer.MarkGhostStatements)}`,
    `--notify-line-verification-status:${Configuration.get<string>(ConfigurationConstants.LanguageServer.DisplayGutterStatus)}`,
    ...getDafnyPluginsArgument(),
    ...launchArgs
  ];
}

function getLanguageServerLaunchArgsOld(): string[] {
  const launchArgs = Configuration.get<string[]>(ConfigurationConstants.LanguageServer.LaunchArgs);
  return [
    getVerificationArgument(),
    getVerifierTimeLimitArgument(),
    getVerifierCachingPolicyOld(),
    getVerifierVirtualCoresArgument(),
    getMarkGhostStatementsArgument(),
    getDisplayGutterStatusArgument(),
    ...getDafnyPluginsArgumentOld(),
    ...launchArgs
  ];
}

function getVerificationArgument(): string {
  return `--documents:verify=${Configuration.get<string>(ConfigurationConstants.LanguageServer.AutomaticVerification)}`;
}

function getVerifierTimeLimitArgument(): string {
  return `--verifier:timelimit=${Configuration.get<string>(ConfigurationConstants.LanguageServer.VerificationTimeLimit)}`;
}

function getVerifierCachingPolicy(): string {
  const setting = Configuration.get<string>(ConfigurationConstants.LanguageServer.VerificationCachingPolicy);
  const verifySnapshots = {
    'No caching': 0,
    'Basic caching': 1,
    'Advanced caching': 3
  }[setting] ?? 0;
  return `--cache-verification=${verifySnapshots}`;
}

function getVerifierCachingPolicyOld(): string {
  const setting = Configuration.get<string>(ConfigurationConstants.LanguageServer.VerificationCachingPolicy);
  const verifySnapshots = {
    'No caching': 0,
    'Basic caching': 1,
    'Advanced caching': 3
  }[setting] ?? 0;
  return `--verifier:verifySnapshots=${verifySnapshots}`;
}

function getVerifierVirtualCoresArgument(): string {
  return `--verifier:vcscores=${Configuration.get<string>(ConfigurationConstants.LanguageServer.VerificationVirtualCores)}`;
}

function getDisplayGutterStatusArgument(): string {
  return `--verifier:gutterStatus=${Configuration.get<string>(ConfigurationConstants.LanguageServer.DisplayGutterStatus)}`;
}

function getMarkGhostStatementsArgument(): string {
  return `--ghost:markStatements=${Configuration.get<string>(ConfigurationConstants.LanguageServer.MarkGhostStatements)}`;
}

function getDafnyPluginsArgumentOld(): string[] {
  const plugins = Configuration.get<string[]>(ConfigurationConstants.LanguageServer.DafnyPlugins);
  if(plugins === null || !Array.isArray(plugins)) {
    return [];
  }
  return (
    plugins
      .filter(plugin => plugin !== null && plugin !== '')
      .map((plugin, i) => `--dafny:plugins:${i}=${plugin}`)
  );
}

function getDafnyPluginsArgument(): string[] {
  const plugins = Configuration.get<string[]>(ConfigurationConstants.LanguageServer.DafnyPlugins);
  if(plugins === null || !Array.isArray(plugins)) {
    return [];
  }
  return (
    plugins
      .filter(plugin => plugin !== null && plugin !== '')
      .map(plugin => `--plugin:${plugin}`)
  );
}

type DiagnosticListener = (uri: Uri, diagnostics: Diagnostic[]) => void;

/** Sends requests for `vsls:` documents to the Live Share host. See liveShareBridge.ts. */
export interface IRemoteDafnyServer {
  sendRequest<R>(method: string, params: { textDocument: { uri: string } }): Promise<R>;
}

const LiveShareScheme = 'vsls';

function isShared(uri: Uri): boolean {
  return uri.scheme === LiveShareScheme;
}

export class DafnyLanguageClient extends LanguageClient {

  /** Custom notifications that the views and the Live Share bridge observe through
   * onDafnyNotification instead of onNotification. */
  public static readonly SharedNotifications: readonly string[] = [
    'dafny/textDocument/symbolStatus',
    'dafny/verification/status/gutter',
    'dafny/ghost/diagnostics',
    'dafny/compilation/status'
  ];

  // The language client keeps one handler per notification method, so each method gets one
  // handler here that fires an event. The views and the Live Share host bridge both listen to
  // these events, and the Live Share guest bridge fires them with notifications from the host.
  private readonly notificationEmitters = new Map<string, EventEmitter<any>>(
    DafnyLanguageClient.SharedNotifications.map(method => [ method, new EventEmitter<any>() ]));

  /** Set while this window is a Live Share guest and the host shares Dafny. */
  public remote: IRemoteDafnyServer | undefined;

  // eslint-disable-next-line max-params
  private constructor(id: string, name: string, serverOptions: ServerOptions, clientOptions: LanguageClientOptions,
    private readonly diagnosticsListeners: DiagnosticListener[], forceDebug?: boolean) {
    super(id, name, serverOptions, clientOptions, forceDebug);
    this.diagnosticsListeners = diagnosticsListeners;
    for(const [ method, emitter ] of this.notificationEmitters) {
      this.onNotification(method, params => emitter.fire(params));
    }
  }

  public onDafnyNotification(method: string, callback: (params: any) => void): Disposable {
    return this.notificationEmitters.get(method)!.event(callback);
  }

  /** Delivers a notification to the views as if the local server had sent it. */
  public fireDafnyNotification(method: string, params: unknown): void {
    this.notificationEmitters.get(method)?.fire(params);
  }

  /** Sends a request about a document to the server that owns it: the Live Share host for
   * `vsls:` documents, the local server otherwise. Resolves to `fallback` when that server is
   * not available, as when a Live Share guest window runs no local server. */
  private async sendDocumentRequest<R>(method: string, params: { textDocument: { uri: string } }, fallback: R): Promise<R> {
    if(isShared(Uri.parse(params.textDocument.uri))) {
      return this.remote ? this.remote.sendRequest<R>(method, params) : fallback;
    }
    return this.isRunning() ? this.sendRequest<R>(method, params) : fallback;
  }

  /** The document's symbols, which the symbol view matches against the server's verifiable
   * name ranges. For a vsls: document they come from the host's Dafny server, because Live
   * Share's own forwarding of document symbols moves each selection range to the start of the
   * declaration, so none of them match. */
  public async getDocumentSymbols(uri: Uri): Promise<DocumentSymbol[] | undefined> {
    if(!isShared(uri)) {
      return commands.executeCommand<DocumentSymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri);
    }
    try {
      const symbols = await this.sendDocumentRequest<LspDocumentSymbol[] | SymbolInformation[] | null>(
        'textDocument/documentSymbol', { textDocument: { uri: uri.toString() } }, null);
      if(symbols == null || symbols.length === 0 || 'location' in symbols[0]) {
        return undefined;
      }
      return await this.protocol2CodeConverter.asDocumentSymbols(symbols as LspDocumentSymbol[]);
    } catch(error: unknown) {
      // The view then lists the verifiable names without the declarations around them.
      return undefined;
    }
  }

  public getVerificationTrace(param: IVerificationTraceParams): Promise<IVerificationTraceItem[]> {
    return this.sendDocumentRequest<IVerificationTraceItem[]>('dafny/counterExample', param, []);
  }

  public static argumentsToCommandLine(launchArguments: string[]): string {
    return launchArguments.map(oneArgument =>
      (/\s|"|\\/.exec(oneArgument))
        ? '"' + oneArgument.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
        : oneArgument
    ).join(' ');
  }

  public static async create(installer: DafnyInstaller): Promise<DafnyLanguageClient> {
    const exec = await installer.getCliExecutable(true, getLanguageServerLaunchArgsNew(), getLanguageServerLaunchArgsOld());

    installer.statusOutput.appendLine(`Language server: ${JSON.stringify(exec)}`);
    const serverOptions: ServerOptions = {
      run: exec,
      debug: exec
    };
    const diagnosticsListeners: ((uri: Uri, diagnostics: Diagnostic[]) => void)[] = [];
    const clientOptions: LanguageClientOptions = {
      documentSelector: [ DafnyDocumentFilter, {
        scheme: 'file',
        pattern: '**/*dfyconfig.toml'
      }
      ],
      diagnosticCollectionName: LanguageServerId,
      middleware: {
        handleDiagnostics: (uri: Uri, diagnostics: Diagnostic[], next: HandleDiagnosticsSignature) => {
          for(const handler of diagnosticsListeners) {
            handler(uri, diagnostics);
          }
          next(uri, diagnostics);
        },
        // The server registers document sync with its own selector, which also matches Live
        // Share's vsls: documents. Those are verified by the Live Share host, so keep them from
        // the local server.
        didOpen: (document, next) => isShared(document.uri) ? Promise.resolve() : next(document),
        didChange: (event, next) => isShared(event.document.uri) ? Promise.resolve() : next(event),
        didSave: (document, next) => isShared(document.uri) ? Promise.resolve() : next(document),
        didClose: (document, next) => isShared(document.uri) ? Promise.resolve() : next(document)
      }
    };
    return new DafnyLanguageClient(LanguageServerId, LanguageServerName, serverOptions, clientOptions, diagnosticsListeners);
  }

  /** A client for a Live Share guest window. It is never started: the views get their data
   * from the host through the Live Share bridge, so the guest needs no local Dafny. */
  public static createWithoutServer(): DafnyLanguageClient {
    const unused: ServerOptions = { command: 'dafny' };
    return new DafnyLanguageClient(LanguageServerId, LanguageServerName, unused, { documentSelector: [] }, []);
  }

  public onGhostDiagnostics(callback: (params: IGhostDiagnosticsParams) => void): Disposable {
    return this.onDafnyNotification('dafny/ghost/diagnostics', callback);
  }

  public onVerificationStatusGutter(callback: (params: IVerificationGutterStatusParams) => void): Disposable {
    return this.onDafnyNotification('dafny/verification/status/gutter', callback);
  }

  public OnVerificationSymbolStatus: Event<IVerificationSymbolStatusParams> = (listener, thisArgs, disposables) =>
    this.notificationEmitters.get('dafny/textDocument/symbolStatus')!.event(listener, thisArgs, disposables);

  public onCompilationStatus(callback: (params: ICompilationStatusParams) => void): Disposable {
    return this.onDafnyNotification('dafny/compilation/status', callback);
  }

  public onServerVersion(callback: (version: string) => void): Disposable {
    return this.onNotification('dafnyLanguageServerVersionReceived', callback);
  }

  public onPublishDiagnostics(callback: (uri: Uri, diagnostics: Diagnostic[]) => void): void {
    this.diagnosticsListeners.push(callback);
  }

  // Backwards compatibility for versions of Dafny <= 3.2
  public onVerificationStarted(callback: (params: IVerificationStartedParams) => void): Disposable {
    return this.onNotification('dafny/verification/started', callback);
  }

  // Backwards compatibility for versions of Dafny <= 3.2
  public onVerificationCompleted(callback: (params: IVerificationCompletedParams) => void): Disposable {
    return this.onNotification('dafny/verification/completed', callback);
  }

  public runVerification(params: TextDocumentPositionParams): Promise<boolean> {
    return this.sendDocumentRequest<boolean>('dafny/textDocument/verifySymbol', params, false);
  }

  public cancelVerification(params: TextDocumentPositionParams): Promise<boolean> {
    return this.sendDocumentRequest<boolean>('dafny/textDocument/cancelVerifySymbol', params, false);
  }
}
