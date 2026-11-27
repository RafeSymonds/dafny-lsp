import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExtensionContext, OutputChannel, workspace } from 'vscode';
import { LanguageClient, LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';

const ServerPathSetting = 'dafny-lsp.serverPath';

/**
 * Runs dafny-lsp, the Rust language server in this repository, next to the Dafny language server.
 * dafny-lsp adds completion, navigation, hover, rename and symbols. The Dafny server owns
 * diagnostics and verification, so dafny-lsp starts with diagnostics off.
 */
export class DafnyLspClient {
  private client?: LanguageClient;

  public constructor(
    private readonly context: ExtensionContext,
    private readonly output: OutputChannel
  ) {}

  public async start(): Promise<void> {
    const command = this.serverPath();
    const serverOptions: ServerOptions = { run: { command }, debug: { command } };
    const clientOptions: LanguageClientOptions = {
      // Live Share guests open shared files under the vsls: scheme and get the host's
      // language features, so this server only takes local files.
      documentSelector: [
        { scheme: 'file', language: 'dafny' },
        { scheme: 'untitled', language: 'dafny' }
      ],
      initializationOptions: { diagnostics: false }
    };
    this.client = new LanguageClient('dafny-lsp', 'dafny-lsp', serverOptions, clientOptions);
    try {
      await this.client.start();
      this.output.appendLine(`dafny-lsp started: ${command}`);
    } catch(error: unknown) {
      this.output.appendLine(`dafny-lsp did not start (${command}): ${String(error)}`);
    }
  }

  public async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if(client?.needsStop() === true) {
      await client.stop();
    }
  }

  public isRunning(): boolean {
    return this.client?.isRunning() === true;
  }

  private serverPath(): string {
    const configured = (workspace.getConfiguration().get<string>(ServerPathSetting) ?? '').trim();
    if(configured.length > 0) {
      return configured;
    }
    const bundled = this.context.asAbsolutePath(path.join('server', 'dafny-lsp'));
    if(fs.existsSync(bundled)) {
      // Extracting a .vsix does not always keep the executable bit.
      fs.chmodSync(bundled, 0o755);
      return bundled;
    }
    const cargo = path.join(os.homedir(), '.cargo', 'bin', 'dafny-lsp');
    return fs.existsSync(cargo) ? cargo : 'dafny-lsp';
  }
}
