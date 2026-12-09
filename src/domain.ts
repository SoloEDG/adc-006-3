export type Decision = 'accepted' | 'rejected' | 'bonus'

export type TokenEvent = {
  id: number
  round: number
  position: number
  text: string
  source: 'draft' | 'verifier'
  decision: Decision
  pageId: string
}

export type CachePage = {
  id: string
  slots: Array<TokenEvent | null>
  used: number
  refs: number
  state: 'active' | 'free'
}

export type RoundRecord = {
  id: number
  proposed: number
  accepted: number
  rejected: number
  committed: number
  rolledBack: number
  elapsedMs: number
  cacheBytes: number
  /** True intra-round peak while draft candidates were staged (before rollback). */
  peakActivePages?: number
  peakCacheBytes?: number
}

export type LabState = {
  draftLength: number
  pageSize: number
  tokens: TokenEvent[]
  pages: CachePage[]
  records: RoundRecord[]
  nextEventId: number
  nextPageId: number
}

export const PAGE_BYTES = 4096
const ACCEPTANCE_PATTERN = [true, true, false, true, true, true, true, false, true, true, true, false]
const DRAFT_WORDS = ['the', 'model', 'cache', 'keeps', 'state', 'aligned', 'while', 'tokens', 'move', 'forward', 'through', 'pages']
const TARGET_WORDS = ['the', 'model', 'runtime', 'keeps', 'context', 'aligned', 'while', 'buffer', 'move', 'ahead', 'through', 'sequence']

export function createInitialState(draftLength = 4, pageSize = 4): LabState {
  return { draftLength, pageSize, tokens: [], pages: [], records: [], nextEventId: 1, nextPageId: 1 }
}

function tokenWord(position: number, accepted: boolean): string {
  const words = accepted ? DRAFT_WORDS : TARGET_WORDS
  return words[position % words.length]
}

/** Deterministic verifier judgement for the token at a global committed position. */
export function isAcceptanceMatch(position: number): boolean {
  return ACCEPTANCE_PATTERN[((position % ACCEPTANCE_PATTERN.length) + ACCEPTANCE_PATTERN.length) % ACCEPTANCE_PATTERN.length]
}

/** Offset (0-based within a draft round) of the first rejected candidate, or -1. */
export function findFirstMismatchOffset(startLength: number, draftLength: number): number {
  for (let offset = 0; offset < draftLength; offset += 1) {
    if (!isAcceptanceMatch(startLength + offset)) return offset
  }
  return -1
}

function hasDraftPage(pages: CachePage[], pageSize: number): CachePage | undefined {
  return pages.find((page) => page.state === 'active' && page.used < pageSize)
}

function acquirePage(state: LabState): CachePage {
  const freePage = state.pages.find((page) => page.state === 'free')
  if (freePage) {
    freePage.slots = Array.from({ length: state.pageSize }, () => null)
    freePage.used = 0
    freePage.refs = 1
    freePage.state = 'active'
    return freePage
  }
  const page: CachePage = {
    id: 'P' + String(state.nextPageId).padStart(2, '0'),
    slots: Array.from({ length: state.pageSize }, () => null),
    used: 0,
    refs: 1,
    state: 'active',
  }
  state.nextPageId += 1
  state.pages.push(page)
  return page
}

function appendToken(state: LabState, token: Omit<TokenEvent, 'id' | 'pageId'>): TokenEvent {
  const page = hasDraftPage(state.pages, state.pageSize) ?? acquirePage(state)
  const event = { ...token, id: state.nextEventId, pageId: page.id }
  state.nextEventId += 1
  page.slots[page.used] = event
  page.used += 1
  state.tokens.push(event)
  return event
}

function truncateCache(state: LabState, length: number): number {
  const rolledBack = state.tokens.splice(length)
  const activePages = state.pages.filter((page) => page.state === 'active')
  for (const page of activePages) {
    page.slots = Array.from({ length: state.pageSize }, () => null)
    page.used = 0
  }
  for (const token of state.tokens) {
    const page = state.pages.find((item) => item.id === token.pageId)
    if (!page) continue
    const slot = page.slots.findIndex((item) => item === null)
    page.slots[slot] = token
    page.used = Math.max(page.used, slot + 1)
  }
  for (const page of state.pages) {
    if (page.state === 'active' && page.used === 0) {
      page.refs = 0
      page.state = 'free'
    }
  }
  return rolledBack.length
}

/** Structural clone with the same copy boundaries as a round transition. */
export function cloneLabState(state: LabState): LabState {
  return {
    ...state,
    tokens: state.tokens.slice(),
    pages: state.pages.map((page) => ({ ...page, slots: page.slots.slice() })),
    records: state.records.slice(),
  }
}

