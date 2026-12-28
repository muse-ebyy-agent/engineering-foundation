// SPDX-License-Identifier: MPL-2.0
import type { Workspace } from '@eft/contracts'
import type { Snapshot } from '@eft/infrastructure'

/**
 * What the one page report adds to the audit: a script that cannot work, and a step or a setting
 * that was searched for and not found. In doubt nothing is noted. The audit does not carry these.
 */
export interface Note {
  readonly state: 'Broken' | 'Not found'
  /** Relative path of the project, or an empty string for the workspace. */
  readonly project: string
  readonly layer: 2 | 3
  readonly capability: string
  readonly text: string
  readonly files: readonly string[]
}

type Data = Record<string, unknown>
function data(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : {}
}
const within = (dir: string, name: string): string => (dir === '.' ? name : dir + '/' + name)
/** The directory itself and every one above it, nearest first. */
function upwards(dir: string): string[] {
  const parts = dir === '.' ? [] : dir.split('/')
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('/')).concat('.')
}
const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

// A binary and the packages that can provide it.
const providers: Record<string, readonly string[]> = {
  eslint: ['eslint'],
  biome: ['@biomejs/biome'],
  prettier: ['prettier'],
  jest: ['jest', 'jest-cli'],
  vitest: ['vitest'],
  mocha: ['mocha'],
  karma: ['karma'],
  tsc: ['typescript'],
  ng: ['@angular/cli'],
  nest: ['@nestjs/cli']
}
const capabilityOf: Record<string, string> = {
  lint: 'quality.lint',
  test: 'quality.unit-tests',
  build: 'verification.build',
  typecheck: 'quality.type-safety'
}

