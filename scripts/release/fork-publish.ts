import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { FORK_NAME, REGISTRY, REPOSITORY, isRecord, manifestPath, packageDir, readUpstreamManifest, root, type Manifest } from './fork.ts'

const INSPECTOR_PAGE = 'dist/inspect/app.js'

const forkManifest = (manifest: Manifest, version: string): Manifest => ({
  ...manifest,
  name: FORK_NAME,
  version,
  repository: { type: 'git', url: REPOSITORY, directory: packageDir },
  publishConfig: { ...(isRecord(manifest.publishConfig) ? manifest.publishConfig : {}), registry: REGISTRY },
})

const packWithManifest = (manifest: Manifest, original: string, tarball: string) => {
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  try {
    execFileSync('pnpm', ['pack', '--out', tarball], { cwd: path.join(root, packageDir), stdio: ['ignore', 'inherit', 'inherit'] })
  } finally {
    writeFileSync(manifestPath, original)
  }
}

const targets = (value: unknown): ReadonlyArray<string> => (typeof value === 'string' ? [value] : isRecord(value) ? Object.values(value).flatMap(targets) : [])

const inspectTarball = (tarball: string) => {
  const files = new Set(execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).split('\n').filter(Boolean))
  const manifest: unknown = JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
  if (!isRecord(manifest)) throw new Error(`${tarball} has no package.json object`)
  const missing = [...targets(manifest.bin), ...targets(manifest.exports), INSPECTOR_PAGE].filter((target) => !files.has(path.posix.join('package', target)))
  return { spec: `${String(manifest.name)}@${String(manifest.version)}`, files, missing }
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'dry-run': { type: 'boolean', default: false } } })
const [version] = positionals
const upstream = readUpstreamManifest()
if (version === undefined || /^(.+)-fork\.\d+$/.exec(version)?.[1] !== upstream.version) {
  throw new Error(`${version} is not ${upstream.version}-fork.N`)
}

const spec = `${FORK_NAME}@${version}`
const destination = path.join(root, 'release-packages')
const tarball = path.join(destination, `board-${version}.tgz`)
rmSync(destination, { recursive: true, force: true })
mkdirSync(destination, { recursive: true })
packWithManifest(forkManifest(upstream.manifest, version), upstream.text, tarball)

const packed = inspectTarball(tarball)
if (packed.spec !== spec) throw new Error(`${tarball} holds ${packed.spec}, not ${spec}`)
if (packed.missing.length > 0) throw new Error(`${tarball} is missing ${packed.missing.join(', ')}`)
console.log(`${upstream.name}@${upstream.version} -> ${spec} (${packed.files.size} files)`)

execFileSync('pnpm', ['publish', tarball, '--tag', 'latest', '--no-git-checks', ...(values['dry-run'] ? ['--dry-run'] : [])], { stdio: 'inherit' })
console.log(values['dry-run'] ? `${spec} packed at ${tarball}, nothing published` : `${spec} published`)
