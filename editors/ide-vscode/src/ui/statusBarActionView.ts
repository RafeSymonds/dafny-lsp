import { window, commands, ExtensionContext } from 'vscode';
import { DafnyCommands } from '../commands';
import * as vscode from 'vscode';
import CompilationStatusView from './compilationStatusView';
import { Messages } from './messages';

export const fileIssueURL = async (dafnyVersion: string, context: ExtensionContext): Promise<string> => 'https://github.com/dafny-lang/ide-vscode/issues/new?title='
+ encodeURIComponent('Verification issue')
+ '&body='
+ encodeURIComponent(`
Failing code
------------

<!--paste relevant code below-->
\`\`\`dafny

\`\`\`

Steps to reproduce the issue
----------------------------

* Dafny version: ${dafnyVersion}
* Dafny VSCode extension version: ${await getExtensionVersion(context)}
* 

Expected behavior
-----------------


Actual behavior
---------------


`.trimStart());

interface StatusBarAction {
  label: string;
  description: string;
  command?: string;
  uri?: string;
}

const INeedHelpWithMyProof: StatusBarAction = {
  label: 'Ask for help for a proof',
  description: 'Post your question on StackOverflow with the Dafny tag',
  uri: 'https://stackoverflow.com/questions/ask?tags=dafny'
};

const ReportVerificationIssue = async (dafnyVersion: string, context: ExtensionContext): Promise<StatusBarAction> => ({
  label: 'Report verification issue',
  description: 'If Dafny is not behaving as expected',
  uri: await fileIssueURL(dafnyVersion, context)
});

const RestartDafny: StatusBarAction = {
  label: 'Restart Dafny',
  description: 'If Dafny seems unresponsive',
  command: DafnyCommands.RestartServer
};

export default class StatusBarActionView {
  public constructor(
    private readonly compilationStatusView: CompilationStatusView,
    public readonly languageServerVersion: string,
    public readonly context: ExtensionContext) {
  }

  public async openStatusBarMenu(): Promise<void> {
    const targets: StatusBarAction[] = [
      await ReportVerificationIssue(this.languageServerVersion, this.context),
      RestartDafny
    ];
    const currentDocumentStatus = this.compilationStatusView.getCurrentDocumentStatus();
    if(currentDocumentStatus === Messages.CompilationStatus.VerificationFailedOld
      || currentDocumentStatus?.startsWith(Messages.CompilationStatus.VerificationFailed) === true
      || (currentDocumentStatus?.includes('Verifying') ?? false)) {
      targets.splice(0, 0, INeedHelpWithMyProof);
    }
    const target = await window.showQuickPick(targets, {
      matchOnDescription: true,
      placeHolder: 'Pick an action'
    });
    if(target) {
      if(target.uri !== undefined) {
        vscode.env.openExternal(vscode.Uri.parse(target.uri));
      }
      if(target.command !== undefined) {
        commands.executeCommand(target.command);
      }
    }
  }
}


// Kept async so fileIssueURL is unchanged.
// eslint-disable-next-line @typescript-eslint/require-await
async function getExtensionVersion(context: ExtensionContext): Promise<string> {
  // Upstream parsed the version from a dafny-lang.ide-vscode-X.Y.Z install folder and otherwise
  // read .git/refs/heads/master, which throws for this fork's install folder.
  return `${context.extension.packageJSON.version as string} (${context.extension.id})`;
}
