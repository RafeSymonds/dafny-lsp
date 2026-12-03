// See run.js. Writes { mode, checks, failures } to DAFNY_TEST_OUT.
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const bridge = require('../../out/src/liveshare/liveShareBridge.js');

const mode = process.env.DAFNY_TEST_MODE;
const fixture = process.env.DAFNY_TEST_FIXTURE;
const ExtensionId = 'rafesymonds.dafny-lsp';
const SymbolStatus = 'dafny/textDocument/symbolStatus';
const Status = { Stale: 0, Queued: 1, Running: 2, Error: 4, Correct: 5 };

// Observe the Testing view: wrap createTestController before the extension activates.
const controllers = [];
const runEvents = [];
const originalCreateTestController = vscode.tests.createTestController;
vscode.tests.createTestController = function(id, label) {
  const controller = originalCreateTestController.call(this, id, label);
  const createRunProfile = controller.createRunProfile.bind(controller);
  controller.createRunProfile = (profileLabel, kind, handler, ...rest) => {
    controller.runHandler = handler;
    return createRunProfile(profileLabel, kind, handler, ...rest);
  };
  const createTestRun = controller.createTestRun.bind(controller);
  controller.createTestRun = (...args) => {
    const run = createTestRun(...args);
    for(const kind of [ 'enqueued', 'started', 'passed', 'failed', 'skipped' ]) {
      const original = run[kind].bind(run);
      run[kind] = (item, ...rest) => {
        runEvents.push({ t: Date.now(), kind, id: item.id, label: item.label });
        return original(item, ...rest);
      };
    }
    return run;
  };
  controllers.push(controller);
  return controller;
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, ms, what) {
  for(const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const value = condition();
    if(value) {
      return value;
    }
  }
  throw new Error(`timed out waiting for ${what}`);
}

function check(result, name, ok, value) {
  result.checks[name] = value;
  if(!ok) {
    result.failures.push(`${name}: ${JSON.stringify(value)}`);
  }
}

function testItems() {
  const items = [];
  const walk = collection => collection.forEach(item => {
    items.push(item);
    walk(item.children);
  });
  for(const controller of controllers.filter(c => c.id === 'verificationStatus')) {
    walk(controller.items);
  }
  return items;
}

function sharedItem(label) {
  return testItems().find(item => item.uri?.scheme === 'vsls' && item.label === label);
}

const sharedUri = vscode.Uri.parse('vsls:/main.dfy');
const localUri = vscode.Uri.file(path.join(fixture, 'main.dfy'));

/** Serves vsls:/x from the fixture folder, as Live Share serves the host's files to a guest. */
function registerSharedFileSystem() {
  const local = uri => path.join(fixture, uri.path);
  const readOnly = () => {
    throw vscode.FileSystemError.NoPermissions();
  };
  return vscode.workspace.registerFileSystemProvider('vsls', {
    onDidChangeFile: new vscode.EventEmitter().event,
    watch: () => new vscode.Disposable(() => {}),
    stat: uri => {
      const stats = fs.statSync(local(uri));
      return { type: stats.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File, ctime: stats.ctimeMs, mtime: stats.mtimeMs, size: stats.size };
    },
    readDirectory: uri => fs.readdirSync(local(uri), { withFileTypes: true })
      .map(entry => [ entry.name, entry.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File ]),
    readFile: uri => fs.readFileSync(local(uri)),
    writeFile: readOnly,
    createDirectory: readOnly,
    delete: readOnly,
    rename: readOnly
  }, { isReadonly: true });
}

/** An in-process stand-in for a Live Share shared service and a guest's proxy for it. Messages
 * go through JSON, as they would over the wire. */
function fakeLiveShare() {
  const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const notifyHandlers = new Map();
  const requestHandlers = new Map();
  const availability = new vscode.EventEmitter();
  const stats = { notifications: [], requests: [] };
  const service = {
    isServiceAvailable: true,
    onDidChangeIsServiceAvailable: availability.event,
    onRequest: (name, handler) => requestHandlers.set(name, handler),
    onNotify: () => {},
    notify: (name, args) => {
      const copy = clone(args);
      stats.notifications.push({ name, uri: copy.uri });
      setTimeout(() => notifyHandlers.get(name)?.(copy), 0);
    }
  };
  const proxy = {
    isServiceAvailable: true,
    onDidChangeIsServiceAvailable: availability.event,
    onNotify: (name, handler) => notifyHandlers.set(name, handler),
    request: async (name, args) => {
      stats.requests.push({ name, args: clone(args) });
      const handler = requestHandlers.get(name);
      if(handler === undefined) {
        throw new Error(`no handler for ${name}`);
      }
      // Live Share passes the caller's session ahead of the guest's arguments.
      return clone(await handler([ { connection: {}, session: 2 }, ...clone(args) ], new vscode.CancellationTokenSource().token));
    },
    notify: () => {}
  };
  return { service, proxy, stats };
}

