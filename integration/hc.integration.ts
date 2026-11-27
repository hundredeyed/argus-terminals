// Integration tests of the terminals module against a real herdr-core: stubs, not run yet.
//
// They are outside `npm test` on purpose (the file name does not end in .test.ts, and it is not under test/): they
// need hc installed, and they start and end real terminals. The suite proper runs against test/fake-hc.ts.
//
// To make them real: give each a body, start an isolated core so the operator's own terminals are never touched
// (`HC_SESSION=argus-test hc server start`, then point the module at that session with `settings.session`), and run
//
//   HC_SESSION=argus-test node --test modules/terminals/integration/hc.integration.ts
//
// In CI, install hc from a herdr-core release first; until then these stay todo.
import { test } from 'node:test'

void test.todo('the handshake: hello in framed mode, and rpc.discover gives the methods the routes are made from')

void test.todo('the routes match the installed hc: one per method of its rpc.discover, each with its description')

void test.todo('terminal.run starts `sh`, terminal.list shows it, terminal.get gives its facts, terminal.kill ends it')

void test.todo(
  'terminal.send types a line and terminal.wait waits until the shell is idle; terminal.read shows the output',
)

void test.todo('terminal.keys presses ctrl+c and terminal.interrupt reports what was observed')

void test.todo('terminal.label sets and removes labels; terminal.list with labels filters by them')

void test.todo('terminal.keep keeps a terminal: after its program dies a shell replaces it, with a restarted event')

void test.todo('terminal.put writes a file beside a live terminal, and it is removed with the terminal')

void test.todo(
  'the attach WebSocket: the first paint, typing echoed by the shell, a resize, credit over 256 KiB of output',
)

void test.todo('two viewers: the observer does not set the size; the active viewer does')

void test.todo('the events WebSocket: created, status, title and finished for a terminal run and ended')

void test.todo('a reader that falls more than 4 MiB behind gets missed and a fresh snapshot, not a backlog')

void test.todo('machine.exec runs a command without a terminal and returns its exit code and output (base64)')

void test.todo('file.read, file.write and file.edit on a temporary file')

void test.todo('doc.get and doc.set with versions: a stale version is refused with TERMINALS_CONFLICT')

void test.todo('templates.list lists the templates of the hc config')

void test.todo(
  'server.restart: terminals keep running, the module loses its connection, reconnects, and attaches again',
)

void test.todo(
  'hc stopped while the Argus server runs: calls answer 503 TERMINALS_UNAVAILABLE, and work again after hc starts',
)

void test.todo('machine.add, machine.list, machine.rename and machine.rm against a second core reached by `via`')