// ---------------------------------------------------------------------------
// Pausable draft rounds: a checkpoint is a plain, JSON-serializable value that
// captures a round stopped at an arbitrary draft-token boundary. The staged
// (unverified) candidates live in `working`; `base` is the last committed
// state and is returned untouched by cancellation.
// ---------------------------------------------------------------------------

export type CheckpointStatus = 'open' | 'completed' | 'cancelled'

export type DraftBoundary = {
  /** Number of draft candidates emitted after this boundary (1..draftLength). */
  cursor: number
  /** 0-based offset of the candidate that reached the boundary. */
  offset: number
  /** Global token position of the candidate. */
  position: number
  /** Verifier pattern result for this candidate. */
  matches: boolean
  isFirstCandidate: boolean
  /** True exactly for the candidate that is the first rejection in the round. */
  isRejection: boolean
  isLastCandidate: boolean
  /** Consecutive accepted prefix discovered so far. */
  acceptedPrefix: number
  firstMismatch: number
  /** Draft tokens currently staged in the working state (not yet committed). */
  stagedCount: number
  activePages: number
  cacheBytes: number
}

export type DraftCheckpoint = {
  format: 'adc006-draft-checkpoint'
  version: 1
  sessionId: string
  status: CheckpointStatus
  round: number
  draftLength: number
  pageSize: number
  /** Committed token length when the round began (== base.tokens.length). */
  startLength: number
  /** Draft candidates already emitted at boundaries. */
  cursor: number
  /** First rejected offset, or -1 while no rejection has been seen. */
  firstMismatch: number
  accepted: number
  /** The most recently reached boundary, or null at round start. */
  boundary: DraftBoundary | null
  /** Last committed state before this round (cancellation restores this). */
  base: LabState
  /** Working state including staged unverified draft tokens. */
  working: LabState
  /** Accumulated synchronous work time of the executed steps (ms). */
  workMs: number
  /** Peak active-page count observed inside this checkpoint's trajectory. */
  peakActivePages: number
  peakCacheBytes: number
  pauseCount: number
  createdAt: number
  updatedAt: number
  completedAt?: number
  cancelledAt?: number
  /** One entry per reached candidate boundary, in emission order. */
  history: DraftBoundary[]
}

export type CreateCheckpointOptions = {
  sessionId?: string
}

export const CHECKPOINT_FORMAT = 'adc006-draft-checkpoint' as const
export const CHECKPOINT_VERSION = 1

let checkpointSequence = 0

function activePageCount(state: LabState): number {
  let count = 0
  for (const page of state.pages) if (page.state === 'active') count += 1
  return count
}

function trackCheckpointPeak(cp: DraftCheckpoint): void {
  const active = activePageCount(cp.working)
  const bytes = active * PAGE_BYTES
  if (active > cp.peakActivePages) cp.peakActivePages = active
  if (bytes > cp.peakCacheBytes) cp.peakCacheBytes = bytes
}

function buildBoundary(cp: DraftCheckpoint, offset: number, position: number, matches: boolean): DraftBoundary {
  const activePages = activePageCount(cp.working)
  return {
    cursor: cp.cursor,
    offset,
    position,
    matches,
    isFirstCandidate: offset === 0,
    isRejection: cp.firstMismatch === offset,
    isLastCandidate: cp.cursor >= cp.draftLength,
    acceptedPrefix: cp.accepted,
    firstMismatch: cp.firstMismatch,
    stagedCount: cp.working.tokens.length - cp.startLength,
    activePages,
    cacheBytes: activePages * PAGE_BYTES,
  }
}

/**
 * Begin a draft round and return an open checkpoint at boundary zero (no
 * candidate emitted yet). The input state is never mutated.
 */
export function createDraftCheckpoint(previous: LabState, options: CreateCheckpointOptions = {}): DraftCheckpoint {
  const base = cloneLabState(previous)
  const working = cloneLabState(previous)
  const now = performance.now()
  checkpointSequence += 1
  const cp: DraftCheckpoint = {
    format: CHECKPOINT_FORMAT,
    version: CHECKPOINT_VERSION,
    sessionId: options.sessionId ?? `CK-${String(checkpointSequence).padStart(4, '0')}`,
    status: 'open',
    round: working.records.length + 1,
    draftLength: working.draftLength,
    pageSize: working.pageSize,
    startLength: working.tokens.length,
    cursor: 0,
    firstMismatch: -1,
    accepted: 0,
    boundary: null,
    base,
    working,
    workMs: 0,
    peakActivePages: activePageCount(working),
    peakCacheBytes: activePageCount(working) * PAGE_BYTES,
    pauseCount: 0,
    createdAt: now,
    updatedAt: now,
    history: [],
  }
  return cp
}