function nameRange(text, name) {
  const offset = text.indexOf(`method ${name}`) + 'method '.length;
  const before = text.slice(0, offset).split('\n');
  const line = before.length - 1;
  const character = before[line].length;
  return { start: { line, character }, end: { line, character: character + name.length } };
}

async function runItem(item) {
  const controller = controllers.find(c => c.id === 'verificationStatus');
  await controller.runHandler(new vscode.TestRunRequest([ item ]), new vscode.CancellationTokenSource().token);
}

async function loopback(result) {
  // No document symbol provider for vsls: here. The symbol view gets the symbols of shared
  // documents from the host's server through the relay, as in a real session.
  registerSharedFileSystem();

  const runtime = await vscode.extensions.getExtension(ExtensionId).activate();
  const client = runtime.client;
  check(result, 'local server running', client.isRunning(), client.isRunning());

  const guestNotifications = [];
  for(const method of [ SymbolStatus, 'dafny/verification/status/gutter', 'dafny/compilation/status' ]) {
    client.onDafnyNotification(method, params => {
      if(params.uri.startsWith('vsls:')) {
        guestNotifications.push({ t: Date.now(), method, version: params.version, statuses: params.namedVerifiables?.map(v => v.status) });
      }
    });
  }
  const hostNotifications = [];
  for(const method of [ SymbolStatus, 'dafny/verification/status/gutter', 'dafny/compilation/status' ]) {
    client.onDafnyNotification(method, params => {
      if(params.uri.startsWith('file:')) {
        const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === vscode.Uri.parse(params.uri).toString());
        hostNotifications.push({ t: Date.now(), method, version: params.version, documentVersion: document?.version, statuses: params.namedVerifiables?.map(v => v.status) });
      }
    });
  }
  let hostStatus;
  client.onDafnyNotification(SymbolStatus, params => {
    if(vscode.Uri.parse(params.uri).toString() === localUri.toString()) {
      hostStatus = params;
    }
  });

  result.trace = { hostNotifications, guestNotifications, runEvents };
  const recorder = new bridge.NotificationRecorder(client);
  const hostDocument = await vscode.workspace.openTextDocument(localUri);
  await vscode.window.showTextDocument(hostDocument);
  // With automaticVerification set to never, the server resolves the file and reports its
  // symbols as stale (not verified).
  await until(() => hostStatus?.namedVerifiables.length > 0, 120000, 'host symbol status');
  check(result, 'host statuses', true, hostStatus.namedVerifiables.map(v => v.status));

  // Highlighting comes from the dafny-lsp grammar, which marks types.
  const tokens = await vscode.commands.executeCommand('_workbench.captureSyntaxTokens', localUri);
  const intToken = tokens?.find(token => token.c === 'int');
  check(result, 'int is highlighted as a type', intToken?.t.includes('support.type.builtin.dafny') === true, intToken?.t);

  // dafny-lsp runs next to the Dafny server. Its symbols must not reach the Testing view.
  check(result, 'dafny-lsp running', runtime.dafnyLsp?.isRunning() === true, runtime.dafnyLsp?.isRunning());
  const statement = hostDocument.positionAt(hostDocument.getText().indexOf('y := x + x'));
  const completion = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', localUri, statement);
  const labels = completion.items.map(item => (typeof item.label === 'string' ? item.label : item.label.label));
  check(result, 'completion from dafny-lsp', labels.includes('assert') && labels.includes('Twice'),
    [ 'assert', 'Abs', 'Twice', 'x', 'y' ].filter(label => labels.includes(label)));
  await until(() => testItems().some(item => item.uri?.scheme === 'file'), 10000, 'host Testing view items');
  const hostItems = testItems().filter(item => item.uri?.scheme === 'file').map(item => item.label);
  check(result, 'host Testing view items', JSON.stringify(hostItems) === JSON.stringify([ 'Abs', 'Twice' ]), hostItems);
  const describeSymbols = symbols => (symbols ?? []).map(s => `${s.name} ${JSON.stringify(s.selectionRange)}`);
  result.hostSymbols = describeSymbols(await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', localUri));

  // The host starts sharing after the file was verified, then the guest opens it. The guest must
  // get the status from the snapshot.
  const converter = {
    convertLocalUriToShared: uri => vscode.Uri.parse(`vsls:/${path.relative(fixture, uri.fsPath)}`),
    convertSharedUriToLocal: uri => vscode.Uri.file(path.join(fixture, uri.path))
  };
  const fake = fakeLiveShare();
  new bridge.LiveShareHost(converter, fake.service, client, recorder);
  new bridge.LiveShareGuest(fake.proxy, client);
  const guestDocument = await vscode.workspace.openTextDocument(sharedUri);
  await vscode.window.showTextDocument(guestDocument);

  const snapshot = await until(() => guestNotifications.find(n => n.method === SymbolStatus), 10000, 'guest symbol status');
  check(result, 'guest status uses guest document version', snapshot.version === guestDocument.version,
    { notification: snapshot.version, document: guestDocument.version });
  check(result, 'guest statuses match host', JSON.stringify(snapshot.statuses) === JSON.stringify(hostStatus.namedVerifiables.map(v => v.status)),
    snapshot.statuses);

  const twice = await until(() => sharedItem('Twice'), 10000, 'Testing view item for vsls:/main.dfy Twice');
  check(result, 'guest Testing view items', true, testItems().filter(item => item.uri?.scheme === 'vsls').map(item => item.label));

  // Run Twice from the guest's Testing view. The request goes to the host's server and the
  // results come back through the relay.
  check(result, 'guest asked the host for document symbols', fake.stats.requests.some(r => r.name === 'documentSymbol'),
    [ ...new Set(fake.stats.requests.map(r => r.name)) ]);
  const before = runEvents.length;
  await runItem(twice);
  const verifyRequest = fake.stats.requests.find(r => r.name === 'verifySymbol');
  check(result, 'verify request sent to host', verifyRequest !== undefined && verifyRequest.args[0].textDocument.uri === sharedUri.toString(),
    verifyRequest?.args[0]);
  await until(() => runEvents.slice(before).some(e => e.id === twice.id && e.kind === 'passed'), 60000, 'guest test run to pass Twice');
  check(result, 'guest run events for Twice', true, runEvents.slice(before).filter(e => e.id === twice.id).map(e => e.kind));

  const trace = await client.getVerificationTrace({ textDocument: { uri: sharedUri.toString() } });
  check(result, 'counterexample request answered by host', Array.isArray(trace) && fake.stats.requests.some(r => r.name === 'counterExample'),
    trace);

  // Restarting disposes the views and the Live Share integration and creates them again. The
  // views must still get the server's notifications, and the relay must still reach the guest.
  const statusesBeforeRestart = guestNotifications.length;
  hostStatus = undefined;
  await vscode.commands.executeCommand('dafny.restartServer');
  await until(() => hostStatus !== undefined, 120000, 'host symbol status after restart');
  await until(() => guestNotifications.slice(statusesBeforeRestart).some(n => n.method === SymbolStatus), 10000, 'guest symbol status after restart');
  check(result, 'relay works after restart', true, guestNotifications.slice(statusesBeforeRestart).filter(n => n.method === SymbolStatus).map(n => n.statuses));

  const relayed = [ ...new Set(fake.stats.notifications.map(n => n.name)) ];
  check(result, 'relayed notification kinds', relayed.includes('symbolStatus') && relayed.includes('gutterStatus'), relayed);
  const leaked = fake.stats.notifications.filter(n => !n.uri.startsWith('vsls:'));
  check(result, 'relayed uris are shared uris', leaked.length === 0, leaked);
  check(result, 'guest gutter updates', guestNotifications.some(n => n.method === 'dafny/verification/status/gutter'),
    guestNotifications.filter(n => n.method === 'dafny/verification/status/gutter').length);
}

