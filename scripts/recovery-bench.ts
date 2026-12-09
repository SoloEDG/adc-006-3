/**
 * Recovery-time comparison for pausable draft rounds.
 *
 * Run:  npm run bench:recovery
 *
 * Produces reports/recovery-report.json (full machine-readable evidence) and
 * prints a per-pause-position timing / occupancy table for the fixed configs
 * used by the lab's throughput comparison.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { benchmarkPauseRecovery, type PauseRecoveryReport } from '../src/domain'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const reportsDir = resolve(root, 'reports')

const CONFIGS: Array<{ draftLength: number; pageSize: number }> = [
  { draftLength: 4, pageSize: 4 },
  { draftLength: 4, pageSize: 2 },
  { draftLength: 8, pageSize: 2 },
  { draftLength: 8, pageSize: 4 },
  { draftLength: 2, pageSize: 4 },
  { draftLength: 6, pageSize: 4 },
]

const ROUNDS = 20
const REPETITIONS = 21

function formatMs(value: number): string {
  return value >= 1 ? value.toFixed(2).padStart(8) : value.toFixed(4).padStart(8)
}

function printReport(report: PauseRecoveryReport): void {
  const { draftLength, pageSize } = report.options
  console.log('')
  console.log(`=== draftLength=${draftLength} pageSize=${pageSize} rounds=${ROUNDS} reps=${REPETITIONS} ===`)
  console.log(
    `continuous peak: ${report.continuous.peakActivePages} active pages ` +
      `(${report.continuous.peakCacheBytes / 1024} KiB) | committed ${report.continuous.committedLength} tokens`,
  )
  console.log('pause position          tags                          resume med(ms)  min(ms)   cold med(ms)  ckpt B   order  peakP/peakC')
  for (const probe of report.canonicalProbes) {
    const tags = probe.tags.join('+').padEnd(28)
    const verification = probe.verification
    console.log(
      `k=${String(probe.cursor).padStart(2)} ${probe.label.slice(0, 22).padEnd(24)} ${tags} ` +
        `${formatMs(probe.resume.median)} ${formatMs(probe.resume.min)} ${formatMs(probe.coldResume.median)} ` +
        `${String(probe.checkpointBytes).padStart(7)}  ${verification.equivalent ? 'OK ' : 'FAIL'}   ` +
        `${verification.pausedPeakActivePages}/${verification.continuousPeakActivePages}` +
        (verification.peakWithinContinuous ? '' : '  OVER PEAK'),
    )
  }
  if (report.rejectionProbe) {
    const probe = report.rejectionProbe
    console.log(
      `rejection boundary      ${probe.label.slice(0, 46).padEnd(48)} ` +
        `med=${formatMs(probe.resume.median)} ms order=${probe.verification.equivalent ? 'OK' : 'FAIL'}`,
    )
  }
  for (const scenario of report.cancelScenarios) {
    console.log(
      `cancel ${scenario.key.padEnd(16)} cursor=${String(scenario.cursor).padStart(2)} ` +
        `committed ${scenario.beforeLength} -> ${scenario.afterCancelLength} ` +
        `lengthUnchanged=${scenario.lengthUnchanged} restartEquivalent=${scenario.restartEquivalent}`,
    )
  }
  console.log(
    `summary: equivalent=${report.allEquivalent} peakWithin=${report.allPeaksWithin} cancelSafe=${report.cancelSafe}`,
  )
  for (const conclusion of report.conclusions) console.log(`  - ${conclusion}`)
}

function main(): void {
  const reports = CONFIGS.map((config) =>
    benchmarkPauseRecovery({ ...config, rounds: ROUNDS, repetitions: REPETITIONS }),
  )
  mkdirSync(reportsDir, { recursive: true })
  const outputPath = resolve(reportsDir, 'recovery-report.json')
  writeFileSync(outputPath, JSON.stringify(reports, null, 2), 'utf8')
  for (const report of reports) printReport(report)
  console.log('')
  console.log(`Wrote ${outputPath}`)

  const failed = reports.filter((report) => !report.allEquivalent || !report.allPeaksWithin || !report.cancelSafe)
  if (failed.length > 0) {
    console.error(`Recovery verification failed for ${failed.length} config(s)`)
    process.exitCode = 1
  }
}

main()