/** Execute exactly one draft candidate at the next token boundary. */
export function advanceDraftCheckpoint(cp: DraftCheckpoint, candidates = 1): DraftCheckpoint {
  if (cp.status === 'completed') throw new Error('Draft checkpoint already completed')
  if (cp.status === 'cancelled') throw new Error('Draft checkpoint was cancelled')
  const steps = Math.max(0, Math.floor(candidates))
  for (let step = 0; step < steps; step += 1) {
    if (cp.cursor >= cp.draftLength) break
    const offset = cp.cursor
    const position = cp.startLength + offset
    const matches = isAcceptanceMatch(position)
    const startedAt = performance.now()
    appendToken(cp.working, {
      round: cp.round,
      position,
      text: tokenWord(position, true),
      source: 'draft',
      decision: matches ? 'accepted' : 'rejected',
    })
    // Mirrors runRound: only the consecutive prefix before the first mismatch
    // is counted as accepted; later candidates keep their pattern labels but
    // are all removed by the rollback.
    if (cp.firstMismatch < 0 && matches) cp.accepted += 1
    else if (cp.firstMismatch < 0) cp.firstMismatch = offset
    cp.cursor = offset + 1
    cp.workMs += performance.now() - startedAt
    trackCheckpointPeak(cp)
    const boundary = buildBoundary(cp, offset, position, matches)
    cp.boundary = boundary
    cp.history.push(boundary)
    cp.updatedAt = performance.now()
  }
  return cp
}

/** Record an explicit pause at the current boundary (bookkeeping only). */
export function markDraftCheckpointPaused(cp: DraftCheckpoint): DraftCheckpoint {
  if (cp.status !== 'open') throw new Error(`Cannot pause a ${cp.status} draft checkpoint`)
  cp.pauseCount += 1
  cp.updatedAt = performance.now()
  return cp
}

/**
 * Finish the round: roll back the rejected tail to the accepted prefix, append
 * the verifier bonus token and push the round record. Returns the committed
 * LabState. The checkpoint is marked completed.
 */
export function finalizeDraftCheckpoint(cp: DraftCheckpoint): LabState {
  if (cp.status === 'completed') return cp.working
  if (cp.status === 'cancelled') throw new Error('Cannot finalize a cancelled draft checkpoint')
  const state = cp.working
  const startedAt = performance.now()
  let rejected = 0
  let rolledBack = 0

  if (cp.firstMismatch >= 0) {
    rejected = 1
    rolledBack = truncateCache(state, cp.startLength + cp.accepted)
    trackCheckpointPeak(cp)
    appendToken(state, {
      round: cp.round,
      position: cp.startLength + cp.accepted,
      text: tokenWord(cp.startLength + cp.accepted, false),
      source: 'verifier',
      decision: 'bonus',
    })
    trackCheckpointPeak(cp)
  } else {
    appendToken(state, {
      round: cp.round,
      position: state.tokens.length,
      text: tokenWord(state.tokens.length, false),
      source: 'verifier',
      decision: 'bonus',
    })
    trackCheckpointPeak(cp)
  }
  cp.workMs += performance.now() - startedAt

  state.records.push({
    id: cp.round,
    proposed: cp.draftLength,
    accepted: cp.accepted,
    rejected,
    committed: state.tokens.length - cp.startLength,
    rolledBack,
    elapsedMs: Math.max(Number.EPSILON, cp.workMs),
    cacheBytes: activePageCount(state) * PAGE_BYTES,
    peakActivePages: cp.peakActivePages,
    peakCacheBytes: cp.peakCacheBytes,
  })
  cp.status = 'completed'
  cp.completedAt = performance.now()
  cp.updatedAt = cp.completedAt
  return state
}

/** Continue from a paused boundary through every remaining candidate and commit. */
export function resumeDraftCheckpoint(cp: DraftCheckpoint): LabState {
  if (cp.status === 'cancelled') throw new Error('Cannot resume a cancelled draft checkpoint')
  if (cp.status === 'completed') return cp.working
  while (cp.cursor < cp.draftLength) advanceDraftCheckpoint(cp, 1)
  return finalizeDraftCheckpoint(cp)
}

/**
 * Cancel the in-flight round. Unverified staged tokens are discarded and the
 * last committed state is returned; committed length is unchanged.
 */
export function cancelDraftCheckpoint(cp: DraftCheckpoint): LabState {
  if (cp.status === 'completed') throw new Error('Cannot cancel a completed draft round')
  if (cp.status === 'cancelled') return cloneLabState(cp.base)
  cp.status = 'cancelled'
  cp.cancelledAt = performance.now()
  cp.updatedAt = cp.cancelledAt
  return cloneLabState(cp.base)
}

/** Create a checkpoint, advance to `pauseCursor` candidates and mark it paused. */
export function pauseDraftAt(previous: LabState, pauseCursor: number, options: CreateCheckpointOptions = {}): DraftCheckpoint {
  const cp = createDraftCheckpoint(previous, options)
  const cursor = Math.min(cp.draftLength, Math.max(0, Math.floor(pauseCursor)))
  advanceDraftCheckpoint(cp, cursor)
  if (cursor > 0) markDraftCheckpointPaused(cp)
  return cp
}

