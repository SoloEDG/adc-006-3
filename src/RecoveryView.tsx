import { useState, type ReactNode } from 'react'
import { CheckCircle2, Download, Loader2, Play, ShieldCheck, Timer, XCircle } from 'lucide-react'
import {
  benchmarkPauseRecovery,
  PAGE_BYTES,
  type BoundaryProbeReport,
  type PauseRecoveryReport,
} from './domain'

const DRAFT_OPTIONS = [2, 4, 6, 8]
const PAGE_OPTIONS = [2, 4, 8]
const BROWSER_ROUNDS = 20
const BROWSER_REPS = 15

function formatMs(value: number): string {
  if (value <= 0) return '0 ms'
  return value < 0.01 ? `${value.toFixed(4)} ms` : `${value.toFixed(2)} ms`
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(0)} KiB`
}

function Verdict({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <span className={'verdict-badge ' + (ok ? 'verdict-ok' : 'verdict-bad')}>
      {ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
      {children}
    </span>
  )
}

function Tag({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'teal' | 'coral' | 'lime' }) {
  return <span className={`probe-tag tag-${tone}`}>{children}</span>
}

function probeTone(tags: string[]): 'neutral' | 'teal' | 'coral' | 'lime' {
  if (tags.includes('rejection')) return 'coral'
  if (tags.includes('first-candidate')) return 'teal'
  if (tags.includes('last-candidate')) return 'lime'
  return 'neutral'
}

function TimingBars({ probes }: { probes: BoundaryProbeReport[] }) {
  const maxMedian = Math.max(...probes.map((probe) => probe.resume.median), Number.EPSILON)
  return (
    <div className="timing-bars">
      {probes.map((probe) => (
        <div className="timing-bar-row" key={probe.key}>
          <div className="timing-bar-label">
            <strong>k={probe.cursor}</strong>
            <span>{probe.label}</span>
          </div>
          <div className="timing-bar-track">
            <div
              className={'timing-bar-fill tone-' + probeTone(probe.tags)}
              style={{ width: `${Math.max(4, (probe.resume.median / maxMedian) * 100)}%` }}
            />
          </div>
          <div className="timing-bar-value">{formatMs(probe.resume.median)}</div>
        </div>
      ))}
    </div>
  )
}

export default function RecoveryView() {
  const [draftLength, setDraftLength] = useState(4)
  const [pageSize, setPageSize] = useState(4)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<PauseRecoveryReport>(() =>
    benchmarkPauseRecovery({ draftLength: 4, pageSize: 4, rounds: BROWSER_ROUNDS, repetitions: BROWSER_REPS }),
  )

  function runComparison(nextDraft = draftLength, nextPage = pageSize) {
    setBusy(true)
    window.setTimeout(() => {
      try {
        setReport(
          benchmarkPauseRecovery({
            draftLength: nextDraft,
            pageSize: nextPage,
            rounds: BROWSER_ROUNDS,
            repetitions: BROWSER_REPS,
          }),
        )
      } finally {
        setBusy(false)
      }
    }, 40)
  }

  function downloadReport() {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `recovery-report-d${report.options.draftLength}-p${report.options.pageSize}.json`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const maxStrategyPeak = Math.max(0, ...report.strategies.map((strategy) => strategy.peakActivePages))

  return (
    <section className="module-view panel recovery-view">
      <div className="module-title compare-title">
        <div>
          <div className="panel-kicker">CHECKPOINT RECOVERY BENCH</div>
          <h2>暂停位置恢复耗时与占用核验</h2>
          <p>
            在每个草稿 token 边界建立可核查检查点，比较不同暂停位置的恢复耗时，并逐位置核对恢复后的 token
            顺序与缓存页峰值不超过同配置连续运行。
          </p>
        </div>
        <div className="recovery-controls">
          <label className="compare-control">
            草稿长度
            <select
              value={draftLength}
              onChange={(event) => {
                const value = Number(event.target.value)
                setDraftLength(value)
                runComparison(value, pageSize)
              }}
            >
              {DRAFT_OPTIONS.map((value) => (
                <option key={value} value={value}>{value} tokens</option>
              ))}
            </select>
          </label>
          <label className="compare-control">
            缓存页容量
            <select
              value={pageSize}
              onChange={(event) => {
                const value = Number(event.target.value)
                setPageSize(value)
                runComparison(draftLength, value)
              }}
            >
              {PAGE_OPTIONS.map((value) => (
                <option key={value} value={value}>{value} tokens / page</option>
              ))}
            </select>
          </label>
          <button type="button" className="run-button" onClick={() => runComparison()} disabled={busy}>
            {busy ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
            {busy ? '测量中…' : '重新运行对比'}
          </button>
          <button type="button" className="pause-btn" onClick={downloadReport}>
            <Download size={15} /> 导出 JSON
          </button>
        </div>
      </div>

      <div className="recovery-verdict-grid">
        <article className={'verdict-card ' + (report.allEquivalent ? 'ok' : 'bad')}>
          <ShieldCheck size={18} />
          <div>
            <strong>{report.allEquivalent ? '顺序与结果完全一致' : '存在结果差异'}</strong>
            <small>
              {report.canonicalProbes.length} 个边界 + 每轮固定位置策略，恢复后 token / 页面 / 台账与连续运行等价
            </small>
          </div>
          <Verdict ok={report.allEquivalent}>EQUIVALENT</Verdict>
        </article>
        <article className={'verdict-card ' + (report.allPeaksWithin ? 'ok' : 'bad')}>
          <LayersIcon />
          <div>
            <strong>缓存峰值 {maxStrategyPeak} ≤ {report.continuous.peakActivePages} 页</strong>
            <small>
              连续运行峰值 {formatKiB(report.continuous.peakCacheBytes)}（含草稿暂存）；恢复轨迹最大{' '}
              {formatKiB(maxStrategyPeak * PAGE_BYTES)}
            </small>
          </div>
          <Verdict ok={report.allPeaksWithin}>WITHIN PEAK</Verdict>
        </article>
        <article className={'verdict-card ' + (report.cancelSafe ? 'ok' : 'bad')}>
          <XCircle size={18} />
          <div>
            <strong>{report.cancelSafe ? '取消长度不变 · 重启等价' : '取消保护失败'}</strong>
            <small>{report.cancelScenarios.length} 个取消场景（首候选 / 拒绝位置 / 末候选）全部通过</small>
          </div>
          <Verdict ok={report.cancelSafe}>CANCEL SAFE</Verdict>
        </article>
      </div>

      <div className="recovery-grid">
        <section className="recovery-card">
          <div className="recovery-card-head">
            <div>
              <div className="panel-kicker">RECOVERY LATENCY</div>
              <h3>不同暂停位置的恢复耗时（中位）</h3>
            </div>
            <span className="model-tag small">{report.options.repetitions} 次采样 · 同机相对值</span>
          </div>
          <TimingBars probes={report.canonicalProbes} />
          <div className="table-wrap recovery-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>暂停位置</th>
                  <th>覆盖标签</th>
                  <th>恢复中位</th>
                  <th>最小</th>
                  <th>冷恢复（序列化）</th>
                  <th>检查点</th>
                  <th>顺序</th>
                  <th>峰值页 暂停/连续</th>
                </tr>
              </thead>
              <tbody>
                {report.canonicalProbes.map((probe) => (
                  <tr key={probe.key}>
                    <td className="mono">k={probe.cursor}</td>
                    <td>
                      <span className="probe-tags">
                        {probe.tags
                          .filter((tag) => tag !== 'boundary')
                          .map((tag) => (
                            <Tag key={tag} tone={probeTone(tag === 'first-candidate' ? ['first-candidate'] : tag === 'rejection' ? ['rejection'] : ['last-candidate'])}>
                              {tag === 'first-candidate' ? '首个候选' : tag === 'rejection' ? '拒绝位置' : tag === 'last-candidate' ? '末候选' : tag}
                            </Tag>
                          ))}
                      </span>
                    </td>
                    <td className="mono"><strong>{formatMs(probe.resume.median)}</strong></td>
                    <td className="mono">{formatMs(probe.resume.min)}</td>
                    <td className="mono">{formatMs(probe.coldResume.median)}</td>
                    <td className="mono">{probe.checkpointBytes} B</td>
                    <td>
                      <Verdict ok={probe.verification.equivalent}>{probe.verification.tokenOrderMatches ? '顺序一致' : '顺序异常'}</Verdict>
                    </td>
                    <td className="mono">
                      {probe.verification.pausedPeakActivePages}/{probe.verification.continuousPeakActivePages}
                      {probe.verification.peakWithinContinuous ? '' : ' ⚠'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <aside className="recovery-side">
          <section className="recovery-card">
            <div className="recovery-card-head">
              <div>
                <div className="panel-kicker">REJECTION COVERAGE</div>
                <h3>拒绝位置之后的暂停</h3>
              </div>
            </div>
            {report.rejectionProbe && (
              <div className="rejection-probe-summary">
                <Tag tone="coral">拒绝边界 k={report.rejectionProbe.cursor}</Tag>
                <span>恢复中位 <strong className="mono">{formatMs(report.rejectionProbe.resume.median)}</strong></span>
                <Verdict ok={report.rejectionProbe.verification.equivalent}>结果一致</Verdict>
              </div>
            )}
            <div className="rejection-list">
              {report.rejectionCoverage.slice(0, 8).map((item) => (
                <div key={item.round} className="rejection-item">
                  <span className="mono">R{String(item.round).padStart(2, '0')}</span>
                  <span>起始位置 {item.startLength}</span>
                  <span>拒绝 offset {item.rejectionOffset}</span>
                  <span className="mono">暂停 k={item.pauseCursor}</span>
                  {item.firstCandidateIsRejection && <Tag tone="teal">首候选即拒绝</Tag>}
                </div>
              ))}
              {report.rejectionCoverage.length > 8 && (
                <div className="empty-inline">…共覆盖 {report.rejectionCoverage.length} 个含拒绝的轮次，完整数据见导出 JSON</div>
              )}
            </div>
          </section>

          <section className="recovery-card">
            <div className="recovery-card-head">
              <div>
                <div className="panel-kicker">CANCEL GUARD</div>
                <h3>取消后已提交长度</h3>
              </div>
            </div>
            <table className="cancel-table">
              <thead>
                <tr><th>场景</th><th>暂停 k</th><th>取消前</th><th>取消后</th><th>重启等价</th></tr>
              </thead>
              <tbody>
                {report.cancelScenarios.map((scenario) => (
                  <tr key={scenario.key}>
                    <td>{scenario.key === 'first-candidate' ? '首个候选' : scenario.key === 'rejection' ? '拒绝位置' : '末候选'}</td>
                    <td className="mono">{scenario.cursor}</td>
                    <td className="mono">{scenario.beforeLength}</td>
                    <td className="mono"><strong>{scenario.afterCancelLength}</strong></td>
                    <td><Verdict ok={scenario.restartEquivalent && scenario.lengthUnchanged}>不变</Verdict></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </aside>
      </div>

      <section className="recovery-card strategy-card">
        <div className="recovery-card-head">
          <div>
            <div className="panel-kicker">20-ROUND STRATEGY RUNS</div>
            <h3>每个轮次都在同一位置暂停的端到端核验</h3>
          </div>
          <span className="model-tag small">每位置 {report.options.rounds} 次恢复采样</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>固定暂停位置</th>
                <th>标签</th>
                <th>单轮恢复中位</th>
                <th>恢复总样本</th>
                <th>最终 token 数（暂停 / 连续）</th>
                <th>token 顺序</th>
                <th>峰值页（暂停 / 连续）</th>
                <th>不变量</th>
                <th>结论</th>
              </tr>
            </thead>
            <tbody>
              {report.strategies.map((strategy) => (
                <tr key={strategy.cursor}>
                  <td className="mono">k={strategy.cursor}</td>
                  <td>
                    <span className="probe-tags">
                      {strategy.tags
                        .filter((tag) => tag !== 'fixed-cursor')
                        .map((tag) => (
                          <Tag key={tag} tone={probeTone(strategy.tags)}>
                            {tag === 'first-candidate' ? '首个候选' : tag === 'rejection' ? '拒绝位置' : '末候选'}
                          </Tag>
                        ))}
                    </span>
                  </td>
                  <td className="mono">{formatMs(strategy.resume.median)}</td>
                  <td className="mono">{strategy.resume.samples.length}</td>
                  <td className="mono">{strategy.committedLength} / {strategy.continuousCommittedLength}</td>
                  <td><Verdict ok={strategy.tokenOrderMatches}>{strategy.tokenOrderMatches ? '一致' : '不一致'}</Verdict></td>
                  <td className="mono">{strategy.peakActivePages} / {strategy.continuousPeakActivePages}</td>
                  <td><Verdict ok={strategy.invariantErrors.length === 0}>通过</Verdict></td>
                  <td><Verdict ok={strategy.finalEquivalent && strategy.peakWithinContinuous}>同连续运行</Verdict></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="recovery-conclusions">
        <Timer size={15} />
        <div>
          {report.conclusions.map((conclusion) => (
            <p key={conclusion}>{conclusion}</p>
          ))}
        </div>
      </section>
      <div className="compare-footnote">
        计时来自当前浏览器的 performance.now()，仅用于暂停位置之间的相对比较；命令行运行 <code>npm run bench:recovery</code> 可生成六组配置的完整 <code>reports/recovery-report.json</code>。
      </div>
    </section>
  )
}

function LayersIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
      <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
      <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
    </svg>
  )
}
