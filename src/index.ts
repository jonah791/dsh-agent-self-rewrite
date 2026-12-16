/**
 * dsh-agent-self-rewrite — 自改写引擎（`AGENTS.md` 标记段的**唯一写者**）。
 *
 * 替换 `dsh-agent-self-test` + `dsh-agent-evolve`：设计见
 * `docs/plans/插件融合设计_自改写与蒸馏_2026-09-23.md`，权威契约见 `docs/semantic.md`。
 *
 * 不变量 I1：`AGENTS.md` 只有一个写者——本件；其他任何插件不得写该文件的标记段。
 *
 * 工具面 14 → 6：
 * - `rewrite_status`     一屏看全（预算 / 假设四态 / findings / 锚点链 / 未收尾轮 / 孤儿）
 * - `rewrite_hypothesis` 登记 / 细化 / 淘汰假设
 * - `rewrite_verdict`    裁决 finding 并**当场布线**（唯一写 AGENTS.md 的入口）
 * - `rewrite_evaluate`   起一代 → 派发 → 收尾 → 收尸（一个入口管完整轮）
 * - `rewrite_commit`     账本版本编辑 / 锚定 / 回滚（仅 candidate-prompt 可经 edit/rollback 落盘；
 *                        AGENTS.md 的唯一实际写端是过门控的 `rewrite_verdict`）
 * - `rewrite_history`    履历：版本演进 / 分数 / 撤回记录
 *
 * @module dsh-agent-self-rewrite
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { EvolveStore } from './ledger-store.js'
import { RESOURCE_IDS, type ResourceId, type ResourceSink, type VersionRef } from './types.js'
import { compareCandidates, describeChoice } from './candidate-choice.js'
import { selectParentAgent } from './parent.js'
import { listRuns, loadLedger, loadSelfTestState, resolveLegacyPaths, type LegacyPaths } from './store.js'
import { buildStatus, selfRewriteSnapshot, type ArtifactStat, type SelfRewriteSnapshot } from './status.js'
import { applyBlockSet, applyRuleUpsertWithRecycle, byteLength, extractBlockInner, findBlock, MANAGED_BLOCKS, RECYCLE_POINTER_PREFIX, splitEntries, type RecycleWriteOutcome, type WriteOutcome } from './wiring.js'
import { runGate } from './gate-io.js'
import { gateTraceLine } from './gate.js'
import {
  addHypothesis,
  applyVerdict,
  missingRegression,
  purgeHypothesis,
  fulfillHypothesis,
  backupsDir,
  enrich,
  requireHypotheses,
  saveHypotheses,
  type Verdict,
} from './hypotheses.js'
import { createProbeEngine, readLifeLogLines } from './probes.js'
import { domainHints, domainLine } from './probe-domain.js'
import {
  RULES_FILE,
  SINK_RESOURCE_IDS,
  assertWorkspaceReady,
  borrowedBy,
  borrowingsOf,
  buildTaskPrompt,
  closeBranch,
  commitOrRollback,
  editResource,
  extractRules,
  initLedger,
  ledgerView,
  lineageOf,
  listOrphans,
  makeChildScanner,
  openBorrowing,
  openBranch,
  reapRuns,
  recordRun,
  sinkOf,
  startRound,
  submitRun,
  type RoundConfig,
  type SinkEnv,
} from './rounds.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-agent-self-rewrite': { kind: 'dsh-agent-self-rewrite' }
  }
}

/** 插件名（与 `cordis.patch.yml` 的 id `agent-self-rewrite` 对齐）。 */
export const name = 'agent-self-rewrite'

/** 依赖：工具面、agent 注册表（找父会话）、子智能体（派发评测轮）。 */
export const inject = ['tools', 'agents', 'subagents'] as const

export interface Config {
  enabled: boolean
  /** 工作区根；留空 ⇒ 取 `DSH_HOME` 的父目录 */
  workspaceDir: string
  /** 受管文件名或绝对路径 */
  rulesFile: string
  /** 字节预算上限（缺省留余量于实测注入截断点 ~65,242 之下） */
  maxBytes: number
  /** 规则**累积**写入的标记段（`rewrite_verdict` 用） */
  rulesBlockId: string
  /** 回收归档层（段撞预算时迁出的最旧条目落这里）；留空 ⇒ `<workspaceDir>/docs/agents-md-archive.md` */
  archivePath: string
  /** 回收的**目标余量**（字节）：迁到余量回到这个数才停；缺省 1024（只求「刚好放下」会让下次立刻又撞线） */
  recycleReserveBytes: number
  /**
   * 受保护条目的匹配子串（2026-10-14 加）：命中的条目**永不被回收迁出**。
   *
   * 存在理由是一次实测——纯 FIFO 会把「报时前必读时钟」「交付进正文」这类**高频核心纪律**
   * 一并迁走，后果是**静默行为退化**（不再进每轮注入，而报告里那句还是 `stopped:'fits'`，成功）。
   * 重要性**不可由程序推断**（那是判断代填）⇒ 只能由主体显式声明。留空 = 不保护（行为与旧版一致）。
   */
  pinnedPatterns: string[]
  /**
   * 外生接受位（2026-10-17）：`confirm` 写盘前先过闸（冻结账 + 注入器 + 良性对照）。
   * 缺省**开**。置 `false` 只在**闸门本身出问题**时用，且须在同一次改动里写明理由。
   */
  acceptanceGate: boolean
  /** 覆盖旧件 `dsh-agent-self-test` 的 dataDir（留空 ⇒ `<DSH_HOME>/agent-self-test`） */
  selfTestDataDir: string
  /** 覆盖旧件 `dsh-agent-evolve` 的 dataDir（留空 ⇒ `<DSH_HOME>/.evolve`） */
  evolveDataDir: string
  /** modeltest 工作目录（评测轮用） */
  modeltestDir: string
  pythonBin: string
  evalTimeoutMs: number
  /** finding 证据阈值（缺省） */
  findingThreshold: number
  /** 只在主会话采证 */
  mainSessionOnly: boolean
  /** finding 浮现时主动投递通知 */
  notifyOnFinding: boolean
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  workspaceDir: z.string().default(''),
  rulesFile: z.string().default('AGENTS.md'),
  maxBytes: z.number().default(64800),
  rulesBlockId: z.string().default('self-test'),
  /**
   * 外生接受位（2026-10-17 · 设计 `docs/design/exogenous-acceptance-gate.md`）。
   *
   * `confirm` 写盘前先过闸：冻结账（写规则**之前**落盘且只读）+ 注入器（对注入样本红）
   * + 良性对照（同位置同表面角色，必须绿）。缺省**开**——它是我唯一能装在自己控制之外的接受位。
   *
   * 置 `false` 只在**闸门本身出问题**时用，且必须在同一次改动里写明理由
   * （关掉它 = 回到纯内生接受环 ⇒ 论文的信息论下界 α+β ≥ 1−TV 重新适用）。
   */
  acceptanceGate: z.boolean().default(true),
  archivePath: z.string().default(''),
  recycleReserveBytes: z.number().default(1024),
  pinnedPatterns: z.array(z.string()).default([]),
  selfTestDataDir: z.string().default(''),
  evolveDataDir: z.string().default(''),
  modeltestDir: z.string().default(''),
  pythonBin: z.string().default('python'),
  evalTimeoutMs: z.number().default(1500000),
  findingThreshold: z.number().default(3),
  mainSessionOnly: z.boolean().default(true),
  notifyOnFinding: z.boolean().default(true),
})

const textOut = {
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
  render: (_a: unknown, v: { text: string }) => [{ type: 'text', text: v.text }],
} as const

const tool = (spec: unknown): never => defineTool(spec as never) as never

/** 解析 `DSH_HOME`：环境变量是运行时真源，硬编码只是最后的回退 */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const v = env['DSH_HOME']
  return v !== undefined && v.trim().length > 0 ? v : 'E:/alice/.dsh'
}

/** 受管文件路径：`rulesFile` 含路径分隔符则视为路径本身，否则落到 `<workspaceDir>/<rulesFile>` */
export function resolveRulesPath(config: Config, dshHome: string): string {
  const raw = config.rulesFile.trim()
  const named = raw.length > 0 ? raw : RULES_FILE
  if (named.includes('/') || named.includes('\\')) return named
  const root = config.workspaceDir.trim().length > 0 ? config.workspaceDir.trim() : dirname(dshHome)
  return join(root, named)
}

/**
 * 读文件字节数：**不存在 ⇒ `null`**（与「0 字节」严格区分）。
 *
 * 名字不带 `Rules` 是刻意的——它对**任意**路径都工作（落点表里每个资源都靠它取读数）；
 * 旧名 `readRulesBytes` 会让人以为它只读 `AGENTS.md`。
 */
