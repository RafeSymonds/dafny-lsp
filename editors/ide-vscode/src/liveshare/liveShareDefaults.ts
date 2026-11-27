// Live Share's built-in allowlist of extensions that may use its extension API, copied from
// https://settings.visualstudio.microsoft.com/pub/VSLiveShare/VSCode/remoteSettings.json
// (FileVersion 43, read 2026-11-27). A user value for liveshare.extensionPermissions replaces
// this list, so askForPermission copies it into the user value to keep these extensions working.
export const LiveShareDefaultExtensionPermissions: Record<string, string | string[]> = {
  'phylum.new-reliable': '*',
  'codespaces-contrib.*': [ '*', 'authStrategies' ],
  'vsls-contrib.*': [ '*', 'authStrategies' ],
  'lostintangent.*': [ '*', 'authStrategies' ],
  'GitHub.*': '*',
  'ms-python.*': '*',
  'ms-toolsai.*': '*',
  'CodeStream.codestream': '*',
  'karigari.chat': '*',
  'hbenl.vscode-test-explorer-liveshare': '*',
  'Gruntfuggly.todo-tree': '*',
  'alefragnani.Bookmarks': '*',
  'WallabyJs.quokka-vscode': '*',
  'eamodio.gitlens': '*',
  'ritwickdey.LiveServer': '*',
  'auchenberg.vscode-browser-preview': '*',
  'Pluralsight.live-share-mob-timer': '*',
  'hediet.vscode-drawio': '*',
  'hediet.vscode-drawio-insiders-build': '*',
  'code-workshop-kit.code-workshop-kit-extension': '*',
  'Ikuyadeu.r': '*',
  'Tyriar.luna-paint': '*',
  'clarkio.twitch-highlighter': '*',
  'julialang.language-julia': '*'
};
