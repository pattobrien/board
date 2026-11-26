import { readFileSync } from 'node:fs'
import path from 'node:path'

export const FORK_NAME = '@pattobrien/board'
export const REGISTRY = 'https://npm.pkg.github.com'
export const REPOSITORY = 'https://github.com/pattobrien/board.git'

export const root = path.resolve(import.meta.dirname, '../..')
export const packageDir = 'packages/board'
export const manifestPath = path.join(root, packageDir, 'package.json')

export type Manifest = Readonly<Record<string, unknown>>

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export const readUpstreamManifest = () => {
  const text = readFileSync(manifestPath, 'utf8')
  const manifest: unknown = JSON.parse(text)
  if (!isRecord(manifest) || typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
    throw new Error(`${manifestPath} has no name and version`)
  }
  return { text, manifest, name: manifest.name, version: manifest.version }
}
