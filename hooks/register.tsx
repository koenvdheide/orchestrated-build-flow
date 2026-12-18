import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginState, Register } from 'claude-code'

import type { Checkpoint } from '../types'
import { ABSOLUTE, CHECKPOINTS, GATED, MODE, READY_LINE, UPSTREAM, convergenceRefusal, describe, drift, section, sha256, snapshot, stopNote } from './receipts'
import type { Approval, BuildRun, Receipt, ReviewerRun, Validity } from './receipts'

// Everything that calls the engine lives in this file: the mod loader follows `$` only into
// functions declared here, never across an import. receipts.ts holds the pure parts.

type Engine = EngineInterface
type Checkout = { top: string; key: string }
type Answer = { result: string } | { deny: string }

const T = <N extends string>(name: N) => `mcp__orchestrated-build-flow__${name}` as const
const REVIEW_START = 'mcp__third-party-reviewers__review_start'
const ORCHESTRATOR = 'orchestrated-build-flow:orchestrated-build-flow'
const DIFF = ['--binary', '--no-textconv', '--no-ext-diff']

const armed = atom({ plugin: 'orchestrated-build-flow', key: 'armed' } as const, false)
const rounds = atom({ plugin: 'orchestrated-build-flow', key: 'rounds' } as const, {})
const reviewerRuns = { plugin: 'third-party-reviewers', key: 'runs' } as const

// One build tool or gate check at a time in this session, so a receipt is never written or
// trusted while a parallel call is withdrawing it.
let busy = false
// Moves on every session end; a change begun in an earlier conversation is dropped.
let generation = 0

// Each conversation's armed flag and rounds are also kept in the store, since `$.state` does
// not outlive the process; a resumed conversation finds them there. Under two keys, so neither
// write reads the other value: `armed` is stored only once it is on, and rounds change only in
// build_review, one call at a time.
const armedKey = (sessionId: string) => `armed:${sessionId}`
const roundsKey = (sessionId: string) => `rounds:${sessionId}`
// Half the store's 4 MiB, so the checkouts' runs have room.
const STORE_BUDGET = 2 * 1024 * 1024

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

// A failed write costs only the resume, so the call goes on.
async function keep($: Engine, key: string, value: object): Promise<void> {
  await $.store
    .set(key, { ...value, savedAt: await $.clock.now() })
    .catch((err: unknown) => $.ui.toast(`Could not save the build state for resuming this conversation: ${message(err)}`))
}

// Drops the runs of linked worktrees git has removed, and the least recently saved
// conversations past the budget, both keys together, so none comes back with rounds but
// unarmed; the current one stays.
async function prune($: Engine): Promise<void> {
  const current = await $.session.id()
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value ?? null)).length
  const found = (path: string) => $.fs.exists(path).catch(() => null)
  const others = new Map<string, { savedAt: number; size: number }>()
  let size = 0
  for (const key of await $.store.keys()) {
    // A linked worktree's git dir is <repository>/worktrees/<name>. It counts as removed only
    // while the repository is there, so a drive that is not mounted loses no runs.
    const [, dir = '', repo = ''] = /^run:((.*)\/worktrees\/[^/]+)$/.exec(key) ?? []
    if (repo && (await found(repo)) === true && (await found(dir)) === false) await $.store.delete(key)
    const id = /^(?:armed|rounds):(.*)$/.exec(key)?.[1]
    if (id === undefined) continue
    const saved = (await $.store.get(key)) as { savedAt: number }
    if (id === current) {
      size += bytes(saved)
      continue
    }
    const c = others.get(id) ?? { savedAt: 0, size: 0 }
    others.set(id, { savedAt: Math.max(c.savedAt, saved.savedAt), size: c.size + bytes(saved) })
  }
  for (const [id, c] of [...others].sort(([, a], [, b]) => b.savedAt - a.savedAt)) {
    size += c.size
    if (size > STORE_BUDGET) {
      await $.store.delete(armedKey(id))
      await $.store.delete(roundsKey(id))
    }
  }
}

// `gen` is the generation the calling hook began in: a call that outlives its conversation
// arms nothing, on update's retries too.
async function arm($: Engine, gen = generation): Promise<void> {
  const id = await $.session.id()
  await update($, armed, current => (gen === generation ? true : current))
  if (gen === generation) await keep($, armedKey(id), {})
}

async function exclusive(fn: () => Promise<Answer>): Promise<Answer> {
  if (busy) return { deny: 'Another build tool is running; try again when it returns.' }
  busy = true
  try {
    return await fn()
  } catch (err) {
    return { deny: message(err) }
  } finally {
    busy = false
  }
}