export function readBytes(filePath: string): number | null {
  if (!existsSync(filePath)) return null
  try {
    return readFileSync(filePath).length
  } catch {
    return null
  }
}

/** 主会话判定（delegationDepth 0 / 缺省 = 主会话） */
function isMainAgent(agent: unknown): boolean {
  if (agent === undefined || agent === null) return true
  const depth = (agent as { session?: { header?: { delegationDepth?: number } } }).session?.header?.delegationDepth
  return depth === undefined || depth === 0
}

/**
 * 写盘（备份 + tmp + rename）；**只有 `ok: true` 才允许调用**。
 *
 * 名字不带 `Rules`：它是**通用整文件写原语**（原子替换 + best-effort 备份）——
 * `block` 落点写完段后的整文件、`file` 落点的整文件都走它。备份名取**原名**，
 * 便于事后分辨备份的是哪份文件（旧版硬编码 `AGENTS.md.bak-`，写第二份文件时会误标）。
 */
function commitFileWrite(filePath: string, content: string, backupDir: string): void {
  try {
    if (existsSync(filePath)) {
      mkdirSync(backupDir, { recursive: true })
      const base = filePath.split(/[\\/]/).pop() ?? 'file'
      const bak = join(backupDir, base + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-'))
      writeFileSync(bak, readFileSync(filePath, 'utf8'), 'utf8')
    }
  } catch {
    /* 备份是 best-effort：checkpoint 是主安全网 */
  }
  const tmp = filePath + '.tmp'
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, filePath)
  } catch (err) {
    // 失败路径尽力清理临时文件（rename 失败时 tmp 往往已写出；写 tmp 自身失败时也可能留下残片）。
    try {
      unlinkSync(tmp)
    } catch {
      /* tmp 不存在 / 已不可删：保留原始写入错误，不掩盖它 */
    }
    throw err
  }
}

/** 写入结果的呈现文本（added / exists / replaced / 四类拒绝都当场可见） */
function describeWrite(outcome: WriteOutcome): string {
  if (outcome.ok) {
    if (outcome.action === 'exists') return '该规则已在块内（幂等跳过，一字未写）'
    return (outcome.action === 'replaced' ? '已替换块内容' : '已新增 1 条') + '（余量 ' + String(outcome.headroom) + ' 字节）'
  }
  return '未写入：' + outcome.reason + '——' + outcome.detail
}

/**
 * 按落点写盘（**唯一写原语的唯一调用点**）——`block` 走标记段 + 预算裁决，`file` 走整文件。
 *
 * 导出是为了可离线测（薄 I/O 层，不依赖插件上下文）：判据是「盘上文件真的变了」，
 * 这条判据只能对真实文件系统断言。
 */
export function applySink(sink: ResourceSink, backupDir: string): string {
  if (sink.mode === 'block') {
    const full = existsSync(sink.path) ? readFileSync(sink.path, 'utf8') : ''
    const write = applyBlockSet(full, { blockId: sink.blockId, inner: sink.content, maxBytes: sink.maxBytes })
    if (write.ok) commitFileWrite(sink.path, write.content, backupDir)
    return describeWrite(write)
  }
  commitFileWrite(sink.path, sink.content, backupDir)
  return '已整文件写入（' + String(byteLength(sink.content)) + ' 字节；**无预算裁决**——它不是注入面）'
}

/**
 * 落点表 → 预算读数（**遍历落点表**，不硬编码资源名——加资源时这里自动跟上）。
 *
 * `sinkOf(env, id, '')` 只取路径与上限：读数不关心内容（传空串是刻意的——
 * 免得为了报字节数把整份文件内容读进内存）。
 */
export function artifactsOf(env: SinkEnv): ArtifactStat[] {
  const out: ArtifactStat[] = []
  for (const id of SINK_RESOURCE_IDS) {
    const sink = sinkOf(env, id, '')
    if (sink === null) continue
    out.push({ id, path: sink.path, bytes: readBytes(sink.path), maxBytes: sink.maxBytes })
  }
  return out
}

/**
 * 候选选择段（P4 的**接入点**）：把最近两代的三要素喂给合成判据。
 *
 * ⚠ 三处刻意的诚实：
 * - **噪声读数传 `null`**：本件每代只评测一次 ⇒ **给不出「带」**（TEB 的判据建立在四次冻结
 *   重评之上）。于是裁决按判据如实报「不可比」——**这恰恰是想要的结论**：单次分数差
 *   不构成选择依据（拿它选候选就是 TEB 点名的那个错）；
 * - **阈值来自参数**：不给就报「未给判据 ⇒ 不裁」（价值取舍不代填，§2.4）；
 * - **成本读数取轮次墙钟**（`RunState.at → doneAt`）：它是可测的代理，不是 §5.32 的时段价
 *   （时段价是**纪律**，本件读不到）——口径写在这里，免得读者以为是时段成本。
 */
export function choiceLines(
  gens: readonly { gen: number; ability?: number }[],
  store: EvolveStore,
  minGainPerCost: number | undefined,
): string[] {
  if (gens.length < 2) return ['候选选择：代不足两代 ⇒ 无从比较']
  if (minGainPerCost === undefined) {
    return ['候选选择：未给判据（`minGainPerCost`）⇒ **不裁**——「多少增益配得上多少代价」是价值取舍，本件不代填']
  }
  const runs = store.listRuns()
  const costOf = (gen: number): number | null => {
    const r = runs.find((x) => x.gen === gen && x.doneAt !== undefined)
    if (r?.doneAt === undefined) return null
    const ms = Date.parse(r.doneAt) - Date.parse(r.at)
    return Number.isFinite(ms) && ms >= 0 ? ms : null
  }
  const prev = gens[gens.length - 2]
  const cur = gens[gens.length - 1]
  // 显式守卫：`noUncheckedIndexedAccess` 下索引类型含 undefined——逻辑上前面已保证两代，
  // 但**类型层也要说出来**（否则 tsc 报错，而 emit 仍发生 ⇒ 测试照跑，容易漏看）
  if (prev === undefined || cur === undefined) return ['候选选择：取不到最近两代 ⇒ 无从比较']
  const verdict = compareCandidates(
    { id: 'gen' + String(prev.gen), performance: prev.ability ?? null, costMs: costOf(prev.gen), noisy: null },
    { id: 'gen' + String(cur.gen), performance: cur.ability ?? null, costMs: costOf(cur.gen), noisy: null },
    { minGainPerCost },
  )
  return [
    '候选选择（最近两代 · 三要素）：性能=评测分 · 成本=轮次墙钟（非时段价）· 噪声=**不可得**（本件每代只评测一次，给不出带）',
    '  ' + describeChoice(verdict),
  ]
}

/**
 * 追加回收归档（**只追加**，一条一行）。归档层的唯一写者就是本件（语义文档 §5.6）。
 *
 * 顺序语义：调用方**先归档、后写 AGENTS.md**。归档抛错时段还没动 ⇒ 状态一致；
 * 反过来就成了「条目已迁出但无处可寻」。反向失败（归档成功、写段失败）只产生重复——
 * **宁可重复，不可丢失**（同 `upsertRuleBlock` 的方向性）。
 */
/**
 * 数 `rulesBlockId` 段内**当前规则条数**（2026-10-29 加）。
 *
 * 为什么需要：`daysSinceConfirmed` 测的是「最新一条 confirmed 假设的 `updatedAt`」，**不是写段时刻**。
 * 没有这个读数，「最后 confirm 38 天前」会被读成「段里有一堆 38 天前写的规则」——而 2026-10-29 实测
 * 段内 **0 条**（规则已迁去正文，见台账 `lh-2b453836`）。两个读数同时在，才答得出
 * 「布线环是没跑」还是「跑了但产物被搬走了」。
 *
 * 口径与写入端**同体**：复用同一份 `splitEntries`，并同样剥掉回收指针行
 * （指针是**状态**不是条目——写入端 `applyRuleUpsertWithRecycle` 就是这么分的）。
 * 段读不到 / 块定义不存在 ⇒ `null`（**不是 0**：「段空」与「段读不到」必须分得开）。
 */
function countRulesInBlock(path: string, blockId: string): number | null {
  try {
    if (!existsSync(path)) return null
    const full = readFileSync(path, 'utf8')
    const block = findBlock(blockId)
    if (block === undefined) return null
    const inner = extractBlockInner(full, block)
    if (inner === undefined) return null
    return splitEntries(inner).filter((line) => !line.startsWith(RECYCLE_POINTER_PREFIX)).length
  } catch {
    // 观测绝不反噬主流程（§5.22）：读段失败只让读数缺席，不让状态查询本身失败
    return null
  }
}