async function guestOnly(result) {
  registerSharedFileSystem();
  const text = fs.readFileSync(localUri.fsPath, 'utf8');
  const abs = nameRange(text, 'Abs');
  const twice = nameRange(text, 'Twice');

  const runtime = await vscode.extensions.getExtension(ExtensionId).activate();
  check(result, 'extension active', runtime !== undefined, runtime !== undefined);
  check(result, 'guest window detected', runtime.liveShareGuest === true, runtime.liveShareGuest);
  check(result, 'local server running', !runtime.client.isRunning(), runtime.client.isRunning());
  check(result, 'dafny-lsp not started', runtime.dafnyLsp === undefined, runtime.dafnyLsp !== undefined);

  // A fake host. Its versions are far from the guest's, as they would be in a real session.
  const fake = fakeLiveShare();
  const status = (uri, version, absStatus, twiceStatus) => ({
    uri, version, namedVerifiables: [ { nameRange: abs, status: absStatus }, { nameRange: twice, status: twiceStatus } ]
  });
  fake.service.onRequest('snapshot', args => args[args.length - 1].map(uri => ({ method: SymbolStatus, params: status(uri, 999, Status.Correct, Status.Error) })));
  // LSP document symbols, as the host's Dafny server returns them (kind 6 is Method).
  fake.service.onRequest('documentSymbol', () => [ [ 'Abs', abs ], [ 'Twice', twice ] ].map(([ name, range ]) => ({
    name, kind: 6, selectionRange: range, children: [],
    range: { start: { line: range.start.line, character: 0 }, end: { line: range.start.line + 4, character: 1 } }
  })));
  fake.service.onRequest('verifySymbol', args => {
    const params = args[args.length - 1];
    setTimeout(() => fake.service.notify('symbolStatus', status(params.textDocument.uri, 1000, Status.Correct, Status.Running)), 200);
    setTimeout(() => fake.service.notify('symbolStatus', status(params.textDocument.uri, 1001, Status.Correct, Status.Correct)), 600);
    return true;
  });
  new bridge.LiveShareGuest(fake.proxy, runtime.client);
  // The guest also listens for hosts on the extension's earlier id. That service is not shared
  // here, and its guest must leave the connection to the one that is.
  const unshared = { isServiceAvailable: false, onDidChangeIsServiceAvailable: () => ({ dispose() {} }), onNotify: () => {},
    request: () => Promise.reject(new Error('not shared')) };
  new bridge.LiveShareGuest(unshared, runtime.client).dispose();
  new bridge.LiveShareGuest(unshared, runtime.client);
  check(result, 'unshared legacy service keeps the host connection', runtime.client.remote !== undefined, runtime.client.remote !== undefined);

  const document = await vscode.workspace.openTextDocument(sharedUri);
  await vscode.window.showTextDocument(document);
  const twiceItem = await until(() => sharedItem('Twice'), 10000, 'Testing view item for Twice');
  const absItem = sharedItem('Abs');
  await until(() => runEvents.some(e => e.id === twiceItem.id && e.kind === 'failed'), 10000, 'snapshot to fail Twice');
  check(result, 'snapshot results', runEvents.some(e => e.id === absItem.id && e.kind === 'passed'),
    runEvents.map(e => `${e.label}:${e.kind}`));

  const before = runEvents.length;
  await runItem(twiceItem);
  const request = fake.stats.requests.find(r => r.name === 'verifySymbol');
  check(result, 'verify request', request !== undefined && request.args[0].textDocument.uri === sharedUri.toString()
    && request.args[0].position.line === twice.start.line && request.args[0].position.character === twice.start.character,
  request?.args[0]);
  await until(() => runEvents.slice(before).some(e => e.id === twiceItem.id && e.kind === 'passed'), 10000, 'Twice to pass');
  check(result, 'run events after verify', true, runEvents.slice(before).map(e => `${e.label}:${e.kind}`));
}

