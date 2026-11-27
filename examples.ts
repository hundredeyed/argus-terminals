// An example body and answer for each herdr-core method. herdr-core's own schema has none, so the module adds these to
// the routes it makes from it: `argus skill terminals` shows them with each endpoint, and an agent can call it
// without guessing. Each passes its schema (test/terminals.test.ts checks them against the shipped OpenRPC copy). The
// values are made up: a shell t3 and an agent t7 in /home/me/app.

// A terminal as herdr-core describes one: what terminal.get, terminal.run, terminal.kill and others answer.
const agent = {
  address: 't7',
  name: 'reviewer',
  argv: ['claude'],
  cwd: '/home/me/app',
  labels: { role: 'reviewer' },
  state: 'live',
  status: { state: 'working', app: 'claude', msg: 'reading src/' },
  created_ms: 1_795_500_000_000,
  screen: 'exact',
  cols: 120,
  rows: 40,
  pid: 48_213,
  keep: false,
}

const machine = {
  name: 'vps',
  target: 'me@vps.example.com',
  id: '5f0c2a9e41b7d8c3a6e1f2b4c9d8e7a1',
  host: 'vps',
  version: '0.1.21',
}

export const EXAMPLES: Readonly<Record<string, { body: Record<string, unknown>; answer: unknown }>> = {
  'server.status': {
    body: {},
    answer: {
      core: { id: '91e6c55e41b7d8c3a6e1f2b4c9d8e7a1', name: 'laptop' },
      version: '0.1.21',
      pid: 1197,
      uptime_ms: 5_560_285,
      live: 2,
      finished: 1,
      holders: [{ current: true, instance: '3703069eff232bdd3ba87a5ae7fc8a82', pid: 1665, terminals: 2 }],
    },
  },
  'server.stop': { body: {}, answer: { stopped: true } },
  'server.restart': { body: {}, answer: { stopped: true } },
  'terminal.run': {
    body: { argv: ['reviewer', 'review src/auth.ts'], cwd: '/home/me/app', labels: { role: 'reviewer' } },
    answer: { ...agent, first_message: { sent: true, started: true, turn: 1 } },
  },
  'templates.list': {
    body: {},
    answer: {
      templates: [{ name: 'reviewer', description: 'Reviews a change and reports findings', command: 'claude' }],
    },
  },
  'terminal.list': {
    body: { labels: { role: 'reviewer' } },
    answer: { terminals: [agent], machines: [], hidden_finished: 1 },
  },
  'terminal.get': { body: { terminal: 't7' }, answer: agent },
  'terminal.kill': {
    body: { terminal: 't3' },
    answer: { ...agent, address: 't3', name: 'shell', argv: ['sh'], state: 'finished', signal: 1, labels: {} },
  },
  'terminal.rm': { body: { terminal: 't3' }, answer: { removed: 't3' } },
  'terminal.keep': { body: { terminal: 't7', keep: true }, answer: { ...agent, keep: true } },
  'terminal.label': {
    body: { terminal: 't7', labels: { ticket: 'APP-42' } },
    answer: { ...agent, labels: { role: 'reviewer', ticket: 'APP-42' } },
  },
  'terminal.read': {
    body: { terminal: 't3', lines: 20 },
    answer: { text: '$ npm test\n\n  144 passing (2s)\n\n$ ', complete: true, how: 'screen' },
  },
  'terminal.send': {
    body: { terminal: 't7', text: 'Also check the error paths.', wait: true },
    answer: {
      turn: 2,
      started: true,
      status: 'idle',
      wait: { terminal: 't7', turn: 2, ended: false, reason: 'status', status: 'idle', children: [] },
    },
  },
  'terminal.wait': {
    body: { terminal: 't7', timeout: 600 },
    answer: { terminal: 't7', turn: 2, ended: false, reason: 'status', status: 'idle', children: [] },
  },
  'terminal.keys': { body: { terminal: 't3', keys: ['ctrl+c'] }, answer: { turn: 1 } },
  'terminal.interrupt': { body: { terminal: 't7' }, answer: { key: 'esc', outcome: 'stopped' } },
  'terminal.put': {
    body: {
      terminal: 't7',
      name: 'screenshot.png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
    },
    answer: { path: '/tmp/hc-t7/screenshot.png', bytes: 70 },
  },
  'machine.exec': {
    body: { line: 'git status --short', cwd: '/home/me/app', timeout: 30 },
    answer: { code: 0, stdout: 'IE0gc3JjL2F1dGgudHMK', stderr: '', ms: 41, timed_out: false, truncated: false },
  },
  'file.read': {
    body: { path: '/home/me/app/package.json', limit: 3 },
    answer: { text: '{\n  "name": "app",\n  "version": "1.4.0",\n', first: 1, last: 3, lines: 24 },
  },
  'file.write': {
    body: { path: '/home/me/app/notes/todo.md', data: 'LSBmaXggdGhlIGxvZ2luIGVycm9yCg==' },
    answer: { path: '/home/me/app/notes/todo.md', bytes: 22 },
  },
  'file.edit': {
    body: { path: '/home/me/app/src/config.ts', edits: [{ old: 'port: 3000', new: 'port: 3001' }] },
    answer: { path: '/home/me/app/src/config.ts', bytes: 812 },
  },
  'doc.get': { body: { name: 'board' }, answer: { value: { columns: ['todo', 'doing', 'done'] }, version: 4 } },
  'doc.set': {
    body: { name: 'board', value: { columns: ['todo', 'doing', 'review', 'done'] }, version: 4 },
    answer: { version: 5 },
  },
  'machine.add': { body: { target: 'me@vps.example.com', name: 'vps' }, answer: machine },
  'machine.list': { body: {}, answer: { machines: [{ ...machine, state: 'connected' }] } },
  'machine.connect': { body: { machine: 'vps' }, answer: { ...machine, state: 'connected' } },
  'machine.rename': { body: { machine: 'vps', new_name: 'build' }, answer: { ...machine, name: 'build' } },
  'machine.rm': { body: { machine: 'build' }, answer: { removed: 'build' } },
  'rpc.discover': {
    body: {},
    answer: {
      openrpc: '1.3.2',
      info: { title: 'herdr-core', version: '0.1.21' },
      methods: [{ name: 'terminal.get', params: [], result: { name: 'result', schema: {} } }],
    },
  },
}