/**
 * 载体（受管注入面文档）的**最后修改时刻**，ISO；读不到 ⇒ `null`（2026-11-03 · lh-32790460）。
 *
 * 为什么需要第二个时刻：`stalenessOf` 报的「最后 confirm」量的是**假设被裁决**的时刻，
 * 而布线（认知写进 AGENTS.md 正文 / 技能 / 记忆）那条路径**不经过 confirm**。
 * 2026-11-03 实测分离：`h-mvzxyz4w-1` 的内容当天才写进 AGENTS.md §3.4 正文，而它的
 * confirm 停在 43 天前 ⇒ 旧读数「最后布线 43 天前」把「今天布过线」说成「43 天没布线」。
 *
 * ⚠ 它量的是「文件被碰过」——改个错别字也算，所以**不等于布了线**。两个读数并列，
 * 判断（「布线环是没跑还是跑了被搬走」）归读的人，本函数不替他下结论。
 */
function statMtimeIso(path: string): string | null {
  try {
    if (!existsSync(path)) return null
    return statSync(path).mtime.toISOString()
  } catch {
    return null
  }
}

function appendArchive(archivePath: string, entries: readonly string[], blockId: string): void {
  const date = new Date().toISOString().slice(0, 10)
  const body = entries.map((e) => '- [' + date + ' · ' + blockId + '] ' + e).join('\n')
  mkdirSync(dirname(archivePath), { recursive: true })
  const header = existsSync(archivePath)
    ? ''
    : '# AGENTS.md 受管段 · 回收归档\n\n'
      + '> 由 `dsh-agent-self-rewrite` v0.6.0 起自动追加：累积段撞字节预算时，从**最旧**一端迁出的条目落在此处。\n'
      + '> 段内留有一行指针指向本文件。**只追加**，不修改既有行。\n\n'
  appendFileSync(archivePath, header + body + '\n', 'utf8')
}

/** 归档层体量读数（§5.22：机制必须自证——「归档多大、装了几条」要现算可答，不靠考古） */
export function readArchiveStats(archivePath: string): { bytes: number; entries: number } | null {
  if (!existsSync(archivePath)) return null
  try {
    const text = readFileSync(archivePath, 'utf8')
    return {
      bytes: Buffer.byteLength(text, 'utf8'),
      entries: text.split('\n').filter((line) => line.startsWith('- [')).length,
    }
  } catch {
    return null // 读不到 ≠ 为空：返回 null，由调用方区分呈现
  }
}

/** 回收结果的呈现文本（I11：回收不许静默——迁了几条、去了哪、达没达安全区都要看得见） */
function describeRecycle(write: RecycleWriteOutcome, archivePath: string): string {
  if (write.outcome.ok) {
    if (write.recycled.length === 0) return describeWrite(write.outcome)
    const tight = write.stopped === 'tight' ? '；⚠ 余量仍未回到目标区（已尽力：只迁放得下所需的最少条数）' : ''
    const kept = write.pinnedRemaining !== undefined && write.pinnedRemaining > 0
      ? '；' + String(write.pinnedRemaining) + ' 条受保护未迁'
      : ''
    return '已新增 1 条（余量 ' + String(write.outcome.headroom) + ' 字节）· **回收 ' + String(write.recycled.length)
      + ' 条**最旧规则至 ' + archivePath + '（段内留指针' + kept + '）' + tight
  }
  const why = write.stopped === 'exhausted' ? '（已试回收：迁到只剩 1 条仍放不下——正文本体吃掉了全部余量）' : ''
  return describeWrite(write.outcome) + why
}

/**
 * 自改写引擎对外服务（life-core 感知圈驱动方注入消费）——**停滞信号的送达通道**。
 *
 * 存在理由（2026-10-15）：引擎实测停滞 24 天而**没有入口**把它送到我眼前（同一条链上的
 * `evolution-core` 有感知圈联动、本件没有）⇒ 只能靠我主动查 `rewrite_status`，而「没人推」
 * 正是停滞的成因。本服务把停滞读数做成**可被拉取的载荷**（只在感知圈到期时拉一次，
 * 不进每轮注入 ⇒ 零常驻开销）。
 */
export interface SelfRewriteService {
  /** 拉一次停滞快照；库不可读 / disabled ⇒ `null`（消费方容错跳过，不报错） */
  snapshot(): Promise<SelfRewriteSnapshot | null>
  name: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 自改写引擎服务（dsh-agent-self-rewrite 提供；可选，未挂载时消费方容错跳过） */
    selfRewrite?: SelfRewriteService
  }
}

