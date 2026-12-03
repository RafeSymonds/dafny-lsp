import * as vsls from 'vsls/vscode';
import { ConfigurationTarget, Disposable, ExtensionContext, OutputChannel, TextDocument, Uri, window, workspace } from 'vscode';

import { LanguageConstants } from '../constants';
import { DafnyLanguageClient, IRemoteDafnyServer } from '../language/dafnyLanguageClient';
import { LiveShareDefaultExtensionPermissions } from './liveShareDefaults';

// Live Share forwards standard language features (diagnostics, hover, symbols) from the host to
// guests, but not Dafny's custom notifications and requests. Without them a guest has no
// verification tree in the Testing view, no gutter icons and no verification status. This file
// relays them over a Live Share shared service:
//
//   host server --notification--> host client --LiveShareHost--> guests --LiveShareGuest--> guest views
//   guest view --request (vsls: uri)--> LiveShareGuest --> LiveShareHost --> host server
//
// Host and guests must both run this extension, because Live Share names the service after the
// extension that shares it.

const ServiceName = 'dafny';
// Live Share puts the sharing extension's id in front of a service name. Hosts running this
// extension's earlier id share the same service under that id, and a guest asks for the full name.
const LegacyServiceNames = [ 'rafesymonds.dafny-liveshare.dafny' ];
const SharedScheme = 'vsls';
const SymbolStatusMethod = 'dafny/textDocument/symbolStatus';

// Live Share message name for each relayed notification, in the order a guest that opens a
// document should receive them. The gutter view reads the symbol ranges, so symbol status comes first.
const NotificationNames = new Map<string, string>([
  [ SymbolStatusMethod, 'symbolStatus' ],
  [ 'dafny/verification/status/gutter', 'gutterStatus' ],
  [ 'dafny/ghost/diagnostics', 'ghostDiagnostics' ],
  [ 'dafny/compilation/status', 'compilationStatus' ]
]);

// Live Share message name for each request a guest can send to the host.
const RequestNames = new Map<string, string>([
  [ 'dafny/textDocument/verifySymbol', 'verifySymbol' ],
  [ 'dafny/textDocument/cancelVerifySymbol', 'cancelVerifySymbol' ],
  [ 'dafny/counterExample', 'counterExample' ],
  [ 'textDocument/documentSymbol', 'documentSymbol' ]
]);

// Guests send this when they open a document or the service becomes available, to get the
// notifications the host received before then.
const SnapshotRequest = 'snapshot';

interface IDocumentNotification {
  uri: string;
  version?: number | null;
}

interface ISnapshotEntry {
  method: string;
  params: IDocumentNotification;
}

interface IDocumentRequest {
  textDocument: { uri: string };
  position?: unknown;
}

const PermissionKey = 'extensionPermissions';
const DontAskForPermissionKey = 'liveShare.dontAskForPermission';

/** The single argument a guest sent with a request. Live Share passes the caller's session
 * (`{ connection, session }`) ahead of the guest's arguments, so it is the last one. */
function guestArgument<T>(args: unknown[]): T {
  return args[args.length - 1] as T;
}

function findOpenDocument(uri: string): TextDocument | undefined {
  const canonical = Uri.parse(uri).toString();
  return workspace.textDocuments.find(document => document.uri.toString() === canonical);
}

function isSharedDafnyDocument(document: TextDocument): boolean {
  return document.uri.scheme === SharedScheme && document.languageId === LanguageConstants.Id;
}

/**
 * Keeps the latest notification of each relayed method for each open local document, so a guest
 * that opens a document after it was verified still gets its status. Runs from activation on,
 * because a host often verifies files before starting a session.
 */
export class NotificationRecorder implements Disposable {
  // Local document uri -> method -> params
  private readonly latest = new Map<string, Map<string, IDocumentNotification>>();
  private readonly disposables: Disposable[] = [];

  public constructor(client: DafnyLanguageClient) {
    for(const method of NotificationNames.keys()) {
      this.disposables.push(client.onDafnyNotification(method, (params: IDocumentNotification) => this.record(method, params)));
    }
    this.disposables.push(workspace.onDidCloseTextDocument(document => this.latest.delete(document.uri.toString())));
  }

  private record(method: string, params: IDocumentNotification): void {
    const uri = Uri.parse(params.uri);
    if(uri.scheme !== 'file') {
      return;
    }
    const key = uri.toString();
    const byMethod = this.latest.get(key) ?? new Map<string, IDocumentNotification>();
    byMethod.set(method, params);
    this.latest.set(key, byMethod);
  }

