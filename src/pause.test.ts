import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  benchmarkPauseRecovery,
  cancelDraftCheckpoint,
  cloneDraftCheckpoint,
  createDraftCheckpoint,
  createInitialState,
  checkpointDigest,
  checkpointStagedTokens,
  deserializeDraftCheckpoint,
  finalizeDraftCheckpoint,
  findFirstMismatchOffset,
  invariantReport,
  isAcceptanceMatch,
  labStatesEquivalent,
  pauseDraftAt,
  resumeDraftCheckpoint,
  runRound,
  serializeDraftCheckpoint,
  verifyPauseResume,
  advanceDraftCheckpoint,
  markDraftCheckpointPaused,
  type LabState,
} from './domain'

function continuousFrom(baseline: LabState, rounds: number): LabState {
  let state = baseline
  for (let index = 0; index < rounds; index += 1) state = runRound(state)
  return state
}

describe('pause / resume at draft token boundaries', () => {
  it('is equivalent to an uninterrupted round at every boundary and config', () => {
    const configs: Array<[number, number]> = [
      [1, 4], [2, 2], [2, 4], [4, 2], [4, 4], [6, 4], [8, 2], [8, 4], [8, 8],
    ]
    for (const [draftLength, pageSize] of configs) {
      for (const warmRounds of [0, 3]) {
        let baseline = createInitialState(draftLength, pageSize)
        for (let round = 0; round < warmRounds; round += 1) baseline = runRound(baseline)
        for (let cursor = 1; cursor <= draftLength; cursor += 1) {
          const verification = verifyPauseResume(baseline, cursor)
          assert.ok(
            verification.equivalent,
            `dl=${draftLength} ps=${pageSize} warm=${warmRounds} cursor=${cursor} must match continuous run`,
          )
          assert.deepEqual(
            verification.recovered.tokens.map((token) => token.position),
            verification.continuous.tokens.map((token) => token.position),
            `token order at dl=${draftLength} cursor=${cursor}`,
          )
          assert.deepEqual(invariantReport(verification.recovered), [])
          assert.equal(verification.pausedPeakActivePages, verification.continuousPeakActivePages)
          assert.ok(verification.peakWithinContinuous)
        }
      }
    }
  })

  it('pauses after the first candidate with only that token staged', () => {
    const baseline = createInitialState(4, 4)
    const checkpoint = createDraftCheckpoint(baseline)
    assert.equal(checkpoint.status, 'open')
    assert.equal(checkpoint.cursor, 0)
    assert.equal(checkpoint.startLength, 0)

    advanceDraftCheckpoint(checkpoint, 1)
    assert.equal(checkpoint.cursor, 1)
    assert.ok(checkpoint.boundary?.isFirstCandidate)
    assert.equal(checkpoint.boundary?.isRejection, false)
    assert.equal(checkpoint.boundary?.position, 0)

    const staged = checkpointStagedTokens(checkpoint)
    assert.equal(staged.length, 1)
    assert.equal(staged[0].position, 0)
    assert.equal(staged[0].text, 'the')
    assert.equal(staged[0].source, 'draft')
    assert.equal(staged[0].decision, 'accepted')

    // The committed baseline and the caller's state are untouched.
    assert.equal(checkpoint.base.tokens.length, 0)
    assert.equal(baseline.tokens.length, 0)
    assert.deepEqual(invariantReport(checkpoint.working), [])

    const recovered = resumeDraftCheckpoint(checkpoint)
    const expected = runRound(createInitialState(4, 4))
    assert.ok(labStatesEquivalent(recovered, expected))
    assert.equal(checkpoint.status, 'completed')
  })

  it('pauses after the rejection position while the rejected tail is still staged', () => {
    const draftLength = 4
    const rejectionOffset = findFirstMismatchOffset(0, draftLength)
    assert.equal(rejectionOffset, 2) // position 2 is the first false entry

    const checkpoint = pauseDraftAt(createInitialState(draftLength, 4), rejectionOffset + 1)
    assert.equal(checkpoint.cursor, 3)

    const rejectionBoundary = checkpoint.history.find((boundary) => boundary.isRejection)
    assert.ok(rejectionBoundary, 'a rejection boundary must be recorded')
    assert.equal(rejectionBoundary?.offset, 2)
    assert.equal(rejectionBoundary?.position, 2)
    assert.equal(rejectionBoundary?.matches, false)
    assert.equal(rejectionBoundary?.isFirstCandidate, false)

    // Rollback has not happened yet: three draft candidates (including the
    // rejected token at position 2) remain in the working cache.
    const staged = checkpointStagedTokens(checkpoint)
    assert.deepEqual(
      staged.map((token) => [token.position, token.decision]),
      [
        [0, 'accepted'],
        [1, 'accepted'],
        [2, 'rejected'],
      ],
    )
    assert.equal(checkpoint.working.tokens.length, 3)
    assert.deepEqual(invariantReport(checkpoint.working), [])

    const recovered = resumeDraftCheckpoint(checkpoint)
    const expected = runRound(createInitialState(draftLength, 4))
    assert.deepEqual(recovered.tokens.map((token) => token.position), [0, 1, 2])
    assert.equal(recovered.records[0].rejected, 1)
    assert.equal(recovered.records[0].rolledBack, 2)
    assert.ok(labStatesEquivalent(recovered, expected))
    assert.deepEqual(invariantReport(recovered), [])
  })

  it('covers a round whose first candidate is itself the rejection', () => {
    let baseline = createInitialState(2, 4)
    for (let round = 0; round < 4; round += 1) baseline = runRound(baseline)
    assert.equal(baseline.tokens.length, 11)
    assert.equal(findFirstMismatchOffset(baseline.tokens.length, 2), 0)

    const checkpoint = pauseDraftAt(baseline, 1)
    assert.ok(checkpoint.boundary?.isFirstCandidate)
    assert.ok(checkpoint.boundary?.isRejection)

    const verification = verifyPauseResume(baseline, 1)
    assert.ok(verification.equivalent)
    assert.deepEqual(invariantReport(verification.recovered), [])
  })

  it('supports several pause / resume cycles inside one round', () => {
    const baseline = createInitialState(6, 4)
    const checkpoint = createDraftCheckpoint(baseline)

    advanceDraftCheckpoint(checkpoint, 1)
    markDraftCheckpointPaused(checkpoint)
    assert.equal(checkpoint.pauseCount, 1)

    advanceDraftCheckpoint(checkpoint, 2)
    markDraftCheckpointPaused(checkpoint)
    assert.equal(checkpoint.cursor, 3)
    assert.equal(checkpoint.pauseCount, 2)

    advanceDraftCheckpoint(checkpoint, 1)
    markDraftCheckpointPaused(checkpoint)

    const recovered = resumeDraftCheckpoint(checkpoint)
    assert.ok(labStatesEquivalent(recovered, runRound(createInitialState(6, 4))))
  })

  it('cancels staged tokens and keeps committed length unchanged before restart', () => {
    const scenarios: Array<[number, number, number]> = [
      [4, 4, 0],
      [8, 2, 2],
      [2, 4, 4],
    ]
    for (const [draftLength, pageSize, warmRounds] of scenarios) {
      let baseline = createInitialState(draftLength, pageSize)
      for (let round = 0; round < warmRounds; round += 1) baseline = runRound(baseline)
      const beforeLength = baseline.tokens.length
      const rejectionOffset = findFirstMismatchOffset(beforeLength, draftLength)
      const cursors = [...new Set([1, draftLength, rejectionOffset >= 0 ? rejectionOffset + 1 : -1])].filter(
        (cursor) => cursor >= 1,
      )

      for (const cursor of cursors) {
        const checkpoint = pauseDraftAt(baseline, cursor)
        const stagedIds = checkpointStagedTokens(checkpoint).map((token) => token.id)
        assert.ok(stagedIds.length > 0)

        const restored = cancelDraftCheckpoint(checkpoint)
        assert.equal(checkpoint.status, 'cancelled')
        assert.equal(restored.tokens.length, beforeLength, 'committed length must not change on cancel')
        assert.ok(labStatesEquivalent(restored, baseline))
        assert.deepEqual(invariantReport(restored), [])
        assert.equal(restored.records.length, baseline.records.length)
        for (const id of stagedIds) assert.ok(!restored.tokens.some((token) => token.id === id), 'staged token leaked')

        assert.throws(() => resumeDraftCheckpoint(checkpoint), /cancelled/)
        assert.throws(() => finalizeDraftCheckpoint(checkpoint), /cancelled/)

        // Restarting from the cancelled state reproduces the continuous run.
        const restarted = runRound(restored)
        const expected = runRound(baseline)
        assert.ok(labStatesEquivalent(restarted, expected))
        assert.deepEqual(invariantReport(restarted), [])
      }
    }
  })

  it('keeps committed length stable through cancel then a fresh multi-round run', () => {
    let committed = continuousFrom(createInitialState(4, 4), 3)
    const lengthAfterThree = committed.tokens.length

    const firstRound = pauseDraftAt(committed, 1)
    committed = resumeDraftCheckpoint(firstRound)
    assert.equal(committed.tokens.length > lengthAfterThree, true)

    const nextStart = committed.tokens.length
    const rejectionOffset = findFirstMismatchOffset(nextStart, 4)
    const cancelled = pauseDraftAt(committed, rejectionOffset >= 0 ? rejectionOffset + 1 : 2)
    const restored = cancelDraftCheckpoint(cancelled)
    assert.equal(restored.tokens.length, nextStart)
    assert.ok(labStatesEquivalent(restored, committed))

    const continued = continuousFrom(restored, 2)
    const reference = continuousFrom(committed, 2)
    assert.ok(labStatesEquivalent(continued, reference))
  })

  it('survives JSON serialization / restore at a rejection boundary', () => {
    const checkpoint = pauseDraftAt(createInitialState(4, 4), 3)
    const json = serializeDraftCheckpoint(checkpoint)
    const restored = deserializeDraftCheckpoint(json)

    assert.equal(restored.format, 'adc006-draft-checkpoint')
    assert.equal(restored.cursor, 3)
    assert.deepEqual(
      checkpointStagedTokens(restored).map((token) => [token.id, token.position, token.decision]),
      checkpointStagedTokens(checkpoint).map((token) => [token.id, token.position, token.decision]),
    )
    assert.equal(checkpointDigest(restored), checkpointDigest(checkpoint))

    const recovered = resumeDraftCheckpoint(restored)
    assert.ok(labStatesEquivalent(recovered, runRound(createInitialState(4, 4))))

    const copy = cloneDraftCheckpoint(checkpoint)
    assert.notEqual(copy, checkpoint)
    assert.equal(copy.cursor, checkpoint.cursor)
    assert.equal(checkpointDigest(copy), checkpointDigest(checkpoint))

    assert.throws(() => deserializeDraftCheckpoint('{not json'), /JSON/)
    assert.throws(() => deserializeDraftCheckpoint(JSON.stringify({ format: 'other' })), /ADC-006/)
  })

  it('produces deterministic identical results from independent paused runs', () => {
    const baseline = createInitialState(8, 2)
    const first = verifyPauseResume(baseline, 5)
    const second = verifyPauseResume(baseline, 5)
    assert.ok(labStatesEquivalent(first.recovered, second.recovered))
    assert.deepEqual(first.recovered.pages.map((page) => page.id), second.recovered.pages.map((page) => page.id))
  })

  it('runs the recovery comparison with timing, coverage and peak checks', () => {
    const report = benchmarkPauseRecovery({ draftLength: 4, pageSize: 4, rounds: 5, repetitions: 3 })

    assert.equal(report.options.draftLength, 4)
    assert.equal(report.canonicalProbes.length, 4)
    assert.ok(report.canonicalProbes.every((probe) => probe.verification.equivalent))
    assert.ok(report.allEquivalent)
    assert.ok(report.allPeaksWithin)
    assert.ok(report.cancelSafe)

    assert.ok(report.canonicalProbes[0].tags.includes('first-candidate'))
    const rejectionProbe = report.canonicalProbes.find((probe) => probe.tags.includes('rejection'))
    assert.ok(rejectionProbe, 'canonical probes must tag the rejection boundary')
    assert.equal(rejectionProbe?.cursor, 3)

    // The 5-round workload starts fresh, so round 1 rejects at offset 2.
    assert.equal(report.rejectionCoverage[0]?.round, 1)
    assert.equal(report.rejectionCoverage[0]?.rejectionOffset, 2)
    assert.equal(report.rejectionCoverage[0]?.pauseCursor, 3)
    assert.ok(report.rejectionProbe?.tags.includes('rejection'))
    assert.ok(report.rejectionProbe?.verification.equivalent)

    assert.equal(report.strategies.length, 4)
    for (const strategy of report.strategies) {
      assert.ok(strategy.finalEquivalent)
      assert.ok(strategy.tokenOrderMatches)
      assert.ok(strategy.peakWithinContinuous)
      assert.equal(strategy.peakActivePages <= strategy.continuousPeakActivePages, true)
      assert.deepEqual(strategy.invariantErrors, [])
      assert.equal(strategy.committedLength, strategy.continuousCommittedLength)
      assert.equal(strategy.resume.samples.length, 5)
      assert.ok(strategy.resume.median >= 0)
    }

    for (const probe of report.canonicalProbes) {
      assert.equal(probe.resume.samples.length, 3)
      assert.equal(probe.coldResume.samples.length, 3)
      assert.ok(probe.checkpointBytes > 0)
      assert.match(probe.digest, /^fnv1a-[0-9a-f]{8}$/)
    }

    const cancelCursors = report.cancelScenarios.map((scenario) => scenario.cursor)
    assert.ok(cancelCursors.includes(1))
    assert.ok(cancelCursors.includes(3))
    assert.ok(cancelCursors.includes(4))
    for (const scenario of report.cancelScenarios) {
      assert.ok(scenario.lengthUnchanged)
      assert.ok(scenario.restartEquivalent)
      assert.deepEqual(scenario.invariantErrors, [])
      assert.equal(scenario.afterCancelLength, scenario.beforeLength)
    }

    // The report must be plain JSON data for the audit trail.
    const json = JSON.stringify(report)
    assert.ok(json.length > 100)
    assert.ok(JSON.parse(json).allEquivalent === true)
  })

  it('keeps the occupancy bound for the high-rollback draft=8 page=2 config', () => {
    const report = benchmarkPauseRecovery({ draftLength: 8, pageSize: 2, rounds: 8, repetitions: 2 })
    assert.ok(report.allEquivalent)
    assert.ok(report.allPeaksWithin)
    assert.ok(report.cancelSafe)
    // Round 1 stages 8 drafts across four 2-token pages before rollback.
    assert.equal(report.continuous.perRoundPeakPages[0], 4)
    for (const strategy of report.strategies) {
      assert.ok(strategy.peakActivePages <= report.continuous.peakActivePages)
    }
    // The dl=2 workload eventually hits a round whose first candidate rejects.
    const dl2 = benchmarkPauseRecovery({ draftLength: 2, pageSize: 4, rounds: 6, repetitions: 2 })
    assert.ok(dl2.rejectionCoverage.some((item) => item.firstCandidateIsRejection))
    assert.ok(dl2.rejectionProbe?.verification.equivalent)
  })

  it('exposes the deterministic pattern helper used by boundary labels', () => {
    assert.equal(isAcceptanceMatch(0), true)
    assert.equal(isAcceptanceMatch(2), false)
    assert.equal(isAcceptanceMatch(11), false)
    assert.equal(isAcceptanceMatch(12), true)
  })
})
