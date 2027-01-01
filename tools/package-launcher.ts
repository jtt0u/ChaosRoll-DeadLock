import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }
import { launcherGameVersion, selectGameTarget, sha256 } from './check-game.ts'
import { bootstrapSha256 } from './client-hud.ts'
import { relayUrl } from './relay/protocol.ts'

if (process.platform !== 'win32' || process.arch !== 'x64' || !process.version.startsWith('v24.'))
  throw new Error('Package with Windows x64 and Node.js 24.')

const root = fileURLToPath(new URL('../', import.meta.url))
const outputDirectory = process.env.DLCR_PACKAGE_OUTPUT
const release = outputDirectory ? resolve(outputDirectory) : join(root, 'build', 'release')
const server = process.env.DLCR_SERVER_ROOT ?? join(process.env.LOCALAPPDATA!, 'ChaosRoll-' + launcherGameVersion)
const managed = resolve(server, 'game/bin/win64/managed')
const target = selectGameTarget(launcherGameVersion)
for (const [file, hash] of Object.entries(target.deadworksFileHashes)) {
  if (sha256(await readFile(join(server, 'game', file))) !== hash) throw new Error('Unexpected Deadworks binary: ' + file)
}
relayUrl((await readFile(join(root, 'config/relay-url.txt'), 'utf8')).trim())
await mkdir(release, { recursive: true })
await mkdir(join(root, 'build'), { recursive: true })
const staging = await mkdtemp(join(root, 'build', 'portable-'))
const output = join(staging, 'publish')
const app = join(staging, 'app')
const zip = join(staging, 'launcher.zip')
const dotnet = (...args: string[]) => {
  if (args[0] === 'build' || args[0] === 'publish') {
    // Keep local PDB paths and private repository metadata out of distributed assemblies.
    args.push('-p:Version=' + manifest.version, '-p:DebugType=none', '-p:EnableSourceControlManagerQueries=false',
      '-p:IncludeSourceRevisionInInformationalVersion=false')
  }
  execFileSync('dotnet', args, { cwd: root, stdio: 'inherit' })
}
try {
  // Explicit manifest: never ship Steam data, runtime logs, local config overrides or relay credentials.
  const tools = ['ability-balance', 'ability-catalog', 'arsenal-stats', 'catalog', 'check-game', 'client-hud', 'deadworks-session',
    'expanded-match-stats', 'global-ability-stats', 'item-stats', 'lan-discovery', 'launcher-cleanup', 'launcher-debug', 'launcher-diagnostics', 'launcher-error', 'launcher-language', 'launcher-network', 'launcher-setup',
    'launcher-ui', 'match-report', 'native-ability-stats', 'neutral-stats', 'objective-stats', 'play', 'prepare-match', 'team-balance',
    'relay/host', 'relay/protocol', 'relay/tunnel', 'server-lease', 'server-process', 'stage1-roll', 'stage2-roll', 'start-match', 'trooper-stats', 'vdata']
  const config = ['ability-balance.json', 'native-ability-stats.json', 'random-stats.json', 'relay-url.txt', 'stage1.json', 'stage2.json']
  for (const path of ['package.json', 'src/core', 'node_modules/ws', 'tools/launcher-messages.json', 'tools/ServerLauncher/Cleanup.ps1',
    ...tools.map(name => 'tools/' + name + '.ts'), ...config.map(name => 'config/' + name)]) {
    await cp(join(root, path), join(app, path), { recursive: true })
  }
  const compiler = resolve(process.env.DLCR_PANORAMA_COMPILER ?? join(root, '.modlock/panorama-compiler/bin/Release/net10.0/PanoramaCompiler.dll'))
  const bootstrap = await readFile(process.env.DLCR_BOOTSTRAP_VPK ?? join(root, '.modlock/dw-bootstrap-9/bootstrap.vpk'))
  if (sha256(bootstrap) !== bootstrapSha256) throw new Error('Expected the verified Deadworks client bootstrap v9 VPK.')
  const assets = join(app, 'client-hud')
  const hud = join(assets, 'chaos_roll_ui')
  await mkdir(hud, { recursive: true })
  const helper = join(staging, 'compiler')
  dotnet('build', 'tools/ClientVData/ClientVData.csproj', '-c', 'Release', '-p:RestoreLockedMode=true', '-o', helper)
  // Only managed assemblies are needed for VPK/KV3. Do not ship the viewer's native renderers.
  await mkdir(join(assets, 'compiler'))
  for (const file of await readdir(helper)) {
    if (/\.(dll|json)$/.test(file)) await copyFile(join(helper, file), join(assets, 'compiler', file))
  }
  dotnet(compiler, 'compile-tree', '--input-root', join(root, 'src', 'client'), '--output-root', hud)
  const nativeStats = join(staging, 'chaos_roll_match_stats_native.js')
  const stats = await readFile(join(root, 'src/client/panorama/scripts/chaos_roll_match_stats.js'), 'utf8')
  await writeFile(nativeStats, '"use strict";\nglobalThis.ChaosRollNativeAbilities = true;\n' + stats)
  dotnet(compiler, 'compile', '--input', nativeStats, '--output', join(hud, 'panorama/scripts/chaos_roll_match_stats_native.vjs_c'))
  const resources = (await readdir(hud, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => relative(hud, join(entry.parentPath, entry.name))).sort()
  const hudHashes = await Promise.all(resources.map(async path => [path, sha256(await readFile(join(hud, path)))]))
  await writeFile(join(assets, 'bootstrap.vpk'), bootstrap)
  await writeFile(join(assets, 'build.txt'), sha256(JSON.stringify([bootstrapSha256, hudHashes])))
  await copyFile(process.execPath, join(app, 'node.exe'))
  const license = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`, { signal: AbortSignal.timeout(30000) })
  if (!license.ok) throw new Error('Missing Node.js license.')
  await writeFile(join(app, 'LICENSE-node.txt'), await license.text())
  for (const name of ['LICENSE.txt', 'ThirdPartyNotices.txt']) {
    await copyFile(join(dirname(process.env.DOTNET_HOST_PATH ?? join(process.env.ProgramFiles!, 'dotnet/dotnet.exe')), name),
      join(app, 'dotnet-' + name))
  }
  const vdata = process.env.DLCR_VDATA_DIR ?? join(root, 'data/base-' + launcherGameVersion)
  if (existsSync(vdata)) {
    for (const rules of [[], ['--team-balance']]) {
      const match = execFileSync(join(app, 'node.exe'), ['tools/prepare-match.ts', '--profile', 'match-stats', ...rules, '--game-version', launcherGameVersion,
        '--server-root', resolve(server), '--quiet'], { cwd: app, encoding: 'utf8', env: { ...process.env, DLCR_VDATA_DIR: resolve(vdata) } }).trim()
      dotnet(join(assets, 'compiler/ClientVData.dll'), join(server, 'game/citadel/pak01_dir.vpk'),
        join(match, 'session.json'), join(staging, rules.length ? 'balance-test.vpk' : 'prediction-test.vpk'))
    }
    await rm(join(app, 'data'), { recursive: true })
  }
  const plugins = ['6965', launcherGameVersion].map(version => {
    const plugin = `src/Deadworks/bin/${version}/net10.0/ChaosRoll.dll`
    dotnet('build', 'src/Deadworks/ChaosRoll.csproj', '-c', 'Release', '-p:DeadworksManagedDir=' + managed,
      '-p:ChaosRollGameVersion=' + version, '-o', dirname(plugin))
    return plugin
  })
  for (const plugin of plugins) {
    await mkdir(dirname(join(app, plugin)), { recursive: true })
    await copyFile(join(root, plugin), join(app, plugin))
  }
  execFileSync(join(process.env.SystemRoot!, 'System32/tar.exe'), ['-acf', zip, '-C', app, '.'])
  dotnet('publish', 'tools/ServerLauncher/ServerLauncher.csproj', '-c', 'Release', '-r', 'win-x64', '--self-contained',
    '-p:PublishSingleFile=true', '-p:PublishTrimmed=true', '-p:LauncherPayload=' + zip,
    '--artifacts-path', 'build/launcher', '-o', output)
  const exe = join(output, 'ChaosRollLauncher.exe')
  const help = execFileSync(exe, ['--help'], { encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: staging } })
  if (help.split(/\r?\n/, 1)[0] !== 'Chaos Roll v' + manifest.version) throw new Error('Launcher version mismatch')
  for (const mode of ['join', 'join-lan', 'host', 'local', 'lan']) {
    if (!help.includes('--mode ' + mode + ' ')) throw new Error('Missing launcher mode: ' + mode)
  }
  // Verify the actual embedded payload, including modules loaded only after hosting a match.
  const extracted = join(staging, 'ChaosRoll', 'launcher')
  const packaged = join(extracted, sha256(await readFile(zip)).slice(0, 20).toUpperCase())
  for (const path of [...tools.map(name => 'tools/' + name + '.ts'), ...config.map(name => 'config/' + name), 'tools/launcher-messages.json',
    ...plugins, 'client-hud/build.txt', 'client-hud/compiler/ClientVData.dll', ...resources.map(name => join('client-hud/chaos_roll_ui', name))]) {
    if (!(await readFile(join(packaged, path))).equals(await readFile(join(app, path))))
      throw new Error('Stale launcher payload: ' + path)
  }
  execFileSync(join(packaged, 'node.exe'), ['--input-type=module', '-e', "import './tools/relay/host.ts'"], { cwd: packaged })
  await writeFile(exe + '.sha256', sha256(await readFile(exe)) + '  ChaosRollLauncher.exe\n')
  const files = ['ChaosRollLauncher.exe', 'ChaosRollLauncher.exe.sha256']
  const archive = 'ChaosRoll-Windows-x64.zip'
  execFileSync(join(process.env.SystemRoot!, 'System32/tar.exe'), ['-acf', join(output, archive), '-C', output, ...files])
  for (const name of [...files, archive]) await copyFile(join(output, name), join(release, name))
  if (!outputDirectory) {
    const portable = join(root, 'build', 'portable')
    await mkdir(portable, { recursive: true })
    for (const name of files) await copyFile(join(release, name), join(portable, name))
    await copyFile(join(release, files[0]), join(root, 'build', files[0]))
  }
  console.log(join(release, files[0]))
  console.log(join(release, archive))
} finally {
  await rm(staging, { recursive: true, force: true, maxRetries: 3 })
}