  /** The recorded notifications for a document, in NotificationNames order. */
  public get(localUri: Uri): ISnapshotEntry[] {
    const byMethod = this.latest.get(localUri.toString());
    if(byMethod === undefined) {
      return [];
    }
    return [ ...NotificationNames.keys() ].flatMap(method => {
      const params = byMethod.get(method);
      return params === undefined ? [] : [ { method, params } ];
    });
  }

  public dispose(): void {
    this.disposables.forEach(disposable => disposable.dispose());
  }
}

/** The parts of the Live Share API the host side uses. */
export type HostUriConverter = Pick<vsls.LiveShare, 'convertLocalUriToShared' | 'convertSharedUriToLocal'>;

/** Runs in the host's window while it hosts a session. */
export class LiveShareHost implements Disposable {
  private readonly disposables: Disposable[] = [];

  // eslint-disable-next-line max-params
  public constructor(
    private readonly converter: HostUriConverter,
    service: vsls.SharedService,
    private readonly client: DafnyLanguageClient,
    private readonly recorder: NotificationRecorder,
    private readonly log: (message: string) => void = () => {}) {
    for(const [ method, name ] of NotificationNames) {
      this.disposables.push(client.onDafnyNotification(method, (params: IDocumentNotification) => {
        const shared = this.toGuest(params);
        if(shared !== undefined) {
          service.notify(name, shared);
        }
      }));
    }
    // Live Share keeps one handler per name, so a later LiveShareHost replaces these.
    for(const [ method, name ] of RequestNames) {
      service.onRequest(name, (args: unknown[]) => this.handle(name, args, () => this.forwardRequest(method, guestArgument(args))));
    }
    service.onRequest(SnapshotRequest, (args: unknown[]) => this.handle(SnapshotRequest, args, () => this.snapshot(guestArgument(args))));
  }

  /** Runs a guest request and logs it when it fails. */
  private async handle(name: string, args: unknown[], run: () => unknown): Promise<unknown> {
    try {
      return await run();
    } catch(error: unknown) {
      this.log(`${name} ${JSON.stringify(args)} failed: ${error}`);
      throw error;
    }
  }

  /** Rewrites a notification from the local server for guests, or returns undefined when guests
   * should not get it: the document is not shared, or the notification is for an older version
   * of the document than the one guests are editing. */
  private toGuest(params: IDocumentNotification): IDocumentNotification | undefined {
    const document = findOpenDocument(params.uri);
    if(document === undefined || (params.version != null && params.version !== document.version)) {
      return undefined;
    }
    const shared = this.toShared(document.uri);
    return shared === undefined ? undefined : { ...params, uri: shared.toString() };
  }

  private async forwardRequest(method: string, params: IDocumentRequest): Promise<unknown> {
    const local = this.toLocal(params.textDocument.uri);
    if(local === undefined) {
      throw new Error(`${params.textDocument.uri} is not a shared document`);
    }
    // Only the fields the Dafny requests take are passed on.
    const localParams = params.position === undefined
      ? { textDocument: { uri: local.toString() } }
      : { textDocument: { uri: local.toString() }, position: params.position };
    return this.client.sendRequest(method, localParams);
  }

  private snapshot(sharedUris: string[]): ISnapshotEntry[] {
    return sharedUris.flatMap(sharedUri => {
      const local = this.toLocal(sharedUri);
      if(local === undefined) {
        return [];
      }
      return this.recorder.get(local).flatMap(({ method, params }) => {
        const shared = this.toGuest(params);
        return shared === undefined ? [] : [ { method, params: shared } ];
      });
    });
  }

  private toShared(local: Uri): Uri | undefined {
    if(local.scheme !== 'file') {
      return undefined;
    }
    try {
      return this.converter.convertLocalUriToShared(local) ?? undefined;
    } catch(error: unknown) {
      return undefined;
    }
  }

  private toLocal(shared: string): Uri | undefined {
    const uri = Uri.parse(shared);
    if(uri.scheme !== SharedScheme) {
      return undefined;
    }
    try {
      return this.converter.convertSharedUriToLocal(uri) ?? undefined;
    } catch(error: unknown) {
      return undefined;
    }
  }

  public dispose(): void {
    this.disposables.forEach(disposable => disposable.dispose());
  }
}

/** Runs in a guest's window. Feeds the host's notifications to the views and sends their
 * requests for shared documents to the host. */
