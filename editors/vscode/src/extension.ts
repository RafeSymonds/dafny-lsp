import { Disposable, ExtensionContext, OutputChannel, window, workspace, commands, extensions, Uri, CancellationToken } from 'vscode';
import { ExtensionConstants, LanguageServerConstants } from './constants';
import { DafnyCommands } from './commands';
import { DafnyLanguageClient } from './language/dafnyLanguageClient';
import { DafnyLspClient } from './language/dafnyLspClient';
import checkAndInformAboutInstallation from './startupCheck';
import { DafnyInstaller } from './language/dafnyInstallation';
import createAndRegisterDafnyIntegration from './ui/dafnyIntegration';
import { timeout } from './tools/timeout';
import { fileIssueURL } from './ui/statusBarActionView';
import { isLiveShareGuestWindow, LiveShareIntegration } from './liveshare/liveShareBridge';

// Promise.any() is only available since Node.JS 15.
import * as PromiseAny from 'promise.any';

const DafnyVersionTimeoutMs = 5_000;
// The official Dafny extension, and this extension's id before dafny-lsp was merged into it.
const ConflictingExtensionIds = [ 'dafny-lang.ide-vscode', 'rafesymonds.dafny-liveshare' ];
let extensionRuntime: ExtensionRuntime | undefined;

export async function activate(context: ExtensionContext): Promise<ExtensionRuntime | undefined> {
  // This is a fork of the Dafny extension with the same commands, so only one can be active.
  const conflicting = ConflictingExtensionIds.find(id => id !== context.extension.id && extensions.getExtension(id) !== undefined);
  if(conflicting !== undefined) {
    window.showErrorMessage(`Disable or uninstall ${conflicting} to use ${context.extension.packageJSON.displayName}.`);
    return undefined;
  }
  // A Live Share guest verifies on the host, so it needs neither .NET nor a local server.
  const liveShareGuest = isLiveShareGuestWindow();
  if(!liveShareGuest && !await checkAndInformAboutInstallation(context)) {
    return undefined;
  }
  const statusOutput = window.createOutputChannel(ExtensionConstants.ChannelName);
  context.subscriptions.push(statusOutput);
  extensionRuntime = new ExtensionRuntime(context, statusOutput, liveShareGuest);
  await extensionRuntime.initialize();
  return extensionRuntime;
}

export async function deactivate(): Promise<void> {
  await extensionRuntime?.dispose();
}

export async function restartServer(): Promise<void> {
  await extensionRuntime?.restart();
}
class ExtensionRuntime {
  private readonly installer: DafnyInstaller;
  private client?: DafnyLanguageClient;
  private dafnyLsp?: DafnyLspClient;
  private languageServerVersion?: string;

  public constructor(
    private readonly context: ExtensionContext,
    private readonly statusOutput: OutputChannel,
    private readonly liveShareGuest: boolean
  ) {
    this.installer = new DafnyInstaller(context, statusOutput);
  }

  public async initialize(): Promise<void> {
    workspace.registerTextDocumentContentProvider('dafny', {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      provideTextDocumentContent: function(uri: Uri, token: CancellationToken) {
        return '// Viewing Dafny libraries in the Dafny IDE is not yet supported.';
      }
    });

    await this.startDafnyLsp();
    await this.startClientAndWaitForVersion();
    this.registerIntegration();
    commands.registerCommand(DafnyCommands.RestartServer, restartServer);
    this.statusOutput.appendLine('Dafny is ready');
  }

  private registerIntegration(): void {
    createAndRegisterDafnyIntegration(this.installer, this.client!, this.languageServerVersion!);
    LiveShareIntegration.createAndRegister(this.context, this.client!, this.statusOutput);
  }

  private async getLanguageServerVersionAfterStartup(): Promise<string> {
    let versionRegistration: Disposable | undefined;
    const version = await PromiseAny([
      new Promise<string>(resolve => {
        versionRegistration = this.client!.onServerVersion(version => resolve(version));
      }),
      // Fallback to unknown in case the server does not report the version.
      timeout(DafnyVersionTimeoutMs, LanguageServerConstants.UnknownVersion)
    ]);
    versionRegistration!.dispose();
    return version;
  }

  public async dispose(): Promise<void> {
    await Promise.all([
      this.dafnyLsp?.stop(),
      this.client?.needsStop() === true ? this.client.stop() : undefined
    ]);
  }

  // A guest gets completion and navigation for shared files from the host through Live Share.
  private async startDafnyLsp(): Promise<void> {
    if(this.liveShareGuest) {
      return;
    }
    this.dafnyLsp = new DafnyLspClient(this.context, this.statusOutput);
    await this.dafnyLsp.start();
  }

  public async startClientAndWaitForVersion() {
    if(this.liveShareGuest) {
      // The host's server does the work. Its version is not known here, so assume the
      // version this extension ships with.
      this.client = this.client ?? DafnyLanguageClient.createWithoutServer();
      this.languageServerVersion = LanguageServerConstants.LatestVersion;
      this.statusOutput.appendLine('Live Share guest window: Dafny runs on the host.');
      return;
    }
    this.client = this.client ?? await DafnyLanguageClient.create(this.installer);
    await this.client.start();
    this.languageServerVersion = await this.getLanguageServerVersionAfterStartup();
  }

  public async restart(): Promise<void> {
    this.statusOutput.appendLine('Terminating Dafny...');
    try {
      await this.dispose();
    } catch(e: unknown) {
      this.statusOutput.appendLine('Server did not respond...');
    }
    // The first subscription is the statusOutput and should not be disposed.
    for(let i = 1; i < this.context.subscriptions.length; i++) {
      this.context.subscriptions[i].dispose();
    }
    this.context.subscriptions.splice(1);
    await this.startDafnyLsp();
    await this.startClientAndWaitForVersion();
    this.registerIntegration();
    const issueURL = await fileIssueURL(this.languageServerVersion ?? '???', this.context);
    this.statusOutput.appendLine(
      'Dafny is ready again.\nIf you have time, please let us know why you needed to restart by filing an issue:\n'
      + issueURL);
  }
}