function withTimeout(promise, ms) {
  return Promise.race([ promise, sleep(ms).then(() => 'timed out') ]);
}

async function permission(result) {
  const vsls = require('vsls/vscode');
  const api = await withTimeout(vsls.getApi(ExtensionId), 60000);
  check(result, 'Live Share API', api !== null && api !== 'timed out', api === null ? null : typeof api);
  const before = await withTimeout(api.shareService('permissiontest'), 30000);
  check(result, 'shareService before allowlist', before === null, before === null ? null : 'not null');
  await bridge.addToLiveShareAllowlist(ExtensionId);
  const setting = vscode.workspace.getConfiguration('liveshare').inspect('extensionPermissions').globalValue;
  check(result, 'allowlist keeps built-in entries', setting['eamodio.gitlens'] === '*' && Object.keys(setting).length > 2, Object.keys(setting).length);
  check(result, 'allowlist entry', JSON.stringify(setting[ExtensionId]) === '["shareServices"]', setting[ExtensionId]);
  const after = await withTimeout(api.shareService('permissiontest'), 30000).catch(error => `error: ${error}`);
  check(result, 'shareService after allowlist', after !== null, after === null ? null : typeof after === 'string' ? after : 'SharedService');
}

exports.run = async function() {
  const result = { mode, checks: {}, failures: [] };
  try {
    if(vscode.tests.createTestController === originalCreateTestController) {
      throw new Error('could not wrap createTestController');
    }
    await { loopback, guest: guestOnly, permission }[mode](result);
  } catch(error) {
    result.failures.push(String(error?.stack ?? error));
  }
  fs.writeFileSync(process.env.DAFNY_TEST_OUT, JSON.stringify(result, null, 2));
};