export class LiveShareGuest implements Disposable {
  private readonly disposables: Disposable[] = [];
  private disposed = false;
  private remote: IRemoteDafnyServer | undefined;

  public constructor(
    private readonly proxy: vsls.SharedServiceProxy,
    private readonly client: DafnyLanguageClient,
    private readonly log: (message: string) => void = () => {}) {
    // Live Share keeps one handler per name, so a later LiveShareGuest replaces these.
    for(const [ method, name ] of NotificationNames) {
      proxy.onNotify(name, params => this.deliver(method, params as IDocumentNotification));
    }
    this.disposables.push(
      proxy.onDidChangeIsServiceAvailable(available => this.serviceAvailabilityChanged(available)),
      workspace.onDidOpenTextDocument(document => {
        if(isSharedDafnyDocument(document)) {
          this.requestSnapshot([ document ]);
        }
      })
    );
    this.serviceAvailabilityChanged(proxy.isServiceAvailable);
  }

  private serviceAvailabilityChanged(available: boolean): void {
    if(this.disposed) {
      return;
    }
    if(!available) {
      this.releaseRemote();
      return;
    }
    this.remote = { sendRequest: (method, params) => this.proxy.request(RequestNames.get(method)!, [ params ]) };
    this.client.remote = this.remote;
    this.requestSnapshot(workspace.textDocuments.filter(isSharedDafnyDocument));
  }

  // The guest for another service name may have set client.remote since.
  private releaseRemote(): void {
    if(this.remote !== undefined && this.client.remote === this.remote) {
      this.client.remote = undefined;
    }
    this.remote = undefined;
  }

  private async requestSnapshot(documents: TextDocument[]): Promise<void> {
    if(documents.length === 0 || !this.proxy.isServiceAvailable) {
      return;
    }
    try {
      const entries: ISnapshotEntry[] = await this.proxy.request(SnapshotRequest, [ documents.map(document => document.uri.toString()) ]);
      for(const { method, params } of entries) {
        this.deliver(method, params);
      }
    } catch(error: unknown) {
      // The views keep what they have.
      this.log(`could not get the status of ${documents.map(document => document.uri.toString()).join(', ')} from the host: ${error}`);
    }
  }

  private deliver(method: string, params: IDocumentNotification): void {
    if(this.disposed || !NotificationNames.has(method)) {
      return;
    }
    if(typeof params?.uri !== 'string') {
      this.log(`ignored ${method} without a document: ${JSON.stringify(params)?.slice(0, 200)}`);
      return;
    }
    const document = findOpenDocument(params.uri);
    if(document === undefined) {
      // The host sends the status of every document it has open.
      return;
    }
    // The version in the params counts the host's edits, not this window's. The host only relays
    // notifications for its current version, which Live Share has already synced here, so the
    // symbol view (which drops statuses whose version differs from the document's) gets this
    // window's version, and the other views, which only use versions to drop older updates, get none.
    const version = method === SymbolStatusMethod ? document.version : undefined;
    this.client.fireDafnyNotification(method, { ...params, uri: document.uri.toString(), version });
  }

  public dispose(): void {
    this.disposed = true;
    this.releaseRemote();
    this.disposables.forEach(disposable => disposable.dispose());
  }
}

/** True for the window Live Share opens when joining a session as a guest. */
export function isLiveShareGuestWindow(): boolean {
  return workspace.workspaceFolders?.some(folder => folder.uri.scheme === SharedScheme) ?? false;
}

/**
 * Asks the host to add this extension to Live Share's allowlist of extensions that may share
 * services with guests, and adds it when they agree. Returns true when it was added.
 *
 * Live Share reads the allowlist from `liveshare.extensionPermissions` in the user settings before
 * its built-in list, and a user value replaces the whole built-in list, so the built-in entries
 * are copied in unless the user already has their own list.
 */
async function askForPermission(context: ExtensionContext): Promise<boolean> {
  if(context.globalState.get<boolean>(DontAskForPermissionKey) === true) {
    return false;
  }
  const allow = 'Allow';
  const dontAsk = 'Don\'t Ask Again';
  const answer = await window.showWarningMessage(
    'Live Share guests cannot see Dafny verification results, because Live Share only lets extensions on its '
    + 'allowlist share data with guests. Add this extension to the allowlist in your user settings '
    + '(liveshare.extensionPermissions)?',
    allow, dontAsk);
  if(answer === dontAsk) {
    await context.globalState.update(DontAskForPermissionKey, true);
  }
  if(answer !== allow) {
    return false;
  }
  await addToLiveShareAllowlist(context.extension.id);
  return true;
}

