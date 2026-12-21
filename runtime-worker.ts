// Runs in the target user's home (including inside hvm). No project files, credentials, or
// lifecycle scripts are needed to install a release. Only the server supplies package names.
export const WORKER = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const cp = require('node:child_process')
const [action, kind, cli, acp, version, adapter, configured] = process.argv.slice(1)
const home = os.homedir()
const base = path.join(home, '.local/share/argus/runtimes', kind)
const current = path.join(base, 'current')
const release = version + '-' + adapter
const destination = path.join(base, release)
const exact = /^\d+\.\d+\.\d+$/
const read = file => {
  try { return fs.readFileSync(file, 'utf8').trim() }
  catch (error) { if (error.code !== 'ENOENT') throw error; return '' }
}
const result = data => console.log('ARGUS_RUNTIME ' + JSON.stringify(data))
const fail = message => { throw new Error(message) }
const binary = (dir, name) => path.join(dir,'node_modules/.bin',name)
const platform = process.platform + '-' + process.arch +
  (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '')
const clientVersion = (file, cwd) => {
  const p = cp.spawnSync(file, ['--version'], {cwd, timeout: 10000, encoding: 'utf8', env: {...process.env, DISABLE_AUTOUPDATER:'1'}})
  return p.status === 0 ? p.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0] : undefined
}
function installed() {
  const saved = read(current)
  if (saved && !/^\d+\.\d+\.\d+-\d+\.\d+\.\d+$/.test(saved)) fail('Invalid active release')
  return saved
}
function inspect() {
  // For terminals predating version labels, identify the installed baseline without starting an agent.
  const pathDirs = (process.env.PATH || '').split(':').filter(d => d.startsWith('/'))
  const find = name => pathDirs.map(d => path.join(d,name)).find(p => fs.existsSync(p))
  const acpFile = find(kind === 'claude' ? 'claude-agent-acp' : kind + '-acp')
  let acpVersion
  if (acpFile) {
    let dir = path.dirname(fs.realpathSync(acpFile))
    while (dir !== '/') {
      const pkg = JSON.parse(read(path.join(dir,'package.json')) || '{}')
      if (pkg.name === acp) { acpVersion = pkg.version; break }
      dir = path.dirname(dir)
    }
  }
  const override = configured || (kind === 'claude' ? process.env.CLAUDE_CODE_EXECUTABLE : kind === 'codex' ? process.env.CODEX_PATH : '')
  let client
  if (override && path.isAbsolute(override)) client = clientVersion(override, home)
  else if (kind === 'pi') client = read(path.join(home,'.pi/agent/install/current-version')) || clientVersion(find('pi') || 'pi', home)
  else if (kind === 'codex' && !version) client = clientVersion(find('codex') || 'codex', home)
  else if (kind === 'claude' && !version && acpFile) {
    const sibling = path.join(path.dirname(fs.realpathSync(acpFile)), 'claude')
    if (fs.existsSync(sibling)) client = clientVersion(sibling, home)
  }
  result({client, acp:acpVersion})
}
function checkFiles(dir) {
  fs.accessSync(binary(dir,kind),fs.constants.X_OK)
  if (JSON.parse(read(path.join(dir,'node_modules',acp,'package.json'))).version !== adapter) fail('Adapter version check failed')
  const program = binary(dir, kind === 'claude' ? 'claude-agent-acp' : kind + '-acp')
  fs.accessSync(program,fs.constants.X_OK)
}
function verify(dir) {
  checkFiles(dir)
  if (clientVersion(binary(dir,kind),dir) !== version) fail('Client version check failed')
}
function checkConfig() {
  if (kind === 'pi') {
    const root = process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi/agent')
    const settings = read(path.join(root,'extensions/pi-acp.json')) || read(path.join(root,'pi-acp.json'))
    if (settings && JSON.parse(settings).piCommand) fail('Custom piCommand takes precedence over PATH')
  }
}
function stage() {
  checkConfig()
  fs.mkdirSync(base,{recursive:true, mode:0o700})
  if (!fs.existsSync(destination)) {
    const dir = fs.mkdtempSync(path.join(base,'.stage-'))
    try {
      const pkg = kind === 'claude' ? cli + '-' + platform : cli
      const install = cp.spawnSync('npm', ['install','--prefix',dir,'--no-save','--no-package-lock','--no-audit','--no-fund',
        '--ignore-scripts','--include=optional','--registry=https://registry.npmjs.org/',pkg+'@'+version,acp+'@'+adapter],
        {cwd:dir,timeout:480000,stdio:'ignore'})
      if (install.status !== 0) fail('npm install failed. Check Node, npm, network and free space')
      if (kind === 'claude') {
        // The platform package contains the native executable. Skip the wrapper's postinstall.
        const folder = path.join(dir,'node_modules',pkg)
        const file = ['claude','claude.exe'].find(name => fs.existsSync(path.join(folder,name)))
        if (!file) fail('Claude executable not found')
        fs.symlinkSync(path.relative(path.dirname(binary(dir,kind)),path.join(folder,file)),binary(dir,kind))
      }
      verify(dir)
      fs.renameSync(dir,destination)
    } finally { fs.rmSync(dir,{recursive:true,force:true}) }
  } else verify(destination)
  result({ok:true})
}
try {
  if (action === 'current') {
    const active = installed()
    if (active && active === release) checkFiles(destination)
    result({release:active})
  }
  else if (action === 'baseline') inspect()
  else if (!exact.test(version) || !exact.test(adapter)) fail('Invalid version')
  else if (action === 'verify') {
    checkConfig()
    if (installed() !== release) fail('Active release changed. Refresh before restarting.')
    verify(destination)
    if (installed() !== release) fail('Active release changed. Refresh before restarting.')
    result({ok:true})
  }
  else if (action === 'stage') stage()
  else if (action === 'activate') {
    const previous = installed()
    if (previous !== configured) fail('Active release changed during update')
    const tmp = current+'.'+process.pid
    fs.writeFileSync(tmp,release,{flag:'wx',mode:0o600})
    fs.renameSync(tmp,current)
    result({ok:true})
  } else fail('Bad operation')
} catch(error) {
  result({error:error.code || (error.name === 'Error' ? error.message : 'Check runtime configuration')})
  process.exitCode = 1
}
`
