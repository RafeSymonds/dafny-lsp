// Runs suite.js in the installed VS Code with an isolated profile, once per mode:
//   loopback: this window is both host and guest. The real Dafny server verifies fixture/main.dfy,
//             LiveShareHost relays its notifications, and LiveShareGuest feeds them to the views
//             for vsls:/main.dfy. Live Share itself is replaced by an in-process fake.
//   guest:    the window Live Share opens for a guest (workspace folder vsls:/), with no local
//             server. A fake host answers requests.
//   permission: the real Live Share extension refuses shareService until addToLiveShareAllowlist
//             adds this extension to liveshare.extensionPermissions, and then allows it.
// Usage: npm run compile-tests && npm run compile && node test/liveshare/run.js [mode]
const fs = require('fs');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

const root = path.resolve(__dirname, '..', '..');
// Short path: VS Code puts a socket in the profile dir and macOS limits socket paths to 103 bytes.
const scratch = path.join(root, '.vscode-test');

// The permission mode needs the real Live Share extension. Copies the one installed in VS Code.
function liveShareExtensionsDir() {
  const dir = path.join(scratch, 'extensions-liveshare');
  const installed = path.join(require('os').homedir(), '.vscode', 'extensions');
  const liveShare = fs.existsSync(installed) && fs.readdirSync(installed).find(name => name.startsWith('ms-vsliveshare.vsliveshare-'));
  if(!liveShare) {
    return undefined;
  }
  if(!fs.existsSync(path.join(dir, liveShare))) {
    fs.mkdirSync(dir, { recursive: true });
    fs.cpSync(path.join(installed, liveShare), path.join(dir, liveShare), { recursive: true });
  }
  return dir;
}

async function runMode(mode, workspace) {
  const out = path.join(scratch, `liveshare-${mode}.json`);
  fs.rmSync(out, { force: true });
  // Verify only on request, so the test controls when verification runs. The server ignores a
  // request to verify a symbol that is already verified.
  const settings = path.join(scratch, `user-${mode}`, 'User', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ 'dafny.automaticVerification': 'never' }));
  await runTests({
    vscodeExecutablePath: '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'suite.js'),
    launchArgs: [
      workspace,
      '--user-data-dir', path.join(scratch, `user-${mode}`),
      '--extensions-dir', mode === 'permission' ? liveShareExtensionsDir() : path.join(scratch, 'extensions'),
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes'
    ],
    extensionTestsEnv: {
      DAFNY_TEST_MODE: mode,
      DAFNY_TEST_FIXTURE: path.join(__dirname, 'fixture'),
      DAFNY_TEST_OUT: out,
      DAFNY_SERVER_OVERRIDE: process.env.DAFNY_SERVER_OVERRIDE || '/opt/homebrew/bin/dafny'
    }
  }).catch(() => undefined); // suite.js reports through the JSON file
  const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : { failures: [ 'suite wrote no result' ] };
  // The trace (every notification and test run event) is only printed when something failed.
  const { trace, ...summary } = result;
  console.log(`--- ${mode}\n${JSON.stringify(result.failures.length === 0 ? summary : result, null, 2)}`);
  return result.failures.length === 0;
}

const workspaces = {
  loopback: path.join(__dirname, 'fixture'),
  guest: path.join(__dirname, 'guest.code-workspace'),
  permission: path.join(__dirname, 'fixture')
};

async function main() {
  const modes = process.argv[2] ? [ process.argv[2] ] : Object.keys(workspaces);
  let ok = true;
  for(const mode of modes) {
    if(mode === 'permission' && liveShareExtensionsDir() === undefined) {
      console.log('--- permission\nskipped: Live Share is not installed in ~/.vscode/extensions');
      continue;
    }
    ok = await runMode(mode, workspaces[mode]) && ok;
  }
  process.exit(ok ? 0 : 1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