/** Lets the extension share services with Live Share guests. See askForPermission. */
export async function addToLiveShareAllowlist(extensionId: string): Promise<void> {
  const globalValue = () => workspace.getConfiguration('liveshare').inspect<Record<string, unknown>>(PermissionKey)?.globalValue;
  const current = globalValue() ?? LiveShareDefaultExtensionPermissions;
  await workspace.getConfiguration('liveshare').update(PermissionKey, { ...current, [extensionId]: [ 'shareServices' ] }, ConfigurationTarget.Global);
  // Live Share runs in this extension host and reads the setting on each call, so it sees the
  // entry once this extension host has the new configuration.
  for(let attempt = 0; attempt < 20 && globalValue()?.[extensionId] === undefined; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/**
 * Starts a LiveShareHost or LiveShareGuest whenever this window hosts or joins a session.
 * Does nothing when Live Share is not installed.
 */
export class LiveShareIntegration implements Disposable {
  private readonly disposables: Disposable[] = [];
  private readonly recorder: NotificationRecorder;
  private session: Disposable | undefined;
  // Incremented on every role change, so a role handler that finishes after a newer change
  // throws its result away.
  private generation = 0;
  private disposed = false;

  public static createAndRegister(context: ExtensionContext, client: DafnyLanguageClient, output: OutputChannel): void {
    context.subscriptions.push(new LiveShareIntegration(context, client, output));
  }

  private constructor(
    private readonly context: ExtensionContext,
    private readonly client: DafnyLanguageClient,
    private readonly output: OutputChannel) {
    this.recorder = new NotificationRecorder(client);
    this.connect().catch(error => output.appendLine(`Live Share: ${error}`));
  }

  private async connect(): Promise<void> {
    const api = await vsls.getApi(this.context.extension.id);
    if(api === null || this.disposed) {
      return;
    }
    this.disposables.push(api.onDidChangeSession(event => {
      this.roleChanged(api, event.session.role).catch(error => this.output.appendLine(`Live Share: ${error}`));
    }));
    await this.roleChanged(api, api.session.role);
  }

  private async roleChanged(api: vsls.LiveShare, role: vsls.Role): Promise<void> {
    const generation = ++this.generation;
    this.session?.dispose();
    this.session = undefined;
    let session: Disposable | undefined;
    if(role === vsls.Role.Host) {
      session = await this.startHost(api);
    } else if(role === vsls.Role.Guest) {
      session = await this.startGuest(api);
    }
    if(generation !== this.generation || this.disposed) {
      session?.dispose();
      return;
    }
    this.session = session;
  }

  private async startHost(api: vsls.LiveShare): Promise<Disposable | undefined> {
    let service = await api.shareService(ServiceName);
    if(service === null && await askForPermission(this.context)) {
      service = await api.shareService(ServiceName);
    }
    if(service === null) {
      this.output.appendLine('Live Share: not allowed to share verification results with guests.');
      return undefined;
    }
    this.output.appendLine('Live Share: sharing verification results with guests.');
    return new LiveShareHost(api, service, this.client, this.recorder, message => this.output.appendLine(`Live Share: ${message}`));
  }

  private async startGuest(api: vsls.LiveShare): Promise<Disposable | undefined> {
    const ownName = `${this.context.extension.id}.${ServiceName}`;
    const names = [ ownName, ...LegacyServiceNames.filter(name => name !== ownName) ];
    const guests: LiveShareGuest[] = [];
    const shared: string[] = [];
    for(const name of names) {
      const proxy = await api.getSharedService(name);
      if(proxy === null) {
        continue;
      }
      if(proxy.isServiceAvailable) {
        shared.push(name);
      }
      guests.push(new LiveShareGuest(proxy, this.client, message => this.output.appendLine(`Live Share: ${message}`)));
    }
    this.output.appendLine(shared.length > 0
      ? `Live Share: joined as a guest. The host shares verification results (${shared.join(', ')}).`
      : 'Live Share: joined as a guest. The host does not share verification results yet.');
    return guests.length === 0 ? undefined : Disposable.from(...guests);
  }

  public dispose(): void {
    this.disposed = true;
    this.session?.dispose();
    this.recorder.dispose();
    this.disposables.forEach(disposable => disposable.dispose());
  }
}