/** The commands of a shell line, each as its words, without leading assignments or runners. */
function commands(line: string): string[][] {
  return line
    .replace(/(^|\s)#[^\n]*/gu, '$1')
    .replace(/\\\r?\n/gu, ' ')
    .split(/&&|\|\||\$\(+|[;|&\n()`]/u)
    .map((part) => part.trim().split(/\s+/u))
    .map((words) => {
      while (words.length && /^(\w+=.*|cross-env|then|do|else|time)$/u.test(words[0]!)) words.shift()
      if (words[0] === 'npx') words.shift()
      else if (/^(pnpm|yarn)$/u.test(words[0] ?? '') && /^(exec|dlx)$/u.test(words[1] ?? ''))
        words.splice(0, 2)
      return words
    })
    .filter((words) => words.length && words[0])
}

/** True only when a lock file was read and it names none of these packages. */
function absentFromLock(snapshot: Snapshot, dir: string, packages: readonly string[]): boolean {
  for (const at of upwards(dir)) {
    const npm = snapshot.files.get(within(at, 'package-lock.json'))
    const pnpm = snapshot.files.get(within(at, 'pnpm-lock.yaml'))
    if (!npm && !pnpm) continue
    const keys = Object.keys(data((npm ?? pnpm)!['packages']))
    return (
      keys.length > 0 &&
      !packages.some((name) =>
        keys.some((key) =>
          npm
            ? key === 'node_modules/' + name || key.endsWith('/node_modules/' + name)
            : key.startsWith(name + '@') || key.startsWith('/' + name + '@')
        )
      )
    )
  }
  return false
}
function declared(snapshot: Snapshot, dir: string, packages: readonly string[]): boolean {
  return upwards(dir).some((at) => {
    const manifest = snapshot.files.get(within(at, 'package.json'))
    return (
      manifest !== undefined &&
      sections.some((section) => packages.some((name) => Object.hasOwn(data(manifest[section]), name)))
    )
  })
}

function broken(snapshot: Snapshot, dir: string): Note[] {
  const file = within(dir, 'package.json')
  const scripts = data(snapshot.files.get(file)?.['scripts'])
  const notes: Note[] = []
  for (const name of Object.keys(scripts).sort()) {
    const kind = /^(lint|test|build|typecheck)(:[\w-]+)?$/u.exec(name)?.[1]
    const script = scripts[name]
    if (!kind || typeof script !== 'string') continue
    for (const [binary] of commands(script)) {
      const packages = Object.hasOwn(providers, binary!) ? providers[binary!]! : undefined
      if (!packages || declared(snapshot, dir, packages) || !absentFromLock(snapshot, dir, packages)) continue
      notes.push({
        state: 'Broken',
        project: dir,
        layer: 2,
        capability: capabilityOf[kind]!,
        text: `"${name}" script calls ${binary}, which is not in package.json or the lock file`,
        files: [file]
      })
      break
    }
  }
  return notes
}

// Actions that prepare or publish. Anything else may run a check that cannot be seen from here.
const plain =
  /^(actions\/(checkout|setup-[\w-]+|cache|upload-artifact|download-artifact)|pnpm\/action-setup|android-actions\/setup-android|softprops\/action-gh-release|docker\/(login|setup-buildx|setup-qemu|build-push|metadata)-action)@/u
const linters = /^(eslint|biome|oxlint|tslint|standard|xo)$/u
const testers = /^(jest|vitest|karma|mocha|ava|playwright|cypress)$/u
const hiding =
  /^(bash|sh|zsh|make|just|task|turbo|nx|lerna|concurrently|run-s|run-p|npm-run-all|wireit|gulp|grunt|docker|docker-compose|node|tsx|ts-node|python3?|source|\.|eval|xargs)$/u

interface Seen {
  lint: boolean
  test: boolean
  hidden: boolean
}
/** Follows package scripts, from every manifest, as far as the files allow. */
function follow(line: string, scripts: Map<string, string[]>, seen: Seen, visited: Set<string>): void {
  for (const words of commands(line)) {
    // A path through a variable is known by its last part; a command that is only a variable is not.
    const written = words[0]!.replace(/["']/gu, '')
    const first = written.startsWith('./') ? written : written.slice(written.lastIndexOf('/') + 1)
    const second = words[1] ?? ''
    if (words.some((word) => linters.test(word)) || /^(ng|nx|next) lint$/u.test(first + ' ' + second))
      seen.lint = true
    if (
      words.some((word) => testers.test(word)) ||
      /^(ng|nx|node) (test|--test)$/u.test(first + ' ' + second)
    )
      seen.test = true
    if (/^(npm|pnpm|yarn)$/u.test(first)) {
      if (/^(ci|install|i|add|audit|publish|--version|-v|config|cache)$/u.test(second)) continue
      const called = words.slice(1).find((word) => scripts.has(word))
      const asked = second === 'run' ? (words[2] ?? '') : second
      if (/lint/u.test(asked)) seen.lint = true
      if (/test|spec|e2e/u.test(asked)) seen.test = true
      if (!called) seen.hidden = true
      else if (!visited.has(called)) {
        visited.add(called)
        for (const text of scripts.get(called)!) follow(text, scripts, seen, visited)
      }
    } else if (/gradlew?$/u.test(first)) {
      if (words.slice(1).some((word) => /lint|test|check|build/iu.test(word))) seen.hidden = true
    } else if (hiding.test(first) || first.startsWith('./') || first.includes('$')) seen.hidden = true
  }
}

function ciNotes(snapshot: Snapshot): Note[] {
  const scripts = new Map<string, string[]>()
  for (const [path, manifest] of snapshot.files)
    if (path === 'package.json' || path.endsWith('/package.json'))
      for (const [name, text] of Object.entries(data(manifest['scripts'])))
        if (typeof text === 'string') scripts.set(name, [...(scripts.get(name) ?? []), text])
  const gates: string[] = []
  const seen: Seen = { lint: false, test: false, hidden: false }
  const visited = new Set<string>()
  for (const [path, document] of snapshot.files) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path)) continue
    const on = document['on']
    const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(data(on))
    // A push filtered to tags alone publishes; it does not gate a change.
    const push = data(data(on)['push'])
    const tagsOnly = push['tags'] !== undefined && push['branches'] === undefined && !push['branches-ignore']
    const gating = triggers.some(
      (t) => t === 'pull_request' || t === 'pull_request_target' || (t === 'push' && !tagsOnly)
    )
    if (!gating) continue
    gates.push(path)
    for (const job of Object.values(data(document['jobs'])).map(data)) {
      if (job['uses'] !== undefined) seen.hidden = true
      for (const step of (Array.isArray(job['steps']) ? job['steps'] : []).map(data)) {
        const used = step['uses']
        if (typeof used === 'string') {
          if (/lint/iu.test(used)) seen.lint = true
          if (/test|cypress|playwright/iu.test(used)) seen.test = true
          if (!plain.test(used)) seen.hidden = true
        }
        if (typeof step['run'] === 'string') follow(step['run'], scripts, seen, visited)
      }
    }
  }
  const note = (text: string, capability: string, files: string[]): Note => ({
    state: 'Not found',
    project: '',
    layer: 3,
    capability,
    text,
    files
  })
  if (!gates.length)
    return [note('workflow on push or pull request', 'verification.ci', ['.github/workflows'])]
  if (seen.hidden) return []
  gates.sort()
  return [
    ...(seen.lint ? [] : [note('lint step in CI', 'verification.ci', gates)]),
    ...(seen.test ? [] : [note('test step in CI', 'verification.ci', gates)])
  ]
}

function coverageNotes(snapshot: Snapshot, dir: string): Note[] {
  const file = within(dir, 'package.json')
  const manifest = snapshot.files.get(file)
  const runners = ['jest', 'vitest', 'karma']
  if (!manifest || !runners.some((r) => sections.some((s) => Object.hasOwn(data(manifest[s]), r)))) return []
  const places = new Set([dir, '.'])
  const config =
    /^((jest|vitest|vite)\.(config|workspace)[\w.-]*|karma[\w.-]*\.conf\.[cm]?[jt]s|\.nycrc(\.json)?|\.c8rc(\.json)?|angular\.json|project\.json)$/u
  const looked = new Map<string, string>()
  for (const at of places) {
    const own = snapshot.files.get(within(at, 'package.json'))
    if (own)
      looked.set(
        within(at, 'package.json'),
        JSON.stringify([own['jest'], own['c8'], own['nyc'], own['scripts']])
      )
  }
  const read = (path: string): boolean => {
    const cut = path.lastIndexOf('/')
    return places.has(cut < 0 ? '.' : path.slice(0, cut)) && config.test(path.slice(cut + 1))
  }
  for (const [path, text] of snapshot.texts) if (read(path)) looked.set(path, text)
  for (const [path, document] of snapshot.files) if (read(path)) looked.set(path, JSON.stringify(document))
  const all = [...looked.values()].join('\n')
  // A threshold, or a setting that could bring one from a file that was not read.
  if (
    /threshold|check-coverage|\bcheck\s*:|preset|extends|mergeConfig|\.\.\.[\w(]|(require\(|from\s+)\s*['"]\.|--config[=\s"]/iu.test(
      all
    )
  )
    return []
  // An Angular project has angular.json; it is only worth naming when it mentions coverage.
  const files = [...looked.keys()].filter(
    (p) => !/(angular|project)\.json$/u.test(p) || /coverage/iu.test(looked.get(p)!)
  )
  return [
    {
      state: 'Not found',
      project: dir,
      layer: 2,
      capability: 'quality.test-coverage',
      text: 'coverage threshold',
      files: files.sort()
    }
  ]
}

export function notes(snapshot: Snapshot, workspace: Workspace): Note[] {
  // With anything left unread, a claim of absence or of breakage is not safe.
  const probesOnly = [...snapshot.blocked].every((path) => path.split('/').includes('node_modules'))
  if ([...snapshot.issues].some((c) => !c.startsWith('invalid-key:') && !(c === 'unsafe-path' && probesOnly)))
    return []
  const dirs = workspace.projects.map((p) => p.relativePath as string)
  if (!dirs.includes('.')) dirs.unshift('.')
  const javascript = dirs.filter((dir) => snapshot.files.has(within(dir, 'package.json')))
  if (!javascript.length) return []
  return [
    ...javascript.flatMap((dir) => [...broken(snapshot, dir), ...coverageNotes(snapshot, dir)]),
    ...ciNotes(snapshot)
  ]
}
