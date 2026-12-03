# Dafny for Visual Studio Code (dafny-lsp)

This is [dafny-lang/ide-vscode](https://github.com/dafny-lang/ide-vscode) 3.5.4 (commit
`c3461c4`) with these changes:

- It also runs dafny-lsp, the Rust server in this repository, for completion, navigation, hover,
  rename and symbols (`src/language/dafnyLspClient.ts`). The Dafny language server still does
  diagnostics and verification, so dafny-lsp runs with diagnostics off. The extension uses the
  dafny-lsp binary bundled in the `.vsix`. Set `dafny-lsp.serverPath` to use another one.
  Syntax highlighting and the editing rules (identifiers with `'` and `?`, indentation) also
  come from dafny-lsp's grammar and language configuration, not the official extension's.
- Live Share guests get the verification tree, gutter and status bar (see below).

Its extension id is `rafesymonds.dafny-lsp`. It will not start while the official extension
(`dafny-lang.ide-vscode`) or the older `rafesymonds.dafny-liveshare` is enabled. Build and install
steps are in the repository's top-level README.

## Live Share

Live Share forwards hover, diagnostics, symbols and completion from the host to guests, but not
Dafny's own messages. With the official extension a guest gets no verification tree in the
Testing view, no gutter icons and no verification status. This extension relays them:

- The host's extension sends the Dafny server's symbol status, gutter, ghost and compilation
  status notifications to guests over a Live Share shared service
  (`src/liveshare/liveShareBridge.ts`). A guest that opens a file gets the latest status first.
- A guest's verify, cancel and verification trace requests for shared files go to the host's
  server. Running a declaration from the guest's Testing view verifies it on the host.
- A guest window runs neither server and needs neither .NET nor Dafny.

The host and every guest must run this extension.

The first time you host a session, the extension asks to add itself to Live Share's allowlist of
extensions that may share data with guests. Live Share ships that list and only reads a local
override from the `liveshare.extensionPermissions` user setting. Choosing Allow writes that
setting with Live Share's built-in entries plus `"rafesymonds.dafny-lsp": ["shareServices"]`.

## Test

Needs VS Code in `/Applications` and `dafny` at `/opt/homebrew/bin/dafny`, or set
`DAFNY_SERVER_OVERRIDE`:

```sh
npm run test-liveshare
```

The test runs the extension in VS Code three times. `loopback` verifies a file with the real
Dafny server, checks that dafny-lsp answers completion, and relays the results to a `vsls:` copy
of the file through an in-process stand-in for Live Share. `guest` opens a Live Share guest window
with no local server. `permission` checks that the installed Live Share extension refuses
`shareService` before the allowlist entry and allows it after.

The Live Share relay was also tried in a real session, before dafny-lsp was merged in: host in VS Code for the web (`code serve-web`), anonymous
guest in VS Code desktop. The guest's Testing view, gutter and status bar followed the host's
results, edits from the guest were re-verified on the host, and Run from the guest's Testing view
verified on the host. A guest in `code serve-web` could not join, because Live Share's own guest
code fails there.

The rest of this file is the upstream README.

## Dafny for Visual Studio Code