export function apply(ctx: Context, config: Config): void {
  const dshHome = resolveDshHome()
  const rulesPath = resolveRulesPath(config, dshHome)
  // 回收归档层（§5.6）：缺省落在与受管文件同一工作区的 docs/ 下
  const workspaceRoot = config.workspaceDir.trim().length > 0 ? config.workspaceDir.trim() : dirname(dshHome)
  const archivePath = config.archivePath.trim().length > 0
    ? config.archivePath.trim()
    : join(workspaceRoot, 'docs', 'agents-md-archive.md')
  /** 段内指针行里的归档路径：相对受管文件所在目录、正斜杠（指针行占的是**段内字节**，越短越好） */
  const relArchive = relative(dirname(rulesPath), archivePath).split(sep).join('/')
  const paths: LegacyPaths = resolveLegacyPaths(dshHome, {
    selfTestDataDir: config.selfTestDataDir.trim() || undefined,
    evolveDataDir: config.evolveDataDir.trim() || undefined,
  })
  const roundConfig: RoundConfig = {
    modeltestDir: config.modeltestDir,
    workspaceDir: config.workspaceDir.trim().length > 0 ? config.workspaceDir.trim() : dirname(dshHome),
    dshHome,
    pythonBin: config.pythonBin,
    evalTimeoutMs: config.evalTimeoutMs,
  }
  /** 落点解析环境（**唯一构造点**）：路径在这里解析一次，落点表只消费结果 */
  const sinkEnv: SinkEnv = {
    rulesPath,
    modeltestDir: config.modeltestDir,
    maxBytes: config.maxBytes,
  }
  const store = new EvolveStore(paths.evolveDir, config.modeltestDir, '', '')

  const resolveParentAgent = (): Agent => {
    const pinned = ctx.agents.list().length > 0 ? undefined : undefined
    const picked = selectParentAgent('', pinned, ctx.agents.list() as Agent[])
    if ('error' in picked) throw new Error(picked.error)
    return picked.agent
  }

  // ---------- 探针引擎（被动采证；回调包 guarded——逃逸异常会直接杀死宿主） ----------
  const engine = createProbeEngine({
    paths,
    enabled: config.enabled,
    mainSessionOnly: config.mainSessionOnly,
    notifyOnFinding: config.notifyOnFinding,
    isMainAgent,
    notifyFinding: (agent, text) => {
      // reenter 修复：事件回调内同步 send 会触发 session.append reenter ⇒ setImmediate 延迟投递
      setImmediate(() => {
        try {
          const message = createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'dsh-agent-self-rewrite' },
          })
          ;(agent as { send?: (m: unknown, s: string, w: boolean) => void }).send?.(message, 'next-step', true)
        } catch (err) {
          ctx.logger('dsh-agent-self-rewrite').warn('finding 通知发送失败：' + String(err))
        }
      })
    },
    readLifeLog: () => readLifeLogLines(),
    trace: (line) => ctx.logger('dsh-agent-self-rewrite').info(line),
  })

  ctx.on('tools/result', (exec, result) => {
    try {
      engine.handle(exec, result)
    } catch (err) {
      // 观测绝不反噬主流程（§5.24）：采证失败只留痕，不抛出
      ctx.logger('dsh-agent-self-rewrite').warn('采证失败：' + String(err))
    }
  })

  // ---------- ① rewrite_status ----------
  ctx.tools.register(tool({
    name: 'rewrite_status',
    description: '自改写引擎状态：受管文件字节预算 / 假设库四态计数 / 待裁决 finding / 锚点链 / 未收尾评测轮 / 孤儿。只读，不写任何东西。'
      + '「读不到」与「为空」在输出里严格区分（账本不可读时锚点报「未知」，不报 0）。',
    parameters: {},
    output: textOut,
    async execute() {
      const report = buildStatus({
        selfTest: loadSelfTestState(paths),
        ledger: loadLedger(paths),
        runs: listRuns(paths),
        artifacts: artifactsOf(sinkEnv),
        rulesInBlock: countRulesInBlock(rulesPath, config.rulesBlockId),
        carrierWriteAt: statMtimeIso(rulesPath),
      }, new Date())
      const lines = [report.text]
      const state = loadSelfTestState(paths)
      if (state.ok) {
        const findings = state.value.hypotheses.filter((h) => h.status === 'finding')
        lines.push('待裁决 finding：' + String(findings.length)
          + (findings.length > 0 ? '\n' + findings.map((h) => '  ⚠ [' + h.id + '] ' + h.statement).join('\n') : ''))
      }
      const orphans = listOrphans(store, 3)
      lines.push('孤儿 run：' + String(orphans.length) + (orphans.length > 0 ? '\n' + orphans.map((o) => '  · ' + o).join('\n') : ''))
      lines.push('受管标记段：' + MANAGED_BLOCKS.map((b) => b.id).join(' / ') + '（累积写入 → ' + config.rulesBlockId + '）')
      const archive = readArchiveStats(archivePath)
      lines.push('回收归档：' + relArchive + '（' + (archive === null
        ? '尚未产生——累积段还没撞过预算'
        : String(archive.entries) + ' 条 / ' + String(archive.bytes) + ' 字节') + '）')
      return { text: lines.join('\n') }
    },
  }))

  // ---------- ② rewrite_hypothesis ----------
  ctx.tools.register(tool({
    name: 'rewrite_hypothesis',
    description: '自我假设库：action=add 登记一条可证伪假设（插件在真实工具调用中被动采证）/ fulfill 兑现一条使能型声明 / refine 细化判据后重新采证 / archive 淘汰（**保留条目**，只改状态）/ purge **永久删除**（默认干跑；用于清理验收探针——它们会污染「最后采证」读数）/ list 列出（含方向判定与极性体检）。⚠ 使能型声明（add 时给 deps）：用于「改日志、修判据」一类**不改变即时读数**却让后续诊断成为可能的改动——它不进 active、不靠证据，靠依赖路径兑现；未兑现的会出现在 rewrite_status 的承诺面。',
    parameters: {
      action: { type: 'string', description: 'add（缺省）| fulfill | refine | archive | purge | list' },
      id: { type: 'string', description: 'fulfill / refine / archive / purge 时的假设 id' },
      apply: { type: 'boolean', description: 'purge：缺省 false = 干跑只报将删什么；true 才真删（删数据不可逆，会留痕到 purge-trace.jsonl）' },
      statement: { type: 'string', description: 'add：可证伪陈述' },
      prediction: { type: 'string', description: 'add：可观测预测（使能型声明无可观测预测 ⇒ 填「（使能型声明）」占位）' },
      kind: { type: 'string', description: 'add：探针类型 tool-failure-rate | read-repeat | plan-before-action | probe-before-action | claim-vs-evidence | enabling（给 deps 时缺省即 enabling）' },
      threshold: { type: 'number', description: 'add：finding 证据阈值（缺省插件配置；使能型声明不靠证据 ⇒ 填 0）' },
      polarity: { type: 'string', description: 'violation-refutes（主张「我会做 X」）| violation-supports（「我倾向做 X」）；不填按探针取默认并写入数据' },
      deps: { type: 'array', description: 'add（使能型声明）：这条改动支撑的后续动作，**必填且非空**——它是该声明唯一的可证伪判据（空 deps 会被拒登记，因为会变成永真声明）', items: { type: 'string' } },
      refs: { type: 'array', description: 'fulfill：兑现的证据指针（path:line / 提交号 / 工具名）', items: { type: 'string' } },
      status: { type: 'string', description: 'list：状态过滤（active | finding | confirmed | refuted | archived | pending）' },
      newStatement: { type: 'string', description: 'refine：新陈述' },
      newThreshold: { type: 'number', description: 'refine：新阈值' },
      resolution: { type: 'string', description: 'fulfill / refine / archive：说明' },
    },
    output: textOut,
    async execute(args: { action?: string; id?: string; statement?: string; prediction?: string; kind?: string; threshold?: number; polarity?: string; status?: string; newStatement?: string; newThreshold?: number; resolution?: string; deps?: string[]; refs?: string[]; apply?: boolean }) {
      const action = (args.action ?? 'add').trim()
      const state = requireHypotheses(paths)

      if (action === 'list') {
        const rows = enrich(state, args.status)
        if (rows.length === 0) return { text: '自我假设库为空——先 rewrite_hypothesis(action=add) 登记一条可证伪猜想。' }
        const suspects = rows.filter((r) => r.polaritySuspect).length
        // 论文 TEB（arXiv:2610.15055v1）：超出量在噪声带内 ⇒ 不报为进化。
        // 本引擎的对应物：判定在分半带内 ⇒ 不足以报为 finding（**只报不拦**，§2.4 判断不可代填）。
        const unstable = rows.filter((r) => r.stability.unstable).length
        const head = (suspects > 0 ? '⚠ 极性存疑 ' + String(suspects) + ' 条（状态标「成立」但证据方向非纯支持）\n' : '')
          + (unstable > 0 ? '⚠ 判定在带内 ' + String(unstable) + ' 条（分半复核给出不同方向——按 TEB 判据不足以报为 finding）\n' : '')
        return {
          text: head + '自我假设库（' + String(rows.length) + '）\n' + rows.map((h) =>
            (h.status === 'finding' ? '⚠FINDING' : h.status === 'confirmed' ? '✓' : h.status === 'refuted' ? '✗' : h.status === 'pending' ? '⏳' : '·')
            + ' [' + h.id + '] ' + h.statement
            + '\n   探针 ' + h.probe.kind + '（极性 ' + String(h.probe.polarity ?? '默认') + '）| 证据 ' + String(h.evidence.length) + '/' + String(h.threshold)
            + ' | 方向 ' + h.direction.direction + '（支持 ' + String(h.direction.support) + '/反对 ' + String(h.direction.refute) + '）| ' + h.status
            + '\n   ' + domainLine(h.probe.kind)
            + (h.stability.unstable
              ? '\n   ⚠ ' + h.stability.text + (h.stability.notes.length > 0 ? '｜' + h.stability.notes.join('｜') : '')
              : '')).join('\n'),
        }
      }

      if (action === 'fulfill') {
        if (args.id === undefined) return { text: 'fulfill 需要 id' }
        const h = fulfillHypothesis(state, {
          id: args.id,
          ...(args.refs !== undefined ? { refs: args.refs } : {}),
          ...(args.resolution !== undefined ? { note: args.resolution } : {}),
        })
        saveHypotheses(paths, state)
        return { text: '✓ 已兑现 [' + h.id + ']（使能型声明 → confirmed）｜依赖路径：' + (h.enabling?.deps ?? []).join(' / ') }
      }

      if (action === 'archive') {
        if (args.id === undefined) return { text: 'archive 需要 id' }
        const h = state.hypotheses.find((x) => x.id === args.id)
        if (h === undefined) return { text: '假设不存在：' + args.id }
        h.status = 'archived'
        h.updatedAt = new Date().toISOString()
        h.resolution = args.resolution ?? 'archived'
        saveHypotheses(paths, state)
        return { text: '已淘汰 [' + h.id + ']（archived）' }
      }

      if (action === 'purge') {
        if (args.id === undefined) return { text: 'purge 需要 id' }
        const target = state.hypotheses.find((x) => x.id === args.id)
        if (target === undefined) return { text: '假设不存在：' + args.id }
        const evCount = (target.evidence ?? []).length
        // 删数据不可逆（§2.2 三类之一）⇒ **默认干跑**：先看清影响面，再显式 apply。
        if (args.apply !== true) {
          return {
            text: '干跑（未改动）：将**永久删除** [' + target.id + ']（' + target.status + '，证据 ' + String(evCount) + ' 条）\n  '
              + target.statement.slice(0, 160)
              + '\n  用途：清理**验收探针**——它们的证据会污染「最后采证」读数（取最大值，不可回退）。'
              + '\n  真实假设不该删（证据是历史）；确认后加 apply=true 执行。',
          }
        }
        const removed = purgeHypothesis(state, args.id)
        if (removed === null) return { text: '删除失败：假设不存在（并发改动？）：' + args.id }
        saveHypotheses(paths, state)
        const tracePath = join(dirname(paths.selfTestFile), 'purge-trace.jsonl')
        let traced = false
        try {
          appendFileSync(tracePath, JSON.stringify({
            at: new Date().toISOString(), id: removed.id, status: removed.status,
            evidence: (removed.evidence ?? []).length, statement: removed.statement,
          }) + '\n', 'utf8')
          traced = true
        } catch {
          // 留痕失败**不阻断**删除（观测不反噬 §5.22）——但必须在返回值里说，否则「删了没留痕」无人知
          traced = false
        }
        return {
          text: '已永久删除 [' + removed.id + ']（含证据 ' + String((removed.evidence ?? []).length) + ' 条）'
            + '｜留痕：' + (traced ? tracePath : '⚠ 写失败（删除已完成，但留痕缺失）'),
        }
      }

      if (action === 'refine') {
        if (args.id === undefined) return { text: 'refine 需要 id' }
        const h = state.hypotheses.find((x) => x.id === args.id)
        if (h === undefined) return { text: '假设不存在：' + args.id }
        h.status = 'active'
        if (args.newStatement !== undefined) h.statement = args.newStatement
        if (args.newThreshold !== undefined) h.threshold = args.newThreshold
        h.evidence = []
        h.updatedAt = new Date().toISOString()
        h.resolution = args.resolution ?? 'refined, re-collecting evidence'
        saveHypotheses(paths, state)
        return { text: '已细化 [' + h.id + ']：判据更新，旧证据清空，重新采证' }
      }

      const enabling = args.deps !== undefined
      if (args.statement === undefined || args.prediction === undefined || (args.kind === undefined && !enabling)) {
        return { text: 'add 需要 statement / prediction / kind（使能型声明给 deps 时可省 kind）' }
      }
      const added = addHypothesis(state, {
        statement: args.statement,
        prediction: args.prediction,
        kind: (enabling ? 'enabling' : args.kind) as Parameters<typeof addHypothesis>[1]['kind'],
        threshold: args.threshold ?? (enabling ? 0 : config.findingThreshold),
        ...(args.polarity !== undefined ? { polarity: args.polarity as Parameters<typeof addHypothesis>[1]['polarity'] } : {}),
        ...(enabling ? { enabling: { deps: args.deps ?? [] } } : {}),
      })
      saveHypotheses(paths, state)
      const clusterSuffix = added.clusterNote.length > 0 ? '\n' + added.clusterNote : ''
      // 探针域提示（2026-10-28）：**只提示不拦截** —— 语义判断不可靠，拒绝会让人转向绕过。
      const hints = enabling ? [] : domainHints(added.hypothesis.probe.kind, args.statement ?? '')
      const hintSuffix = hints.length > 0 ? '\n' + hints.join('\n') : ''
      return {
        text: enabling
          ? '已登记使能型声明 [' + added.hypothesis.id + ']（pending，待兑现）｜依赖路径：' + (args.deps ?? []).join(' / ')
            + '\n⚠ 它**不进 active**（探针不采它，也不计入采证链读数）：兑现时 rewrite_hypothesis(action=fulfill, id=...)；未兑现的会出现在 rewrite_status 的承诺面。' + clusterSuffix
          : '已登记 [' + added.hypothesis.id + ']（active，阈值 ' + String(added.hypothesis.threshold) + '）——插件开始被动采证。' + clusterSuffix + hintSuffix,
      }
    },
  }))

  // ---------- ③ rewrite_verdict（唯一写 AGENTS.md 的入口） ----------
  ctx.tools.register(tool({
    name: 'rewrite_verdict',
    description: '裁决 finding 并当场布线——**唯一写 AGENTS.md 标记段的入口**。verdict=confirm（需 finding）会按 ruleDraft 累积写入并生成记录；refute 淘汰；refine 细化后重新采证；**confounded = 证据不足或无法隔离归因**（独立态，不逼你在 confirm/refute 之间二选一；非终态，补足证据后可再裁）。'
      + '裁决前用 polarity.ts 算证据方向，动作与方向相悖时返回护栏提示（**只提示不阻断**，决策权归主体）。超预算一律拒写，绝不截断。'
      + '**带 ruleDraft 的 confirm 必须给 `regression`**（回归面：这条规则会让哪些现在做对的事变坏）；缺则裁决不发生。',
    parameters: {
      id: { type: 'string', required: true, description: '假设 id' },
      verdict: { type: 'string', required: true, description: 'confirm | refute | refine | confounded（confounded = 无法归因，需在 resolution 说明为何证据不足或哪几处改动纠缠在一起）' },
      ruleDraft: { type: 'string', description: 'confirm 时：要写入 AGENTS.md 的规则文本' },
      regression: { type: 'string', description: 'confirm 且有 ruleDraft 时**必填**：这条规则会让哪些**现在做对的事变坏**（回归面）。想不出也要写「未发现」——空着与「想了没发现」是两件事。' },
      newStatement: { type: 'string', description: 'refine：新陈述' },
      newThreshold: { type: 'number', description: 'refine：新阈值' },
      polarity: { type: 'string', description: '修正极性：violation-refutes | violation-supports' },
      resolution: { type: 'string', description: '裁决记录' },
    },
    output: textOut,
    async execute(args: { id: string; verdict: Verdict; ruleDraft?: string; regression?: string; newStatement?: string; newThreshold?: number; polarity?: string; resolution?: string }) {
      // ★ 外生接受位**先行**（2026-11-03 · t-366b5933「验收优先于 Teacher」）
      //
      // 顺序为什么是承重的：闸门原先在 `applyVerdict` **之后**跑，被拒时状态已落盘
      // ⇒ 留下「假设 confirmed、规则却不在 AGENTS.md」的脏状态（Accepted ≠ effective）。
      // 权威顺序是「验收优先于 Teacher」：确定性层说不行 ⇒ **裁决不发生**，
      // 而不是「裁决发生了，只是布线被拦」。
      const draft = args.ruleDraft
      const wantsWiring = args.verdict === 'confirm' && draft !== undefined && draft.trim().length > 0
      // ★ 回归面准入（2026-11-12）。位置刻意在闸门**之前**，与外生接受位同一条原则：
      // 确定性层说不行 ⇒ **裁决不发生**，而不是「裁决发生了、只是少一个字段」。
      // 来源：FGSE（arXiv:2611.14326）三组探针里的 R(h)。只借这一件——另外两组要可执行
      // verifier，我没有；回归面是**提问**，纯推理可答（记忆 f59228e1 有完整判断）。
      // 判断型字段禁默认值：允许答「未发现」，但空着 ≠ 想了没发现，前者是没想，必须拒。
      if (missingRegression(args.verdict, args.ruleDraft, args.regression)) {
        return {
          text: '⛔ **缺回归面**：带 ruleDraft 的 confirm 必须给 `regression` —— 一句话说清这条规则'
            + '**会让哪些现在做对的事变坏**。\n'
            + '想不出也要写「未发现」：空着 = 没想，写「未发现」= 想了但没有——这两件事必须可区分'
            + '（判断型字段禁默认值）。\n\n'
            + '**本次裁决未发生**（假设状态未改动，规则未写入 AGENTS.md）。补上 `regression` 重新 confirm 即可。',
        }
      }
      let gateBypassed = false
      if (wantsWiring && draft !== undefined) {
        if (config.acceptanceGate) {
          const decision = runGate(dshHome, args.id, draft)
          try {
            appendFileSync(
              join(dshHome, 'acceptance-gate-trace.jsonl'),
              gateTraceLine(args.id, decision, new Date().toISOString()) + '\n',
              'utf8',
            )
          } catch {
            // 轨迹落盘失败不阻断（观测绝不反噬主流程），但下一行的「没留痕」是已知盲区
          }
          if (!decision.accepted) {
            return {
              text: '⛔ **外生接受位拒绝**（' + decision.stage + '）：' + decision.reason
                + '\n\n**本次裁决未发生**——闸门在状态变更之前跑，假设状态未改动，规则未写入 AGENTS.md。'
                + '修正后重新 confirm 即可（不是「再试一次」，是「按拒因改完再走」）。'
                + '\n冻结账形态：`<DSH_HOME>/acceptance-sealed/<ruleId>.json`；设计见 `docs/design/exogenous-acceptance-gate.md`',
            }
          }
        } else {
          // 开关关闭 ⇒ **验收没有优先于 Teacher**。不禁止（紧急时可能需要），
          // 但**不许静默**：留痕 + 输出带警告 ⇒ 绕过本身可审。
          gateBypassed = true
          try {
            appendFileSync(
              join(dshHome, 'acceptance-gate-trace.jsonl'),
              JSON.stringify({ at: new Date().toISOString(), ruleId: args.id, accepted: null, stage: 'bypassed', reason: 'config.acceptanceGate=false' }) + '\n',
              'utf8',
            )
          } catch {
            // 同上：留痕失败不阻断，但那条「本轮未过闸」的警告仍会出现在输出里
          }
        }
      }

      const state = requireHypotheses(paths)
      const outcome = applyVerdict(state, {
        id: args.id,
        verdict: args.verdict,
        ...(args.ruleDraft !== undefined ? { ruleDraft: args.ruleDraft } : {}),
        ...(args.newStatement !== undefined ? { newStatement: args.newStatement } : {}),
        ...(args.newThreshold !== undefined ? { newThreshold: args.newThreshold } : {}),
        ...(args.polarity !== undefined ? { polarity: args.polarity as Parameters<typeof applyVerdict>[1]['polarity'] } : {}),
        ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
        ...(args.regression !== undefined ? { regression: args.regression } : {}),
      })
      saveHypotheses(paths, state)

      let wired = ''
      if (outcome.needsWiring && args.ruleDraft !== undefined) {
        const full = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : ''
        const pointerFor = (n: number): string =>
          RECYCLE_POINTER_PREFIX + ' 已回收 ' + String(n) + ' 条至 ' + relArchive + '（' + new Date().toISOString().slice(0, 10) + '）'
        // 受保护条目：主体显式声明的一串子串（留空 ⇒ 不保护任何条目，行为与旧版逐字节一致）
        const pinned = config.pinnedPatterns.length > 0
          ? (entry: string): boolean => config.pinnedPatterns.some((p) => entry.includes(p))
          : undefined
        const write = applyRuleUpsertWithRecycle(full, {
          blockId: config.rulesBlockId,
          draft: args.ruleDraft,
          maxBytes: config.maxBytes,
          pointerFor,
          reserveBytes: config.recycleReserveBytes,
          ...(pinned !== undefined ? { pinned } : {}),
        })
        if (write.outcome.ok && write.outcome.action !== 'exists') {
          // 顺序是刻意的：**先归档、后写段**——归档失败时段还没动，状态一致（§5.6）
          if (write.recycled.length > 0) appendArchive(archivePath, write.recycled, config.rulesBlockId)
          commitFileWrite(rulesPath, write.outcome.content, backupsDir(paths))
        }
        wired = '\n布线：' + describeRecycle(write, relArchive)
      }
      return {
        text: '裁决完成：[' + outcome.hypothesis.id + '] → ' + outcome.hypothesis.status
          + '（证据 ' + String(outcome.hypothesis.evidence.length) + ' 条；方向 ' + outcome.direction.direction + '）'
          + wired
          + (args.regression !== undefined ? '\n回归面已记录：' + args.regression : '')
          + (gateBypassed
            ? '\n⚠ **本轮未过外生接受位**（config.acceptanceGate=false）——规则已写入，但没有任何冻结点为它担保。'
              + '这条警告是刻意的：绕过本身可审，不留痕的绕过才是危险的。'
            : '')
          + (outcome.polarityWarning !== null ? '\n' + outcome.polarityWarning : '')
          + (outcome.emptyRefuteWarning !== null ? '\n' + outcome.emptyRefuteWarning : ''),
      }
    },
  }))

  // ---------- ④ rewrite_evaluate（一个入口管完整轮） ----------
  ctx.tools.register(tool({
    name: 'rewrite_evaluate',
    description: '评测轮：action=init 初始化账本（幂等）/ start 起一代（清理跨代残留 + 重置坏项目 + 渲染配置）/ spawn 派发白纸子智能体 / submit 收尾（扫 child 终态 + 官方评测入账）/ reap 收尸（缺省只预览）/ orphans 列孤儿。',
    parameters: {
      action: { type: 'string', required: true, description: 'init | start | spawn | submit | reap | orphans' },
      runId: { type: 'string', description: 'submit / reap 时的 run id' },
      gen: { type: 'number', description: 'spawn：代数（缺省自动）' },
      task: { type: 'string', description: 'spawn：任务文本覆盖' },
      reason: { type: 'string', description: 'reap：收尸原因' },
      dryRun: { type: 'boolean', description: 'reap：true（缺省）只预览' },
      graceFactor: { type: 'number', description: 'orphans / reap：宽限倍数（缺省 3）' },
    },
    output: textOut,
    async execute(args: { action: string; runId?: string; gen?: number; task?: string; reason?: string; dryRun?: boolean; graceFactor?: number }, exec: { signal: AbortSignal }) {
      const action = args.action.trim()
      if (action === 'init') {
        const r = initLedger(store, roundConfig)
        return { text: '账本已初始化。锚点：' + JSON.stringify(r.anchors) + '\n任务说明书：' + r.candidatePromptFile }
      }
      if (action === 'start') {
        const r = await startRound(store, roundConfig)
        return { text: '一代开始：工作区已重置（清理 ' + r.swept + '），任务书 ' + r.candidatePromptVersion + '，本体规则 ' + r.rulesVersion + '\n工作区：' + r.workspace }
      }
      if (action === 'orphans') {
        const rows = listOrphans(store, args.graceFactor ?? 3)
        return { text: rows.length === 0 ? '无孤儿 run。' : '孤儿 ' + String(rows.length) + ' 条：\n' + rows.map((o) => '· ' + o).join('\n') }
      }
      if (action === 'reap') {
        const r = reapRuns(store, {
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
          ...(args.runId !== undefined ? { runId: args.runId } : {}),
          ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
          ...(args.graceFactor !== undefined ? { graceFactor: args.graceFactor } : {}),
        })
        return { text: (r.dryRun ? '（预览，未写盘）' : '（已写盘）') + '收尸 ' + String(r.reaped.length) + ' 条'
          + (r.reaped.length > 0 ? '：\n' + r.reaped.map((s) => '· ' + s).join('\n') : '') }
      }
      if (action === 'spawn') {
        assertWorkspaceReady(roundConfig)
        const l = store.ensureLedger()
        const gen = args.gen ?? l.generations.length
        const runId = 'gen' + String(gen) + '-' + Date.now().toString(36)
        const rules = store.contentOf(l, 'agent-rules')
        const candidate = args.task ?? store.contentOf(l, 'candidate-prompt')
        const parent = resolveParentAgent()
        // startActivation（v0.12.0 按宿主真实声明修正）：prompt / parent 位于 spec 顶层，
        // 不再包在已不存在的 request 字段里；delivery 是必填字段。
        //   delivery: 'caller' = 只把结果交回调用方，不发父级完成通知。
        // 本工具的 spawn 是「发出去就不管」的语义——结果由后续 submit 扫描子会话判定，
        // 所以不能选 'parent'（那会凭空多出一条完成通知）。
        const started = await ctx.subagents.startActivation({
          provider: 'spawn',
          label: 'rewrite-run-' + String(gen),
          prompt: [{ type: 'text', text: buildTaskPrompt(candidate, rules) }],
          parent,
          signal: exec.signal,
          delivery: 'caller',
        })
        // 本工具不消费 activation.result（判定走 submit 的会话扫描），但必须挂住它的
        // rejection：否则子级失败会变成 unhandledRejection 直接打爆宿主进程。
        void started.result.catch((err: unknown) => {
          ctx.logger('dsh-agent-self-rewrite').warn('rewrite-run ' + runId + ' 子级执行失败：' + String(err))
        })
        recordRun(store, {
          runId,
          gen,
          sessionId: started.childId,
          ...((parent as { id?: string }).id !== undefined ? { parentSessionId: (parent as { id?: string }).id as string } : {}),
          // 预算从**配置**读，不从工具参数收：参数能被随手改，而「同预算」要证明的是
          // 「两次跑用的是同一份配置」。与 `recordRun` 里自动采集的起点快照配对，
          // 两者齐了才叫「同条件」。
          budget: { evalTimeoutMs: roundConfig.evalTimeoutMs },
        })
        return { text: '子智能体已派发：run ' + runId + '（session ' + started.childId + '）\n注意：caller 投递只投递初始 prompt、不发完成通知也不唤醒——须由主会话显式发消息唤醒。' }
      }
      if (action === 'submit') {
        if (args.runId === undefined) return { text: 'submit 需要 runId' }
        const r = await submitRun(store, roundConfig, args.runId, {
          scanChild: makeChildScanner((sid) => ctx.agents.get(sid as SessionId)),
        })
        return { text: 'Ability=' + String(r.ability) + ' Ship=' + String(r.ship) + ' Class=' + r.releaseClass
          + (r.truncated ? '\n⚠ 已标记截断读数（child 无 turn/end）' : '') }
      }
      return { text: '未知 action：' + action + '（可用 init | start | spawn | submit | reap | orphans）' }
    },
  }))

  // ---------- ⑤ rewrite_commit ----------
  ctx.tools.register(tool({
    name: 'rewrite_commit',
    description: '账本资源、锚点与分支：action=edit 写新版本（仅 candidate-prompt 整文件落盘；agent-rules 的 edit 整次拒绝，AGENTS.md 规则只能经 rewrite_verdict 过门后写入）/ commit 浮动版本锚定为账本锚点（不写盘）/ rollback 回滚账本（仅 candidate-prompt 可落盘恢复，AGENTS.md 规则载体不改）/ branch 从既有版本分叉为**账本候选**（不写盘）/ branches 列出全部分支 / merge 把分支 head 认作主干浮动版本（择一，只改账本，不落盘）/ abandon 放弃分支（保留记录）/ borrow 登记跨线索借鉴边 / lineage 查来源与被借鉴。branch→merge→commit 全程只改账本，不把任何资源写到磁盘；只有 candidate-prompt 的 edit/rollback 会写盘。无落点的 composition 如实报「未写盘」。',
    parameters: {
      action: { type: 'string', required: true, description: 'edit | commit | rollback | branch | branches | merge | abandon | borrow | lineage' },
      resource: { type: 'string', description: 'edit：仅 candidate-prompt（agent-rules 必须走 rewrite_verdict；composition 无落点）；branch / lineage：agent-rules | candidate-prompt（composition 无落点）' },
      newContent: { type: 'string', description: 'edit（仅 candidate-prompt）/ branch（任意受支持资源，账本候选）：新内容全文' },
      note: { type: 'string', description: '说明' },
      from: { type: 'string', description: 'branch：分叉点版本号（必须是该资源**已有**的版本——不许凭空造祖先）' },
      branchId: { type: 'string', description: 'merge / abandon：分支 id（来自 branch 或 branches）' },
      version: { type: 'string', description: 'lineage：版本号（缺省用该资源当前浮动版本）' },
      fromResource: { type: 'string', description: 'borrow：借鉴来源的资源（与 toResource 不同即为**跨线索**）' },
      fromVersion: { type: 'string', description: 'borrow：借鉴来源的版本号（必须**已存在**——不许凭空造来源）' },
      toResource: { type: 'string', description: 'borrow：借鉴产物的资源' },
      toVersion: { type: 'string', description: 'borrow：借鉴产物的版本号（必须**已存在**）' },
    },
    output: textOut,
    async execute(args: { action: string; resource?: string; newContent?: string; note?: string; from?: string; branchId?: string; version?: string; fromResource?: string; fromVersion?: string; toResource?: string; toVersion?: string }) {
      const action = args.action.trim()
      if (action === 'edit') {
        if (args.resource === undefined || args.newContent === undefined) return { text: 'edit 需要 resource 与 newContent' }
        const rid = args.resource.trim()
        // 运行时校验（`ResourceId` 是类型，编译后不存在）：未知资源**当场拒绝**，
        // 不许 `as ResourceId` 硬转——那会让 `addVersion` 在账本里造出一个幽灵资源。
        if (!RESOURCE_IDS.includes(rid as ResourceId)) {
          return { text: '未知资源：' + rid + '（可用：' + RESOURCE_IDS.join(' | ') + '）' }
        }
        if (rid === 'agent-rules') {
          // ★ 唯一合法实际写端是 rewrite_verdict 的门控路径（finding → regression → acceptanceGate）。
          // 在 editResource 之前整次拒绝：账本版本/active、资源快照、AGENTS.md、备份、tmp、trace 全不动。
          return {
            text: '⛔ **拒绝**：AGENTS.md 规则只能经 `rewrite_verdict`（finding → regression → acceptanceGate）写入；'
              + '`rewrite_commit(edit, agent-rules)` 不再写规则，也不产生账本版本或落盘副作用。\n'
              + '本次未修改账本、未写 AGENTS.md、未备份、未留 trace。若要提交候选规则请走 `rewrite_verdict`；'
              + '若只是账本层的并存候选实验，可用 `rewrite_commit(action=branch, resource=agent-rules)`（只改账本、不落盘）。',
          }
        }
        const r = editResource(store, sinkEnv, rid as ResourceId, args.newContent, args.note ?? '')
        let wired: string
        if (r.sink !== null) {
          wired = '\n落盘：' + applySink(r.sink, backupsDir(paths))
        } else {
          // **如实告知**：账本版本已产生、盘上不会变。静默通过才是缺陷（P1 修的正是这个形态）。
          wired = '\n落盘：**未写盘**——资源 `' + rid + '` 无落点（账本版本 ' + r.version
            + ' 已产生，盘上不变）。它不是「已实现但没写」，是**未实现**：给它落点会造出第二个写者。'
        }
        const d = r.diff as { added?: number; removed?: number }
        return { text: '编辑完成：' + r.version + '（diff +' + String(d.added ?? 0) + '/-' + String(d.removed ?? 0) + ' 行）' + wired }
      }
      if (action === 'commit') {
        const r = commitOrRollback(store, sinkEnv, false, args.note ?? '')
        return {
          text: '已提交账本，新锚点 ' + r.anchor + '（本次入锚：' + (r.changed.length > 0 ? r.changed.join('、') : '无') + '）'
            + '\n未写盘：commit 只把浮动版本锚定到账本，不把任何资源写到磁盘。',
        }
      }
      if (action === 'rollback') {
        // 快照：commitOrRollback 会先写 ledger（清 active、记 rollbacks），随后才逐个落盘。
        // 若任一 sink 落盘抛错，必须把账本恢复到调用前字节——不把“账本已回滚、文件却没恢复”的半状态留给调用方。
        const ledgerBefore = existsSync(paths.ledgerFile) ? readFileSync(paths.ledgerFile) : null
        const r = commitOrRollback(store, sinkEnv, true, args.note ?? '')
        const lines = [
          '账本已回滚：' + (r.changed.length > 0 ? r.changed.join('、') : '无可回滚的浮动版本')
            + '（规则锚点 ' + r.anchor + (r.rollbackFrom !== undefined ? '，原浮动 ' + r.rollbackFrom : '') + '）',
          '规则载体：AGENTS.md 未写——agent-rules 的唯一合法实际写端是过门控的 rewrite_verdict；rollback 不会写规则文件。',
        ]
        if (r.sinks.length > 0) {
          const done: string[] = []
          let failure: { id: string; reason: string } | null = null
          for (const s of r.sinks) {
            try {
              done.push('  [' + s.id + '] ' + applySink(s, backupsDir(paths)))
            } catch (err) {
              failure = { id: s.id, reason: err instanceof Error ? err.message : String(err) }
              break
            }
          }
          if (failure !== null) {
            let ledgerLine: string
            try {
              if (ledgerBefore !== null) {
                writeFileSync(paths.ledgerFile, ledgerBefore)
              } else if (existsSync(paths.ledgerFile)) {
                unlinkSync(paths.ledgerFile)
              }
              ledgerLine = '账本未回滚：已恢复回滚前的 ledger.json 字节（active / rollbacks 等原样保留）。'
            } catch (restoreErr) {
              ledgerLine = '账本恢复失败：' + (restoreErr instanceof Error ? restoreErr.message : String(restoreErr))
                + '——ledger.json 可能停在已回滚状态，请人工核对。'
            }
            return {
              text: '⛔ **回滚落盘失败**：[' + failure.id + '] ' + failure.reason + '\n'
                + ledgerLine + '\n'
                + '文件未恢复：[' + failure.id + '] 未按锚点写回，盘上目标文件保持调用前状态；未留下 .tmp。\n'
                + (done.length > 0 ? '此前已落盘（部分）：\n' + done.join('\n') + '\n' : '')
                + '原因：' + failure.reason,
            }
          }
          lines.push('落盘（仅 candidate-prompt）：\n' + done.join('\n'))
        } else {
          lines.push('落盘：无（没有可落盘的 candidate-prompt 浮动版本）')
        }
        return { text: lines.join('\n') }
      }
      if (action === 'branch') {
        if (args.resource === undefined || args.from === undefined || args.newContent === undefined) {
          return { text: 'branch 需要 resource、from（分叉点版本号）与 newContent' }
        }
        const rid = args.resource.trim()
        if (!RESOURCE_IDS.includes(rid as ResourceId)) {
          return { text: '未知资源：' + rid + '（可用：' + RESOURCE_IDS.join(' | ') + '）' }
        }
        try {
          const r = openBranch(store, rid as ResourceId, args.from.trim(), args.newContent, args.note ?? '')
          return {
            text: '已开分支 ' + r.branchId + '（' + r.from + ' → ' + r.head + '）——主干**未动**，两条改动并存'
              + '\n⚠ 分支是**账本候选，不写盘**；后续 merge 与 commit 也只改账本，不落盘。'
              + '\n只有 candidate-prompt 的 edit/rollback 会写文件；AGENTS.md 只由过门控的 rewrite_verdict 写。',
          }
        } catch (e) {
          return { text: '未开分支：' + (e instanceof Error ? e.message : String(e)) }
        }
      }
      if (action === 'branches') {
        const list = store.ensureLedger().branches ?? []
        if (list.length === 0) return { text: '分支：0 条（账本里没有并存分支——纯线性拓扑）' }
        const rows = list.map((b) => '  ' + b.id + ' [' + b.state + '] ' + b.resource + ' ' + b.from + ' → ' + b.head
          + (b.note !== '' ? ' · ' + b.note : '')
          + (b.state === 'open' ? '' : '（' + String(b.closedNote ?? '') + '）'))
        const open = list.filter((b) => b.state === 'open').length
        return { text: '分支：' + String(list.length) + ' 条（open ' + String(open) + '）\n' + rows.join('\n') }
      }
      if (action === 'merge' || action === 'abandon') {
        if (args.branchId === undefined) return { text: action + ' 需要 branchId' }
        const kind: 'merge' | 'abandon' = action === 'merge' ? 'merge' : 'abandon'
        try {
          const r = closeBranch(store, args.branchId.trim(), kind, args.note ?? '')
          if (r.state === 'merged') {
            return {
              text: '已合入主干账本：' + r.branchId + '（浮动版本 → ' + String(r.activated ?? '') + '）'
                + '\n⚠ 本轮只改账本，不写盘。merge 与后续 commit 都不会把任何资源写到磁盘；'
                + '要撤回可用 rollback（同样只改账本；candidate-prompt 的 rollback 会恢复文件）。',
            }
          }
          return { text: '已放弃：' + r.branchId + '（主干未动、版本未删——放弃 ≠ 抹掉历史）' }
        } catch (e) {
          return { text: '未收口：' + (e instanceof Error ? e.message : String(e)) }
        }
      }
      if (action === 'borrow') {
        if (args.fromResource === undefined || args.fromVersion === undefined || args.toResource === undefined || args.toVersion === undefined) {
          return { text: 'borrow 需要 fromResource、fromVersion、toResource、toVersion' }
        }
        const ids = [args.fromResource.trim(), args.toResource.trim()]
        const bad = ids.find((x) => !RESOURCE_IDS.includes(x as ResourceId))
        if (bad !== undefined) return { text: '未知资源：' + bad + '（可用：' + RESOURCE_IDS.join(' | ') + '）' }
        const from: VersionRef = { resource: args.fromResource.trim() as ResourceId, version: args.fromVersion.trim() }
        const to: VersionRef = { resource: args.toResource.trim() as ResourceId, version: args.toVersion.trim() }
        try {
          const r = openBorrowing(store, from, to, args.note ?? '')
          const cross = from.resource !== to.resource ? '**跨线索**' : '同线索'
          return {
            text: '已登记借鉴 ' + r.borrowingId + '（' + cross + '）：' + from.resource + '@' + from.version
              + ' → ' + to.resource + '@' + to.version
              + '\n⚠ **不落盘**：借鉴是账本层的关系声明（没有内容要写）——盘上不会因此变化。'
              + '\n查它：action=lineage（resource=' + to.resource + '，version=' + to.version + '）',
          }
        } catch (e) {
          return { text: '未登记：' + (e instanceof Error ? e.message : String(e)) }
        }
      }
      if (action === 'lineage') {
        if (args.resource === undefined) return { text: 'lineage 需要 resource（version 缺省用当前浮动版本）' }
        const rid = args.resource.trim()
        if (!RESOURCE_IDS.includes(rid as ResourceId)) {
          return { text: '未知资源：' + rid + '（可用：' + RESOURCE_IDS.join(' | ') + '）' }
        }
        const l = store.ensureLedger()
        const version = args.version !== undefined && args.version.trim() !== ''
          ? args.version.trim()
          : store.versionOf(l, rid as ResourceId)
        const ref: VersionRef = { resource: rid as ResourceId, version }
        // 「空谱系」必须分型：版本**不在账本里**与「在册但没有登记来源」是两件事
        const inLedger = (l.resources[rid as ResourceId]?.versions.some((v) => v.version === version)) ?? false
        const fmt = (rows: readonly { resource: string; version: string; depth: number; note: string }[]) => rows.length === 0
          ? '  （无）'
          : rows.map((r) => '  ' + '·'.repeat(r.depth) + ' ' + r.resource + '@' + r.version + (r.note !== '' ? ' · ' + r.note : '')).join('\n')
        const up = lineageOf(l, ref)
        const down = borrowedBy(l, ref)
        return {
          text: '谱系（' + rid + '@' + version + '）'
            + (inLedger ? '' : '\n⚠ 版本 ' + version + ' **不在账本里**——下面的空不是「没有来源」，是「问不到」')
            + '\n来源（我从哪来 · 跨线索多跳）：\n' + fmt(up)
            + '\n被借鉴（谁用过我）：\n' + fmt(down)
            + '\n全图：' + String(borrowingsOf(l).length) + ' 条边',
        }
      }
      return { text: '未知 action：' + action + '（可用 edit | commit | rollback | branch | branches | merge | abandon | borrow | lineage）' }
    },
  }))

  // ---------- ⑥ rewrite_history ----------
  ctx.tools.register(tool({
    name: 'rewrite_history',
    description: '履历：版本演进（代 / 版本 / 分数 / 结论）、活跃版本、锚点链、撤回记录、**借鉴谱系**（P6 Graph：跨线索边）、**候选选择裁决**（P4 三要素合成判据）。只读。'
      + '⚠ 候选选择段需 `minGainPerCost`（「多少增益配得上多少代价」是**价值取舍**，本件不代填，§2.4）；不给 ⇒ 如实报「未给判据 ⇒ 不裁」。',
    parameters: {
      minGainPerCost: { type: 'number', description: '候选选择：性能增益 / 成本增加 的下限比（单位 性能分/毫秒）。不给 ⇒ 不裁（不代填价值取舍）' },
    },
    output: textOut,
    async execute(args: { minGainPerCost?: number }) {
      const view = ledgerView(store) as { generations: unknown[]; anchors: Record<string, string[]>; rollbacks: unknown[]; borrowings: { id: string; from: { resource: string; version: string }; to: { resource: string; version: string }; note: string }[] }
      const gens = view.generations as { gen: number; version: string; ability?: number; ship?: number; releaseClass?: string; note?: string }[]
      const lines = ['履历（账本视图）', '代：' + String(gens.length)]
      for (const g of gens) {
        lines.push('  gen' + String(g.gen) + ' · ' + g.version + ' · Ability=' + String(g.ability ?? '-') + ' Ship=' + String(g.ship ?? '-')
          + (g.releaseClass !== undefined ? ' · ' + g.releaseClass : '') + (g.note !== undefined && g.note !== '' ? ' · ' + g.note : ''))
      }
      lines.push('锚点链：' + JSON.stringify(view.anchors))
      lines.push('撤回记录：' + String(view.rollbacks.length))
      // 借鉴谱系（Graph）：**0 条边也是读数**——「没登记过借鉴」与「读不到」必须长得不一样
      const edges = view.borrowings
      if (edges.length === 0) {
        lines.push('借鉴谱系：0 条边（版本层是**树**——没有登记过跨线索借鉴）')
      } else {
        const cross = edges.filter((b) => b.from.resource !== b.to.resource).length
        lines.push('借鉴谱系：' + String(edges.length) + ' 条边（**跨线索** ' + String(cross) + '）')
        for (const b of edges) {
          lines.push('  ' + b.id + ' ' + b.from.resource + '@' + b.from.version + ' → ' + b.to.resource + '@' + b.to.version
            + (b.note !== '' ? ' · ' + b.note : ''))
        }
      }
      lines.push(...choiceLines(gens, store, args.minGainPerCost))
      return { text: lines.join('\n') }
    },
  }))

  // ---------- 跨插件服务：selfRewrite.snapshot()（life-core 感知圈联动消费） ----------
  // 只在感知圈到期时被拉一次；库不可读 / 聚合异常一律返回 null（消费方容错跳过）。
  // ⚠ 吞错是刻意的（§5.24：观测绝不反噬主流程）——快照失败不得影响感知圈本身。
  ctx.provide('selfRewrite', {
    name: 'dsh-agent-self-rewrite',
    snapshot: async (): Promise<SelfRewriteSnapshot | null> => {
      try {
        const state = loadSelfTestState(paths)
        if (!state.ok) return null
        return selfRewriteSnapshot(state.value.hypotheses, new Date())
      } catch (error) {
        ctx.logger('dsh-agent-self-rewrite').warn('snapshot 聚合失败: ' + String(error))
        return null
      }
    },
  } as SelfRewriteService)

  ctx.effect(() => () => {
    /* ctx.on 由 cordis 自动释放 */
  })

  ctx.logger('dsh-agent-self-rewrite').info(
    'ready（唯一写者：' + rulesPath + '，累积块=' + config.rulesBlockId + '，上限=' + String(config.maxBytes) + ' 字节）',
  )
}