/** The unverified draft candidates currently staged in an open checkpoint. */
export function checkpointStagedTokens(cp: DraftCheckpoint): TokenEvent[] {
  return cp.working.tokens.slice(cp.startLength)
}

/** Compact FNV-1a fingerprint of the verifiable checkpoint contents. */
export function checkpointDigest(cp: DraftCheckpoint): string {
  const payload = JSON.stringify({
    f: cp.format,
    v: cp.version,
    id: cp.sessionId,
    round: cp.round,
    status: cp.status,
    cursor: cp.cursor,
    start: cp.startLength,
    tokens: cp.working.tokens.map((token) => [token.id, token.position, token.text, token.source, token.decision, token.pageId]),
    pages: cp.working.pages.map((page) => [page.id, page.state, page.used, page.refs, page.slots.map((slot) => (slot ? slot.id : null))]),
  })
  let hash = 0x811c9dc5
  for (let index = 0; index < payload.length; index += 1) {
    hash ^= payload.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return 'fnv1a-' + (hash >>> 0).toString(16).padStart(8, '0')
}

/** Serialize a checkpoint to plain JSON (safe to persist / transfer). */
export function serializeDraftCheckpoint(cp: DraftCheckpoint): string {
  return JSON.stringify(cp)
}

/** Parse and validate a serialized checkpoint. */
export function deserializeDraftCheckpoint(text: string): DraftCheckpoint {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (cause) {
    throw new Error('Checkpoint is not valid JSON: ' + (cause instanceof Error ? cause.message : String(cause)))
  }
  const cp = raw as Partial<DraftCheckpoint> | null
  if (!cp || cp.format !== CHECKPOINT_FORMAT || cp.version !== CHECKPOINT_VERSION) {
    throw new Error('Not an ADC-006 draft checkpoint')
  }
  if (!cp.working || !cp.base || !Array.isArray(cp.working.tokens) || !Array.isArray(cp.working.pages)) {
    throw new Error('Checkpoint payload is incomplete')
  }
  return cp as DraftCheckpoint
}

/** Deep copy a checkpoint through its JSON representation. */
export function cloneDraftCheckpoint(cp: DraftCheckpoint): DraftCheckpoint {
  return deserializeDraftCheckpoint(serializeDraftCheckpoint(cp))
}

// Concise aliases for the pause / resume workflow.
export const beginDraftRound = createDraftCheckpoint
export const stepDraftBoundary = advanceDraftCheckpoint
export const resumeRound = resumeDraftCheckpoint
export const cancelRound = cancelDraftCheckpoint
export const pauseRound = pauseDraftAt
export const saveCheckpoint = serializeDraftCheckpoint
export const restoreCheckpoint = deserializeDraftCheckpoint

export function runRound(previous: LabState): LabState {
  // The checkpoint machine executes the exact same candidate/rollback/commit
  // sequence as the atomic round, so pause-and-resume is observationally
  // identical to a single uninterrupted run.
  const cp = createDraftCheckpoint(previous)
  resumeDraftCheckpoint(cp)
  return cp.working
}

export function setDraftLength(state: LabState, value: number): LabState {
  return { ...state, draftLength: Math.min(8, Math.max(1, Math.round(value))) }
}

export function setPageSize(state: LabState, value: number): LabState {
  const pageSize = Math.min(16, Math.max(2, Math.round(value)))
  const next = createInitialState(state.draftLength, pageSize)
  next.nextPageId = state.nextPageId
  return next
}

export function invariantReport(state: LabState): string[] {
  const errors: string[] = []
  const positions = state.tokens.map((token) => token.position)
  if (positions.some((position, index) => position !== index)) errors.push('Token position differs from committed index')
  for (const page of state.pages) {
    const filled = page.slots.filter(Boolean).length
    if (page.state === 'active' && filled !== page.used) errors.push(page.id + ' used count differs from its slots')
    if (page.state === 'free' && (filled !== 0 || page.refs !== 0)) errors.push(page.id + ' free page retains a slot or reference')
  }
  const activeIds = new Set(state.pages.filter((page) => page.state === 'active').map((page) => page.id))
  if (state.tokens.some((token) => !activeIds.has(token.pageId))) errors.push('Committed token points at an inactive page')
  return errors
}

export function benchmark(draftLength: number, rounds = 20): RoundRecord[] {
  let state = createInitialState(draftLength)
  for (let index = 0; index < rounds; index += 1) state = runRound(state)
  return state.records
}

// ---------------------------------------------------------------------------
// Equivalence + recovery comparison harness
// ---------------------------------------------------------------------------

function roundRecordLogicalEqual(a: RoundRecord, b: RoundRecord): boolean {
  return (
    a.id === b.id &&
    a.proposed === b.proposed &&
    a.accepted === b.accepted &&
    a.rejected === b.rejected &&
    a.committed === b.committed &&
    a.rolledBack === b.rolledBack &&
    a.cacheBytes === b.cacheBytes &&
    a.peakActivePages === b.peakActivePages &&
    a.peakCacheBytes === b.peakCacheBytes
  )
}

/**
 * Deep structural equality for two decoded LabStates. Timing fields
 * (`elapsedMs`) are inherently measurement-dependent and are ignored; every
 * deterministic field — ids, order, text, decisions, page layout and ledger —
 * must match.
 */
export function labStatesEquivalent(a: LabState, b: LabState): boolean {
  if (a.draftLength !== b.draftLength || a.pageSize !== b.pageSize) return false
  if (a.nextEventId !== b.nextEventId || a.nextPageId !== b.nextPageId) return false
  if (a.tokens.length !== b.tokens.length) return false
  for (let index = 0; index < a.tokens.length; index += 1) {
    const x = a.tokens[index]
    const y = b.tokens[index]
    if (
      x.id !== y.id || x.round !== y.round || x.position !== y.position ||
      x.text !== y.text || x.source !== y.source || x.decision !== y.decision || x.pageId !== y.pageId
    ) {
      return false
    }
  }
  if (a.pages.length !== b.pages.length) return false
  for (let index = 0; index < a.pages.length; index += 1) {
    const p = a.pages[index]
    const q = b.pages[index]
    if (p.id !== q.id || p.used !== q.used || p.refs !== q.refs || p.state !== q.state) return false
    if (p.slots.length !== q.slots.length) return false
    for (let slot = 0; slot < p.slots.length; slot += 1) {
      const s = p.slots[slot]
      const t = q.slots[slot]
      if (s === null || t === null) {
        if (s !== t) return false
      } else if (s.id !== t.id) {
        return false
      }
    }
  }
  if (a.records.length !== b.records.length) return false
  for (let index = 0; index < a.records.length; index += 1) {
    if (!roundRecordLogicalEqual(a.records[index], b.records[index])) return false
  }
  return true
}

export type PauseResumeVerification = {
  pauseCursor: number
  equivalent: boolean
  tokenOrderMatches: boolean
  tokensMatch: boolean
  pagesMatch: boolean
  recordsMatch: boolean
  invariantErrors: string[]
  pausedPeakActivePages: number
  continuousPeakActivePages: number
  peakWithinContinuous: boolean
  recovered: LabState
  continuous: LabState
}

/**
 * Verify a single pause at `pauseCursor` candidates against an uninterrupted
 * round from the same baseline: identical decoded result and a cache-page
 * peak that never exceeds the continuous run's peak.
 */
export function verifyPauseResume(previous: LabState, pauseCursor: number): PauseResumeVerification {
  const continuous = runRound(previous)

  const cp = createDraftCheckpoint(previous)
  advanceDraftCheckpoint(cp, pauseCursor)
  const recovered = resumeDraftCheckpoint(cp)

  // Instrumented continuous trajectory through the same engine to obtain the
  // true intra-round peak (including staged draft pages before rollback).
  const referenceCp = createDraftCheckpoint(previous)
  resumeDraftCheckpoint(referenceCp)

  const tokenOrderMatches =
    recovered.tokens.length === continuous.tokens.length &&
    recovered.tokens.every((token, index) => token.position === continuous.tokens[index].position)
  const tokensMatch =
    recovered.tokens.length === continuous.tokens.length &&
    recovered.tokens.every((token, index) => {
      const other = continuous.tokens[index]
      return token.id === other.id && token.text === other.text && token.decision === other.decision && token.pageId === other.pageId
    })
  const pagesMatch = recovered.pages.every((page, index) => {
    const other = continuous.pages[index]
    return (
      other !== undefined &&
      page.id === other.id && page.used === other.used && page.refs === other.refs && page.state === other.state &&
      page.slots.every((slot, slotIndex) => (slot === null ? other.slots[slotIndex] === null : other.slots[slotIndex]?.id === slot.id))
    ) && recovered.pages.length === continuous.pages.length
  })
  const recordsMatch =
    recovered.records.length === continuous.records.length &&
    recovered.records.every((record, index) => roundRecordLogicalEqual(record, continuous.records[index]))
  const invariantErrors = invariantReport(recovered)

  return {
    pauseCursor,
    equivalent: labStatesEquivalent(recovered, continuous),
    tokenOrderMatches,
    tokensMatch,
    pagesMatch,
    recordsMatch,
    invariantErrors,
    pausedPeakActivePages: cp.peakActivePages,
    continuousPeakActivePages: referenceCp.peakActivePages,
    peakWithinContinuous: cp.peakActivePages <= referenceCp.peakActivePages,
    recovered,
    continuous,
  }
}

export type TimingStats = {
  samples: number[]
  median: number
  min: number
  max: number
  mean: number
}

function timingStats(samples: number[]): TimingStats {
  const sorted = [...samples].sort((a, b) => a - b)
  const median =
    sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
  return {
    samples,
    median,
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
    mean: samples.length ? samples.reduce((total, value) => total + value, 0) / samples.length : 0,
  }
}

function measure(fn: () => void): number {
  const startedAt = performance.now()
  fn()
  return performance.now() - startedAt
}

export type BoundaryProbeReport = {
  cursor: number
  key: string
  label: string
  tags: string[]
  verification: Omit<PauseResumeVerification, 'recovered' | 'continuous'>
  resume: TimingStats
  /** Resume after JSON serialize -> parse -> continue (process-restart proxy). */
  coldResume: TimingStats
  checkpointBytes: number
  digest: string
}

function probeBoundary(
  previous: LabState,
  cursor: number,
  repetitions: number,
  key: string,
  label: string,
  tags: string[],
): BoundaryProbeReport {
  const verification = verifyPauseResume(previous, cursor)
  const resumeSamples: number[] = []
  const coldSamples: number[] = []
  let checkpointBytes = 0
  let digest = ''
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    const cp = pauseDraftAt(previous, cursor)
    if (repetition === 0) {
      checkpointBytes = new TextEncoder().encode(serializeDraftCheckpoint(cp)).length
      digest = checkpointDigest(cp)
    }
    resumeSamples.push(measure(() => resumeDraftCheckpoint(cp)))
  }
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    const json = serializeDraftCheckpoint(pauseDraftAt(previous, cursor))
    coldSamples.push(
      measure(() => {
        const restored = deserializeDraftCheckpoint(json)
        resumeDraftCheckpoint(restored)
      }),
    )
  }
  const { recovered: _recovered, continuous: _continuous, ...verificationReport } = verification
  return {
    cursor,
    key,
    label,
    tags,
    verification: verificationReport,
    resume: timingStats(resumeSamples),
    coldResume: timingStats(coldSamples),
    checkpointBytes,
    digest,
  }
}

