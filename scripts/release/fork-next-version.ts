import { execFileSync } from 'node:child_process'
import { readUpstreamManifest, root } from './fork.ts'

const FORK_TAG = /^refs\/tags\/v.+-fork\.(\d+)$/

const refs = execFileSync('git', ['ls-remote', '--tags', '--refs', 'origin', 'refs/tags/v*-fork.*'], {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
})
const numbers = refs.split('\n').flatMap((line) => {
  const n = FORK_TAG.exec(line.split('\t')[1] ?? '')?.[1]
  return n === undefined ? [] : [Number(n)]
})

console.log(`${readUpstreamManifest().version}-fork.${Math.max(0, ...numbers) + 1}`)