This extension supports Dafny version 3 and beyond. If you require _Dafny 2_ support, consider using the [legacy extension](https://marketplace.visualstudio.com/items?itemName=correctnessLab.dafny-vscode-legacy).

## Features

- **Compile and Run** `.dfy` files.
- **Verification** as one types.
- **Syntax highlighting** thanks to [sublime-dafny](https://github.com/erggo/sublime-dafny). See file `LICENSE_sublime-dafny.rst` for license.
- Display the **verification trace** for failing assertions.
- **IntelliSense** to suggest symbols.
- **Go to definition** to quickly navigate.
- **Hover Information** for symbols.

You can find [examples below](#examples).

## Shortcuts

| Shortcut                  | Description                                                                             |
| :------------------------ | :-------------------------------------------------------------------------------------- |
| `Ctrl+Shift+B` or `⇧+⌘+B` | Compile to `.dll` or, if there is a `Main` method, to `.exe` file                       |
| `F5`                      | Compile and run, if the source file has a `Main` method                                 |
| `F6`                      | Compile with custom arguments                                                           |
| `F7`                      | Show _verification trace_                                                               |
| `F8`                      | Hide _verification trace_                                                               |

## Requirements

The plugin requires at least .NET Core 5.0 (the ASP.NET Core 5.0 or 6.0 runtimes to be more specific) to run the _Dafny Language Server_. Please download a distribution from [Microsoft](https://dotnet.microsoft.com/download).
When you first open a _Dafny_ file, the extension will prompt you to install .NET Core manually. The language server gets installed automatically.

## Examples

Here are a few impressions of the features.

### Installation

On the first start, the plugin will install the _Dafny_ language server automatically.

![Installation](readmeResources/Installation.png)

### Error Highlighting

![Syntax](readmeResources/Syntax.png)

Whenever a syntax, semantic, or verification error is present, the plugin will inform the user.

### Compile and Run

Press `F5` to compile and run the program.

![Compile](readmeResources/Compile.png)

### Show the verification trace

Press `F7` to show the verification trace.

![VerificationTrace](readmeResources/VerificationTrace.png)

Press `F8` to hide the verification trace.

Additionally the context menu helps you show/hide the verification trace, as well as copy it to the clipboard with the `assume ` keyword to insert it into the code if needed.
![VerificationTraceMenu](readmeResources/VerificationTraceMenu.png)

### Hover Information

Hover a symbol to get information about that symbol.

![Hover](readmeResources/Hover.png)

### IntelliSense

Type a dot to get a list of possible members of the accessed symbol.

![IntelliSense](readmeResources/IntelliSense.png)

### Automatic Verification

If VSCode appears unresponsive, you may lower the verification frequency or disable it entirely.

![Automatic Verification](readmeResources/automaticVerificationOption.png)

## Troubleshooting

### Stuck at *Verifying...*

Under certain circumstances, the extension appears to be stuck at *Verifying...*. Until now, this has only been observed for Mac OSX and occurs due to a [stack overflow](https://github.com/dafny-lang/dafny/issues/1213#issuecomment-870440082) in the language server.
To overcome this issue, set the environment variable `COMPlus_DefaultStackSize` to a sufficiently large value before starting VSCode. For example:

```sh
# Increase the stack size
export COMPlus_DefaultStackSize=100000

# Launch VSCode
code
```

## Contribute

Dafny for Visual Studio Code is an MIT licensed open-source project that lives from code contributions.

We welcome your help! For a description of how you can contribute, as well as a list of issues you can work on, please visit the [Dafny-VSCode GitHub repository](https://github.com/DafnyVSCode/ide-vscode).

### Building Locally

To build Dafny VSCode locally, first clone this repository.

```sh
git clone https://github.com/dafny-lang/ide-vscode.git
```

Change into the root directory of the previously cloned repository and install the node modules.

```sh
npm install
```

To build and debug using Visual Studio Code, install the [TypeScript + Webpack Problem Matchers](https://marketplace.visualstudio.com/items?itemName=eamodio.tsl-problem-matcher) extension.
After the installation, open the root folder within VSCode and hit `F5` to debug the Dafny extension.

To debug the extension from source, with a custom version of Dafny, you can use the launch configuration "Run with $DAFNY_DEV_SERVER", which looks at the environment variable `DAFNY_DEV_SERVER` to determine which Dafny CLI to use to run the language server. For example, if you have a local checkout of Dafny at location `/my/path/to/dafny`, you can set `DAFNY_DEV_SERVER` to `/my/path/to/dafny/Binaries/Dafny.dll`.

### Packaging

To create a VSIX package of the previously built sources, create the package through the CLI:

```sh
npx vsce package
```

### Coding Conventions

We use ESLint with the TypeScript plugin to ensure code consistency across the whole source. Install the [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) extension in VSCode to have live feedback. Alternatively, you can check your code from the command line by running `npm run lint`.