export type StrategyReport = {
  cursor: number
  tags: string[]
  resume: TimingStats
  finalEquivalent: boolean
  tokenOrderMatches: boolean
  invariantErrors: string[]
  peakActivePages: number
  peakCacheBytes: number
  continuousPeakActivePages: number
  continuousPeakCacheBytes: number
  peakWithinContinuous: boolean
  committedLength: number
  continuousCommittedLength: number
}

export type CancelScenarioReport = {
  key: string
  cursor: number
  beforeLength: number
  afterCancelLength: number
  lengthUnchanged: boolean
  restartEquivalent: boolean
  invariantErrors: string[]
}

export type RejectionCoverageItem = {
  round: number
  startLength: number
  rejectionOffset: number
  pauseCursor: number
  firstCandidateIsRejection: boolean
}

export type PauseRecoveryOptions = {
  draftLength?: number
  pageSize?: number
  rounds?: number
  repetitions?: number
}

export type PauseRecoveryReport = {
  generatedAt: string
  options: { draftLength: number; pageSize: number; rounds: number; repetitions: number }
  continuous: {
    committedLength: number
    peakActivePages: number
    peakCacheBytes: number
    recordPeakActivePages: number
    recordPeakCacheBytes: number
    perRoundPeakPages: number[]
  }
  canonicalProbes: BoundaryProbeReport[]
  rejectionProbe: BoundaryProbeReport | null
  rejectionCoverage: RejectionCoverageItem[]
  strategies: StrategyReport[]
  cancelScenarios: CancelScenarioReport[]
  allEquivalent: boolean
  allPeaksWithin: boolean
  cancelSafe: boolean
  conclusions: string[]
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || Number.isNaN(Number(value))) return fallback
  return Math.min(max, Math.max(min, Math.round(Number(value))))
}