async function git($: Engine, cwd: string, args: string[]): Promise<string> {
  const r = await $.process.run(['git', ...args], { cwd })
  if (r.isStdoutTruncated) throw new Error(`git ${args[0]} printed more than 4 MiB`)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`)
  return r.stdout
}

// The checkout at `dir`, by default the one the session works in: cwd follows a Bash `cd`, the
// session root does not. Keyed by its git dir, so each worktree has its own run; a main
// checkout's git dir is the repository's, the key runs had when one repository shared one run.
async function checkout($: Engine, dir?: string): Promise<Checkout> {
  const cwd = dir ?? (await $.session.cwd())
  const top = (await git($, cwd, ['rev-parse', '--show-toplevel'])).trim()
  const key = (await git($, cwd, ['rev-parse', '--path-format=absolute', '--git-dir'])).trim()
  if (!ABSOLUTE.test(key)) throw new Error('git 2.31 or later is required')
  return { top, key }
}

const storeKey = (c: Checkout) => `run:${c.key}`
const noRun = (c: Checkout) => `No build run in ${c.top}; call build_start first, with from naming the checkout that holds the receipts if they were written in another worktree.`

async function loadRun($: Engine, c: Checkout): Promise<BuildRun | null> {
  return ((await $.store.get(storeKey(c))) as BuildRun | undefined) ?? null
}

// Writes the checkout's run only while it is still the run this call began with.
async function save($: Engine, c: Checkout, id: string, change: (run: BuildRun) => BuildRun): Promise<void> {
  const current = await loadRun($, c)
  if (current?.id !== id) throw new Error('The build run was restarted while this call ran; nothing was written.')
  await $.store.set(storeKey(c), change(current))
}

async function liveRuns($: Engine): Promise<readonly ReviewerRun[]> {
  return (await read($, reviewerRuns)) ?? []
}

const need = (value: string | null, what: string): string => {
  if (value === null) throw new Error(`${what} is missing`)
  return value
}

async function documentOf($: Engine, path: string): Promise<string> {
  return section(path, await $.fs.read(path))
}

async function surface($: Engine, top: string, base: string): Promise<string> {
  const parts = [
    // Names the checkout, so a round sent from one worktree cannot certify another with equal changes.
    section('checkout', top),
    section('git rev-parse HEAD', await git($, top, ['rev-parse', 'HEAD'])),
    section(`git log ${base}..HEAD`, await git($, top, ['log', '--format=%H %s', `${base}..HEAD`])),
    section(`git diff --cached ${base}`, await git($, top, ['diff', '--cached', ...DIFF, '--ignore-submodules=none', base])),
    section('git diff', await git($, top, ['diff', ...DIFF, '--ignore-submodules=none'])),
  ]
  const untracked = (await git($, top, ['ls-files', '-o', '--exclude-standard', '-z'])).split('\0').filter(p => p !== '')
  for (const path of untracked) {
    const r = await $.process.run(['git', 'diff', '--no-index', ...DIFF, '--', '/dev/null', path], { cwd: top })
    if (r.isStdoutTruncated) throw new Error(`the patch for untracked ${path} is more than 4 MiB`)
    // Exit 1 means "differs"; with no patch, git could not diff it (an untracked nested repository).
    if (r.exitCode !== 1 || r.stdout === '') {
      const why = r.stderr.trim()
      throw new Error(`cannot diff untracked ${path}${why ? `: ${why}` : ''}; add it to .gitignore or make it a submodule`)
    }
    parts.push(section(`untracked ${path}`, r.stdout))
  }
  return parts.join('')
}

// The material a checkpoint's review is sent; its fingerprint is this text's hash.
async function material($: Engine, c: Checkout, run: BuildRun, checkpoint: Checkpoint, artifact: string | null): Promise<string> {
  if (checkpoint === 'spec') return documentOf($, need(artifact, 'the spec path'))
  const up = checkpoint === 'plan' ? 'spec' : 'plan'
  const upstream = need(run.receipts[up]?.artifact ?? null, `the ${up} receipt's document`)
  if (checkpoint === 'plan') return (await documentOf($, need(artifact, 'the plan path'))) + (await documentOf($, upstream))
  return (await documentOf($, upstream)) + (await surface($, c.top, run.base))
}

