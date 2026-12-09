import { useEffect, useReducer, useRef, useState } from 'react'
import {
  Check, CheckCircle2, Pause, Play, RotateCcw, StepForward, X, XCircle,
} from 'lucide-react'
import {
  advanceDraftCheckpoint,
  cancelDraftCheckpoint,
  checkpointDigest,
  checkpointStagedTokens,
  createDraftCheckpoint,
  invariantReport,
  isAcceptanceMatch,
  markDraftCheckpointPaused,
  resumeDraftCheckpoint,
  type DraftCheckpoint,
  type LabState,
} from './domain'

type NoticeTone = 'paused' | 'done' | 'cancel' | 'error'

type Notice = {
  tone: NoticeTone
  title: string
  detail: string
} | null

type PauseConsoleProps = {
  committed: LabState
  onCommitted: (state: LabState) => void
  onSessionChange?: (active: boolean) => void
}

const STEP_INTERVAL_MS = 340

function boundaryTag(cp: DraftCheckpoint, index: number): string {
  const boundary = cp.history[index]
  if (boundary?.isRejection) return '拒绝'
  if (boundary?.isFirstCandidate) return '首候选'
  if (boundary?.isLastCandidate) return '末候选'
  return `#${index + 1}`
}

export default function PauseConsole({ committed, onCommitted, onSessionChange }: PauseConsoleProps) {
  const cpRef = useRef<DraftCheckpoint | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const sessionChangeRef = useRef(onSessionChange)
  sessionChangeRef.current = onSessionChange
  const [, bump] = useReducer((tick: number) => tick + 1, 0)
  const [autoRunning, setAutoRunning] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)

  const cp = cpRef.current
  const open = cp?.status === 'open'
  const invariantErrors = cp ? invariantReport(cp.working) : []

  function clearTimer() {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
  }

  function notifyActive(active: boolean) {
    sessionChangeRef.current?.(active)
  }

  useEffect(() => {
    return () => {
      clearTimer()
      sessionChangeRef.current?.(false)
    }
  }, [])

  function startSession() {
    clearTimer()
    const checkpoint = createDraftCheckpoint(committed)
    cpRef.current = checkpoint
    setNotice(null)
    setAutoRunning(true)
    notifyActive(true)
    bump()
    timerRef.current = setInterval(autoTick, STEP_INTERVAL_MS)
  }

  function autoTick() {
    const current = cpRef.current
    if (!current || current.status !== 'open') {
      clearTimer()
      setAutoRunning(false)
      return
    }
    advanceDraftCheckpoint(current, 1)
    bump()
    if (current.cursor >= current.draftLength) completeSession()
  }

  function pauseNow() {
    const current = cpRef.current
    if (!current || current.status !== 'open') return
    clearTimer()
    setAutoRunning(false)
    markDraftCheckpointPaused(current)
    setNotice({
      tone: 'paused',
      title: `已暂停在第 ${current.cursor} / ${current.draftLength} 个草稿 token 边界`,
      detail: current.boundary
        ? `位置 ${current.boundary.position}「${current.boundary.isRejection ? '拒绝点' : current.boundary.matches ? '判定接受' : '判定拒绝'}」；暂存 ${current.working.tokens.length - current.startLength} 个未验证候选，已提交 ${current.startLength} tokens 不变。`
        : '边界 0：尚未发出候选。',
    })
    bump()
  }

  function stepOnce() {
    const current = cpRef.current
    if (!current || current.status !== 'open') return
    clearTimer()
    setAutoRunning(false)
    advanceDraftCheckpoint(current, 1)
    markDraftCheckpointPaused(current)
    const atEnd = current.cursor >= current.draftLength
    setNotice({
      tone: 'paused',
      title: `单步到达边界 ${current.cursor} / ${current.draftLength}${atEnd ? '（候选已全部发出）' : ''}`,
      detail: current.boundary
        ? `位置 ${current.boundary.position} · ${current.boundary.matches ? '验证序列匹配' : '验证序列不匹配'}${current.boundary.isRejection ? ' · 这是首个拒绝位置，恢复时将回滚拒绝尾部' : ''}。`
        : '',
    })
    bump()
  }

  function continueRun() {
    const current = cpRef.current
    if (!current || current.status !== 'open') return
    if (current.cursor >= current.draftLength) {
      completeSession()
      return
    }
    setNotice(null)
    setAutoRunning(true)
    clearTimer()
    timerRef.current = setInterval(autoTick, STEP_INTERVAL_MS)
    bump()
  }

  function completeSession() {
    const current = cpRef.current
    if (!current || current.status !== 'open') return
    clearTimer()
    setAutoRunning(false)
    const next = resumeDraftCheckpoint(current)
    const record = next.records.at(-1)
    onCommitted(next)
    notifyActive(false)
    setNotice({
      tone: 'done',
      title: `第 ${record?.id ?? current.round} 轮已验证并提交 +${record?.committed ?? 0} tokens`,
      detail: `接受前缀 ${record?.accepted ?? current.accepted} · 回滚 ${record?.rolledBack ?? 0} · 恢复轨迹峰值 ${current.peakActivePages} 个缓存页 · 顺序与连续运行一致。`,
    })
    bump()
  }

  function cancelSession() {
    const current = cpRef.current
    if (!current) return
    clearTimer()
    setAutoRunning(false)
    const stagedCount = checkpointStagedTokens(current).length
    const beforeLength = current.startLength
    const restored = cancelDraftCheckpoint(current)
    onCommitted(restored)
    notifyActive(false)
    setNotice({
      tone: 'cancel',
      title: `已取消本轮：${stagedCount} 个未验证草稿 token 已丢弃`,
      detail: `已提交长度保持 ${beforeLength} tokens 不变（当前上下文 ${restored.tokens.length}）；可立即从同一已提交状态重新开始。`,
    })
    bump()
  }

  function dismissSession() {
    clearTimer()
    cpRef.current = null
    setAutoRunning(false)
    setNotice(null)
    notifyActive(false)
    bump()
  }

  const trackLength = cp?.draftLength ?? committed.draftLength
  const trackBase = cp?.startLength ?? committed.tokens.length
  const staged = cp && open ? checkpointStagedTokens(cp) : []

  return (
    <section className="panel pause-console" aria-label="草稿边界暂停、恢复与取消">
      <div className="panel-heading pause-console-head">
        <div>
          <div className="panel-kicker">CHECKPOINT · TOKEN BOUNDARY</div>
          <h2>草稿边界暂停 / 继续 / 取消</h2>
        </div>
        <span
          className={
            'session-status ' +
            (cp?.status === 'completed'
              ? 'is-done'
              : cp?.status === 'cancelled'
                ? 'is-cancelled'
                : open
                  ? autoRunning
                    ? 'is-running'
                    : 'is-paused'
                  : 'is-idle')
          }
        >
          <span className="session-dot" />
          {cp
            ? cp.status === 'completed'
              ? '已完成提交'
              : cp.status === 'cancelled'
                ? '已取消 · 暂存丢弃'
                : autoRunning
                  ? `自动逐边界推进 ${cp.cursor}/${cp.draftLength}`
                  : `暂停于边界 ${cp.cursor}/${cp.draftLength}`
            : '空闲 · 未开始暂停式草稿'}
        </span>
      </div>

      <div className="boundary-track" role="list" aria-label="草稿 token 边界">
        {Array.from({ length: trackLength }, (_, index) => {
          const boundary = cp?.history[index]
          const predicted = isAcceptanceMatch(trackBase + index)
          const stateClass = !boundary
            ? 'upcoming'
            : boundary.isRejection
              ? 'rejection'
              : boundary.matches
                ? 'reached-accept'
                : 'reached-reject'
          return (
            <div key={index} className={'boundary-node ' + stateClass} role="listitem" title={`位置 ${trackBase + index} · ${boundary ? (boundary.isRejection ? '首个拒绝位置' : boundary.matches ? '匹配' : '不匹配') : predicted ? '预测匹配' : '预测不匹配'}`}>
              <span className="boundary-dot">{boundary ? (boundary.matches ? <Check size={11} strokeWidth={3} /> : <X size={11} strokeWidth={3} />) : index + 1}</span>
              <span className="boundary-pos">{trackBase + index}</span>
              <span className="boundary-tag">{boundary ? boundaryTag(cp!, index) : `k${index + 1}`}</span>
            </div>
          )
        })}
      </div>

      <div className="staged-lane">
        <span className="staged-lane-label">
          {open ? '暂存区（未验证，不进入已提交上下文）' : cp?.status === 'completed' ? '本轮已提交 token' : cp?.status === 'cancelled' ? '暂存区已清空' : '暂存区'}
        </span>
        <div className="staged-tokens">
          {open && staged.length === 0 && (
            <span className="empty-inline">开始后每发出一个草稿候选即可在该 token 边界暂停</span>
          )}
          {open &&
            staged.map((token) => (
              <span key={token.id} className={'staged-token ' + token.decision}>
                <span className="token-index">{token.position}</span>
                {token.text}
                <small>{token.decision === 'rejected' ? 'REJECT' : 'DRAFT'}</small>
              </span>
            ))}
          {cp?.status === 'completed' &&
            cp.working.tokens
              .filter((token) => token.round === cp.round)
              .map((token) => (
                <span key={token.id} className={'staged-token committed ' + token.decision}>
                  <span className="token-index">{token.position}</span>
                  {token.text}
                  <small>{token.decision === 'bonus' ? 'VERIFY' : token.decision === 'accepted' ? 'ACCEPT' : 'ROLLBACK'}</small>
                </span>
              ))}
          {cp?.status === 'cancelled' && <span className="empty-inline">所有未验证候选均已丢弃，缓存页恢复到轮前状态</span>}
          {!cp && <span className="empty-inline">当前已提交 {committed.tokens.length} tokens · {committed.records.length} 轮</span>}
        </div>
      </div>

      <div className="pause-controls">
        {!cp && (
          <button type="button" className="run-button pause-primary" onClick={startSession}>
            <Play size={15} /> 开始暂停式草稿
          </button>
        )}

        {open && (
          <>
            <button type="button" className="pause-btn" onClick={stepOnce} disabled={autoRunning}>
              <StepForward size={15} /> 单步到下一边界
            </button>
            {autoRunning ? (
              <button type="button" className="pause-btn pause-btn-warn" onClick={pauseNow}>
                <Pause size={15} /> 暂停在当前边界
              </button>
            ) : (
              <button type="button" className="run-button pause-primary" onClick={continueRun}>
                <Play size={15} /> {cp.cursor >= cp.draftLength ? '完成验证并提交' : '继续（逐边界推进）'}
              </button>
            )}
            {!autoRunning && cp.cursor >= cp.draftLength && (
              <button type="button" className="pause-btn pause-btn-confirm" onClick={completeSession}>
                <Check size={15} /> 完成验证并提交
              </button>
            )}
            <button type="button" className="pause-btn pause-btn-danger" onClick={cancelSession}>
              <XCircle size={15} /> 取消本轮（丢弃暂存）
            </button>
          </>
        )}

        {cp?.status === 'completed' && (
          <>
            <button type="button" className="run-button pause-primary" onClick={startSession}>
              <RotateCcw size={15} /> 开始下一轮暂停草稿
            </button>
            <button type="button" className="pause-btn" onClick={dismissSession}>收起</button>
          </>
        )}

        {cp?.status === 'cancelled' && (
          <>
            <button type="button" className="run-button pause-primary" onClick={startSession}>
              <RotateCcw size={15} /> 从已提交状态重新开始
            </button>
            <button type="button" className="pause-btn" onClick={dismissSession}>收起</button>
          </>
        )}

        {cp && (
          <span className="checkpoint-meta" title={checkpointDigest(cp)}>
            {cp.sessionId} · R{cp.round} · 暂停 {cp.pauseCount} 次 · digest {checkpointDigest(cp).slice(7, 15)}
          </span>
        )}
      </div>

      {notice && (
        <div className={'pause-notice notice-' + notice.tone} role="status">
          {notice.tone === 'done' ? <CheckCircle2 size={15} /> : notice.tone === 'cancel' ? <XCircle size={15} /> : <Pause size={14} />}
          <div>
            <strong>{notice.title}</strong>
            <small>{notice.detail}</small>
          </div>
        </div>
      )}

      {invariantErrors.length > 0 && (
        <div className="pause-notice notice-error" role="alert">
          <XCircle size={15} />
          <div>
            <strong>检查点缓存不变量异常</strong>
            <small>{invariantErrors.join('；')}</small>
          </div>
        </div>
      )}
    </section>
  )
}