/**
 * Run the full pause/resume comparison:
 *  - every token boundary of the canonical first round is probed with repeated
 *    recovery timings (in-memory and serialized cold restore);
 *  - the first-candidate and actual rejection boundaries are explicitly covered
 *    across the fixed 20-round workload;
 *  - each fixed pause position is applied to every round and its final token
 *    order / cache peak is compared with one uninterrupted same-config run;
 *  - cancel-at-boundary scenarios prove committed length stays unchanged and
 *    a restart reproduces the continuous result.
 */
export function benchmarkPauseRecovery(options: PauseRecoveryOptions = {}): PauseRecoveryReport {
  const draftLength = clampInt(options.draftLength, 1, 8, 4)
  const pageSize = clampInt(options.pageSize, 2, 16, 4)
  const rounds = clampInt(options.rounds, 1, 100, 20)
  const repetitions = clampInt(options.repetitions, 1, 200, 15)

  // Uninterrupted reference workload, driven through the same engine so the
  // per-round true peak (staged drafts included) is recorded.
  let continuous = createInitialState(draftLength, pageSize)
  const perRoundPeakPages: number[] = []
  for (let round = 0; round < rounds; round += 1) {
    const cp = createDraftCheckpoint(continuous)
    resumeDraftCheckpoint(cp)
    continuous = cp.working
    perRoundPeakPages.push(cp.peakActivePages)
  }
  const continuousPeakActivePages = Math.max(0, ...perRoundPeakPages)
  const recordPeakActivePages = Math.max(0, ...continuous.records.map((record) => record.peakActivePages ?? 0))
  const continuousPeakCacheBytes = continuousPeakActivePages * PAGE_BYTES
  const recordPeakCacheBytes = recordPeakActivePages * PAGE_BYTES

  // Locate rejection boundaries across the workload and keep the baseline of
  // the first round that actually rejects.
  const rejectionCoverage: RejectionCoverageItem[] = []
  let scan = createInitialState(draftLength, pageSize)
  let rejectionBaseline: LabState | null = null
  let rejectionItem: RejectionCoverageItem | null = null
  for (let round = 0; round < rounds; round += 1) {
    const startLength = scan.tokens.length
    const rejectionOffset = findFirstMismatchOffset(startLength, draftLength)
    if (rejectionOffset >= 0) {
      const item: RejectionCoverageItem = {
        round: round + 1,
        startLength,
        rejectionOffset,
        pauseCursor: rejectionOffset + 1,
        firstCandidateIsRejection: rejectionOffset === 0,
      }
      rejectionCoverage.push(item)
      if (!rejectionItem) {
        rejectionItem = item
        rejectionBaseline = cloneLabState(scan)
      }
    }
    scan = runRound(scan)
  }

  // Canonical first-round probes at every boundary k = 1..draftLength.
  const fresh = createInitialState(draftLength, pageSize)
  const firstRoundRejection = findFirstMismatchOffset(0, draftLength)
  const canonicalProbes: BoundaryProbeReport[] = []
  for (let cursor = 1; cursor <= draftLength; cursor += 1) {
    const tags: string[] = ['boundary']
    if (cursor === 1) tags.push('first-candidate')
    if (firstRoundRejection >= 0 && cursor === firstRoundRejection + 1) tags.push('rejection')
    if (cursor === draftLength) tags.push('last-candidate')
    const labelParts = [`边界 ${cursor}/${draftLength}`]
    if (cursor === 1) labelParts.push('首个候选')
    if (firstRoundRejection >= 0 && cursor === firstRoundRejection + 1) labelParts.push('拒绝位置之后')
    if (cursor === draftLength) labelParts.push('全部候选')
    canonicalProbes.push(
      probeBoundary(fresh, cursor, repetitions, `k${cursor}`, labelParts.join(' · '), tags),
    )
  }

  const rejectionProbe =
    rejectionBaseline && rejectionItem
      ? probeBoundary(
          rejectionBaseline,
          rejectionItem.pauseCursor,
          repetitions,
          'rejection',
          `R${rejectionItem.round} 拒绝位置之后（offset ${rejectionItem.rejectionOffset}）`,
          ['rejection', ...(rejectionItem.firstCandidateIsRejection ? ['first-candidate'] : [])],
        )
      : null

  // End-to-end strategy runs: pause at the same fixed cursor in every round.
  const strategies: StrategyReport[] = []
  for (let cursor = 1; cursor <= draftLength; cursor += 1) {
    let strategyState = createInitialState(draftLength, pageSize)
    const samples: number[] = []
    let peakActivePages = 0
    for (let round = 0; round < rounds; round += 1) {
      const cp = pauseDraftAt(strategyState, cursor)
      samples.push(measure(() => resumeDraftCheckpoint(cp)))
      peakActivePages = Math.max(peakActivePages, cp.peakActivePages)
      strategyState = cp.working
    }
    const invariantErrors = invariantReport(strategyState)
    const tokenOrderMatches =
      strategyState.tokens.length === continuous.tokens.length &&
      strategyState.tokens.every((token, index) => token.position === continuous.tokens[index].position)
    strategies.push({
      cursor,
      tags: [
        'fixed-cursor',
        ...(cursor === 1 ? ['first-candidate'] : []),
        ...(firstRoundRejection >= 0 && cursor === firstRoundRejection + 1 ? ['rejection'] : []),
      ],
      resume: timingStats(samples),
      finalEquivalent: labStatesEquivalent(strategyState, continuous),
      tokenOrderMatches,
      invariantErrors,
      peakActivePages,
      peakCacheBytes: peakActivePages * PAGE_BYTES,
      continuousPeakActivePages,
      continuousPeakCacheBytes,
      peakWithinContinuous: peakActivePages <= continuousPeakActivePages,
      committedLength: strategyState.tokens.length,
      continuousCommittedLength: continuous.tokens.length,
    })
  }

  // Cancel at the first candidate, the (workload's first) rejection boundary
  // and the last candidate, then restart from the restored committed state.
  const cancelCursors = [...new Set([1, rejectionItem ? rejectionItem.pauseCursor : -1, draftLength])].filter(
    (cursor) => cursor >= 1,
  )
  const cancelScenarios: CancelScenarioReport[] = []
  for (const cursor of cancelCursors) {
    let baseline = createInitialState(draftLength, pageSize)
    const warmRounds = Math.min(3, rounds)
    for (let round = 0; round < warmRounds; round += 1) baseline = runRound(baseline)
    const beforeLength = baseline.tokens.length
    const cp = pauseDraftAt(baseline, cursor)
    const restored = cancelDraftCheckpoint(cp)
    const afterCancelLength = restored.tokens.length
    const restarted = runRound(restored)
    const expected = runRound(cloneLabState(baseline))
    cancelScenarios.push({
      key: cursor === 1 ? 'first-candidate' : cursor === draftLength ? 'last-candidate' : 'rejection',
      cursor,
      beforeLength,
      afterCancelLength,
      lengthUnchanged: afterCancelLength === beforeLength,
      restartEquivalent: labStatesEquivalent(restarted, expected),
      invariantErrors: invariantReport(restored),
    })
  }

  const allEquivalent =
    canonicalProbes.every((probe) => probe.verification.equivalent) &&
    (rejectionProbe ? rejectionProbe.verification.equivalent : true) &&
    strategies.every((strategy) => strategy.finalEquivalent)
  const allPeaksWithin =
    canonicalProbes.every((probe) => probe.verification.peakWithinContinuous) &&
    (rejectionProbe ? rejectionProbe.verification.peakWithinContinuous : true) &&
    strategies.every((strategy) => strategy.peakWithinContinuous)
  const cancelSafe = cancelScenarios.every(
    (scenario) => scenario.lengthUnchanged && scenario.restartEquivalent && scenario.invariantErrors.length === 0,
  )

  const fastest = [...canonicalProbes].sort((a, b) => a.resume.median - b.resume.median)[0]
  const slowest = [...canonicalProbes].sort((a, b) => b.resume.median - a.resume.median)[0]
  const conclusions: string[] = [
    `配置 draftLength=${draftLength} / pageSize=${pageSize}，连续 ${rounds} 轮基准峰值为 ${continuousPeakActivePages} 个活跃页（${continuousPeakCacheBytes / 1024} KiB，含草稿暂存峰值）。`,
    `全部 ${canonicalProbes.length} 个 token 边界（含首个候选与拒绝位置之后）暂停再恢复后，token 顺序、事件 id、页面槽位与轮次台账（计时字段除外）与不中断运行完全一致：${allEquivalent ? '通过' : '存在差异'}。`,
    `暂停-恢复轨迹的缓存页占用峰值不超过同配置连续运行峰值：${allPeaksWithin ? '通过' : '超限'}（策略运行最大 ${Math.max(0, ...strategies.map((s) => s.peakActivePages))} 页）。`,
    `取消场景 ${cancelScenarios.length} 个，取消后已提交长度保持不变且重启结果等价：${cancelSafe ? '通过' : '失败'}。`,
    `恢复耗时中位值：最快为 ${fastest?.label ?? '-'} ${fastest ? fastest.resume.median.toFixed(4) : '-'} ms，最慢为 ${slowest?.label ?? '-'} ${slowest ? slowest.resume.median.toFixed(4) : '-'} ms；越靠近轮末，剩余恢复工作越少。`,
    '浏览器/Node 计时仅为确定性模拟器的相对对照，不代表真实 GPU 或模型吞吐。',
  ]

  return {
    generatedAt: new Date().toISOString(),
    options: { draftLength, pageSize, rounds, repetitions },
    continuous: {
      committedLength: continuous.tokens.length,
      peakActivePages: continuousPeakActivePages,
      peakCacheBytes: continuousPeakCacheBytes,
      recordPeakActivePages,
      recordPeakCacheBytes,
      perRoundPeakPages,
    },
    canonicalProbes,
    rejectionProbe,
    rejectionCoverage,
    strategies,
    cancelScenarios,
    allEquivalent,
    allPeaksWithin,
    cancelSafe,
    conclusions,
  }
}

// Feature-oriented aliases for the recovery comparison workflow.
export const comparePausePositions = benchmarkPauseRecovery
export const runRecoveryBenchmark = benchmarkPauseRecovery
export const checkPauseResume = verifyPauseResume