async function validity($: Engine, c: Checkout, run: BuildRun, checkpoint: Checkpoint, live: readonly ReviewerRun[]): Promise<Validity> {
  const receipt = run.receipts[checkpoint]
  if (!receipt) return { state: 'missing' }
  const up = UPSTREAM[checkpoint]
  if (up !== null) {
    const u = await validity($, c, run, up, live)
    if (u.state !== 'valid') return { state: 'stale', reason: `the ${up} receipt is ${describe(u)}` }
  }
  if (receipt.dir !== null && receipt.dir !== c.top) return { state: 'stale', reason: `it was written in ${receipt.dir}` }
  if ((await sha256(await material($, c, run, checkpoint, receipt.artifact))) !== receipt.fingerprint) {
    return { state: 'stale', reason: 'what it certifies changed after it was written' }
  }
  const changed = drift(receipt.findings, live)
  return changed ? { state: 'stale', reason: changed } : { state: 'valid' }
}

async function checked($: Engine, c: Checkout, run: BuildRun, checkpoint: Checkpoint, live: readonly ReviewerRun[]): Promise<Validity> {
  return validity($, c, run, checkpoint, live).catch((err: unknown): Validity => ({ state: 'unverifiable', reason: message(err) }))
}

// The stop note for a hand-off whose receipt does not hold, or null when it holds.
async function gateNote($: Engine, cp: Checkpoint): Promise<string | null> {
  if (busy) return stopNote(cp, { state: 'unverifiable', reason: 'a build tool is running' }, 'this session')
  busy = true
  let where = 'this session'
  try {
    const c = await checkout($)
    where = c.top
    const run = await loadRun($, c)
    const v: Validity = run ? await validity($, c, run, cp, await liveRuns($)) : { state: 'missing' }
    return v.state === 'valid' ? null : stopNote(cp, v, where)
  } catch (err) {
    return stopNote(cp, { state: 'unverifiable', reason: message(err) }, where)
  } finally {
    busy = false
  }
}

