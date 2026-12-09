# ADC-006 Spec Decode Lab

推测解码与分页 KV Cache 的确定性浏览器模拟器。每轮生成草稿候选，由验证模型逐 token 判定；遇到拒绝时只保留已接受前缀和验证模型替代 token。实验台呈现缓存页活跃/空闲状态、接受与拒绝记录，并用固定 20 轮负载对比草稿长度。

## Run

```sh
npm install
npm run dev
npm run typecheck
npm run build
npm test
npm run bench:recovery
```

浏览器计时是相对演示数据，不代表真实 GPU/模型吞吐或显存占用。缓存页按固定 4 KiB 记账；页槽容量可调整。验证序列固定以支持重复观察。

## 草稿边界暂停 / 恢复 / 取消（ADC-006 增量目标）

一轮草稿不再是不可中断的原子过程。`src/domain.ts` 中的检查点机把一轮拆成与 `runRound` 完全相同的原子步骤：每发出一个草稿候选就停在一个可核查的 token 边界，检查点是纯 JSON 数据（`DraftCheckpoint`），包含轮次、游标、已发现的首个拒绝位置、`base`（轮前已提交状态）与 `working`（含未验证暂存 token 的工作状态）以及峰值页计数和 FNV 摘要。

- `createDraftCheckpoint(state)` / `advanceDraftCheckpoint(cp, n)`：在任意草稿 token 边界逐步推进；
- `pauseDraftAt(state, k)`：直接构造并停在第 `k` 个候选之后（`k=1` 即首个候选，拒绝位置之后为 `firstMismatchOffset + 1`）；
- `resumeDraftCheckpoint(cp)`：继续剩余候选，执行回滚、verifier bonus 与台账提交；结果与 `runRound` 深度等价（`elapsedMs` 为测量值，不参与等价判定）；
- `cancelDraftCheckpoint(cp)`：丢弃全部未验证暂存 token，返回轮前已提交状态，已提交长度不变；对已完成/已取消检查点的错误转移会抛错；
- `serializeDraftCheckpoint` / `deserializeDraftCheckpoint` / `cloneDraftCheckpoint` / `checkpointDigest`：持久化、跨进程恢复代理与完整性指纹；
- `verifyPauseResume(state, k)`：单位置核验顺序、页面布局、台账、不变量以及 `pausedPeakActivePages <= continuousPeakActivePages`；
- `benchmarkPauseRecovery(options)`：对 `1..draftLength` 全部边界（含首个候选与实际拒绝位置）做重复恢复计时（内存恢复 + 序列化冷恢复）、20 轮固定位置策略端到端等价与峰值比对、取消场景核验，返回 `PauseRecoveryReport`。

UI 在「解码轨迹」顶部提供暂停控制台（自动逐边界推进、即时暂停、单步、继续、完成提交、取消），「断点恢复」视图展示不同暂停位置的恢复耗时条形对比、顺序/峰值/取消三项判定、拒绝覆盖清单与 20 轮策略表，并可导出 JSON 报告。`npm run bench:recovery` 对六组配置生成 `reports/recovery-report.json` 并打印对照表。

## Modules

- Draft / verifier trace: proposal candidates, token decisions, committed output, and bonus token.
- Pausable draft checkpoint: token-boundary stepping, JSON checkpoints, resume equivalence, cancel guard and recovery benchmark.
- KV cache: page slot ownership, active and reusable pages, and position/reference invariants.
- Accept / reject ledger: round-level proposals, rollback and committed counts, plus per-round peak pages.
- Throughput comparison: fixed-round throughput and active cache occupancy for draft lengths 2, 4, 6 and 8.

## Baseline scope

This is the frozen starting implementation for the `adc-006` prompt set. It intentionally provides the five user-facing modules requested in the brief. Incremental candidate goals and their observed baseline gaps are recorded in `../.pinru-audits/adc-006/acceptance.json`.