async function registerTools($: Engine): Promise<void> {
  await $.tool.register({
    name: 'build_start',
    description: "Start or restart this checkout's orchestrated build run: resolves base to a commit and drops earlier receipts, or with from carries over another checkout's spec and plan receipts. Follow the orchestrated-build-flow skill.",
    inputSchema: {
      type: 'object',
      required: ['base'],
      properties: {
        base: { type: 'string', description: 'the branch or commit the change is measured against' },
        from: { type: 'string', description: "absolute path of the checkout whose spec and plan receipts the run carries over, for a worktree created after they were written" },
      },
    },
  })
  await $.tool.register({
    name: 'build_review',
    description: "Run one Codex checkpoint round through third-party-reviewers, record it, and return the run as review_start does. Sends exactly the material the receipt will certify. Read review_results once the review ends (on third-party-reviewers' message, or at once if the run came back settled), before recording findings or calling build_receipt. Follow the orchestrated-build-flow skill.",
    inputSchema: {
      type: 'object',
      required: ['checkpoint', 'question', 'instructions'],
      properties: {
        checkpoint: { enum: ['spec', 'plan', 'diff'] },
        artifact: { type: 'string', description: 'the spec or plan file, absolute; not for diff' },
        question: { type: 'string' },
        instructions: { type: 'string', description: "the codex skill's mode instructions, plus the Previously identified findings block from round 2 on" },
        files: { type: 'array', items: { type: 'string' }, description: 'absolute paths for context; not certified' },
      },
    },
  })
  await $.tool.register({
    name: 'build_receipt',
    description: "Write a checkpoint's receipt once its rounds have converged and nothing changed since the last was sent; refuses with the reason otherwise. With userApproved: true, the receipt is written on the user's explicit approval given in chat even when the rounds have not converged (or there are none), and build_status reports it as user-approved.",
    inputSchema: {
      type: 'object',
      required: ['checkpoint'],
      properties: {
        checkpoint: { enum: ['spec', 'plan', 'diff'] },
        userApproved: { type: 'boolean', description: "true once the user explicitly approved this checkpoint in chat; required for spec. Rounds that converged on this document, unchanged since, still back the receipt; otherwise it is user-approved, and the result says why" },
        artifact: { type: 'string', description: 'the spec or plan file, absolute; names the document a user approval certifies, and is required when no round in this session reviewed it; not for diff' },
      },
    },
  })
  await $.tool.register({
    name: 'build_status',
    description: "This checkout's build run: each checkpoint receipt valid, stale, missing or unverifiable, whether each receipt present is backed by converged reviews or by the user's approval, and this session's review rounds.",
    inputSchema: { type: 'object', properties: {} },
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await registerTools($)
    await prune($)
    return started
  })

  // Raised for `--resume` and `--continue` (ahead of `session.start`) and for an in-process
  // /resume, which raises no `session.start`.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'resume') {
      const wasArmed = (await $.store.get(armedKey(e.session_id))) !== undefined
      const saved = (await $.store.get(roundsKey(e.session_id))) as { rounds: PluginState['orchestrated-build-flow']['rounds'] } | undefined
      await update($, armed, () => wasArmed)
      await update($, rounds, () => saved?.rounds ?? {})
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    generation += 1
    await update($, armed, () => false)
    await update($, rounds, () => ({}))
    return next(e)
  })

  on('skill.prompt', async ($, e, next) => {
    // `skill.prompt` carries the plugin-qualified name.
    if (e.skill === ORCHESTRATOR) {
      await arm($)
      return next(e)
    }
    // Own keys only: `constructor` and its kin are inherited, never gated.
    const cp = Object.hasOwn(GATED, e.skill) ? GATED[e.skill] : undefined
    if (cp === undefined || !(await read($, armed))) return next(e)
    const note = await gateNote($, cp)
    if (note === null) return next(e)
    const loaded = await next(e)
    return { text: `${note}\n\n${loaded.text}` }
  })

  on('tool.call', { tool: T('build_start') }, async ($, e) =>
    exclusive(async () => {
      await arm($)
      const { base, from } = e as unknown as { base: string; from?: string }
      const c = await checkout($)
      const commit = await git($, c.top, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).catch(() => {
        throw new Error(`${base} does not name a commit`)
      })
      // Only the documents' receipts carry over: a diff receipt certifies its own checkout.
      const f = from === undefined ? null : await checkout($, from)
      const source = f && (await loadRun($, f))
      if (f && !source) throw new Error(`No build run in ${f.top} to start from.`)
      const receipts = source ? { spec: source.receipts.spec, plan: source.receipts.plan } : {}
      const run: BuildRun = { id: crypto.randomUUID(), base: commit.trim(), receipts }
      await $.store.set(storeKey(c), run)
      return { result: JSON.stringify({ checkout: c.top, base: run.base, from: f?.top }) }
    }),
  )

  on('tool.call', { tool: T('build_review') }, async ($, e) =>
    exclusive(async () => {
      const gen = generation
      const sessionId = await $.session.id()
      await arm($, gen)
      const input = e as unknown as { checkpoint: Checkpoint; artifact?: string; question: string; instructions: string; files?: string[] }
      const cp = input.checkpoint
      const c = await checkout($)
      const run = await loadRun($, c)
      if (!run) throw new Error(noRun(c))
      const up = UPSTREAM[cp]
      if (up !== null) {
        const u = await checked($, c, run, up, await liveRuns($))
        if (u.state !== 'valid') throw new Error(`The ${up} receipt is ${describe(u)}; checkpoint ${cp} reviews against it. If the user approved or skipped ${up}, record that with build_receipt userApproved: true.`)
      }
      const artifact = cp === 'diff' ? null : input.artifact ?? null
      if (cp !== 'diff' && (artifact === null || !ABSOLUTE.test(artifact))) throw new Error(`build_review for ${cp} needs artifact, the ${cp} file's absolute path.`)
      const text = await material($, c, run, cp, artifact)
      const fingerprint = await sha256(text)
      if (gen !== generation) throw new Error('The conversation changed, so the round was not sent.')
      // Withdraw the receipt this round may overturn before the reviewer starts.
      if (run.receipts[cp]) await save($, c, run.id, r => ({ ...r, receipts: { ...r.receipts, [cp]: undefined } }))
      // Codex runs in the session's directory, which may be a subdirectory; the diffs are relative to the top level.
      const paths = cp === 'diff' ? `\n\nPaths in the diffs are relative to ${c.top}; give each finding's file as an absolute path.` : ''
      const started = await $.tool.call({
        tool: REVIEW_START,
        reviewer: 'codex',
        mode: MODE[cp],
        question: input.question,
        instructions: `${input.instructions}${paths}\n\n${READY_LINE}`,
        artifact: { text, files: input.files ?? [] },
      })
      if ('deny' in started && started.deny !== undefined) throw new Error(`review_start refused: ${started.deny}`)
      const { id } = JSON.parse(String(started.result)) as { id: string }
      if ((await loadRun($, c))?.id !== run.id) throw new Error('The build run was restarted while this review ran; its round is not recorded.')
      const live = await liveRuns($)
      const updated = await update($, rounds, all => {
        if (gen !== generation) return all
        const prior = all[cp]
        // Earlier rounds whose reviews third-party-reviewers no longer holds could never be
        // checked again, so the history starts over.
        const kept = prior?.build === run.id && prior.reviews.every(r => live.some(x => x.id === r))
        const reviews = kept ? [...prior.reviews, id] : [id]
        return { ...all, [cp]: { build: run.id, reviews, artifact, fingerprint } }
      })
      if (gen === generation) await keep($, roundsKey(sessionId), { rounds: updated })
      return { result: String(started.result) }
    }),
  )

  on('tool.call', { tool: T('build_receipt') }, async ($, e) =>
    exclusive(async () => {
      await arm($)
      const { checkpoint: cp, userApproved, artifact: given } = e as unknown as { checkpoint: Checkpoint; userApproved?: boolean; artifact?: string }
      if (cp === 'spec' && userApproved !== true) throw new Error('A spec receipt needs userApproved: true, after the user approved the spec.')
      const c = await checkout($)
      const run = await loadRun($, c)
      if (!run) throw new Error(noRun(c))
      const all = (await read($, rounds))[cp]
      const r = all?.build === run.id ? all : undefined
      const live = await liveRuns($)
      const up = UPSTREAM[cp]
      if (up !== null) {
        const u = await checked($, c, run, up, live)
        if (u.state !== 'valid') throw new Error(`The ${up} receipt is ${describe(u)}. If the user approved or skipped ${up}, record that with build_receipt userApproved: true.`)
      }
      const ask = 'Ask the user whether to approve it as it stands; only on their explicit yes in chat, call build_receipt with userApproved: true.'
      if (!r && userApproved !== true) throw new Error(`Checkpoint ${cp} has no rounds in this session for this build run. ${ask}`)
      // The document this receipt certifies: the one named, else the one the rounds reviewed.
      const artifact = cp === 'diff' ? null : given ?? r?.artifact ?? null
      if (cp !== 'diff' && (artifact === null || !ABSOLUTE.test(artifact))) throw new Error(`build_receipt for ${cp} needs artifact, the ${cp} file's absolute path.`)
      const fingerprint = await sha256(await material($, c, run, cp, artifact))
      // Why converged rounds cannot back this receipt, or null when they can.
      const notConverged = r && convergenceRefusal(live, r.reviews)
      const refusal = !r
        ? `Checkpoint ${cp} has no rounds in this session for this build run.`
        : r.artifact !== artifact
          ? `The rounds reviewed ${r.artifact}, not ${artifact}.`
          : notConverged
            ? `Not converged: ${notConverged}.`
            : fingerprint !== r.fingerprint
              ? 'What this checkpoint certifies changed after its last round was sent; start another round.'
              : null
      if (refusal !== null && userApproved !== true) throw new Error(`${refusal} ${ask}`)
      const approval: Approval = refusal === null ? 'review' : 'user'
      const findings = refusal === null ? snapshot((r?.reviews ?? []).flatMap(id => live.filter(x => x.id === id))) : []
      const receipt: Receipt = { artifact, dir: cp === 'diff' ? c.top : null, fingerprint, findings, approval }
      await save($, c, run.id, b => ({ ...b, receipts: { ...b.receipts, [cp]: receipt } }))
      return { result: JSON.stringify({ checkpoint: cp, receipt: 'written', approval, artifact, ...(refusal === null ? {} : { because: refusal }) }) }
    }),
  )

  on('tool.call', { tool: T('build_status') }, async $ => {
    try {
      await arm($)
      const c = await checkout($)
      const run = await loadRun($, c)
      if (!run) return { result: JSON.stringify({ checkout: c.top, run: null }) }
      const live = await liveRuns($)
      const receipts: Record<string, string> = {}
      for (const cp of CHECKPOINTS) receipts[cp] = describe(await checked($, c, run, cp, live))
      const approvals = Object.fromEntries(CHECKPOINTS.flatMap(cp => (run.receipts[cp] ? [[cp, run.receipts[cp].approval ?? 'review']] : [])))
      const all = await read($, rounds)
      const inSession = Object.fromEntries(CHECKPOINTS.flatMap(cp => {
        const r = all[cp]
        // Rounds of a checkpoint whose receipt holds stay in state; only open checkpoints are reported.
        return r && r.build === run.id && receipts[cp] !== 'valid' ? [[cp, r.reviews]] : []
      }))
      return { result: JSON.stringify({ checkout: c.top, base: run.base, receipts, approvals, rounds: inSession }) }
    } catch (err) {
      return { deny: message(err) }
    }
  })
}
