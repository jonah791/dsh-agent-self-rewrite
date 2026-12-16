/**
 * rounds.ts — 进化轮的账本与轮次操作（原 `dsh-agent-evolve` 的核心，迁入本件）。
 *
 * 三处与旧实现的有意差异：
 * 1. **规则写盘不在这里**——`editResource('agent-rules')` 只更新账本版本（v0.12.0 起
 *    工具层 `rewrite_commit(edit, agent-rules)` 直接拒绝，连账本版本也不产生）；
 *    `AGENTS.md` 的唯一合法实际写端是过门控的 `rewrite_verdict`。
 *    旧实现自己拼 `replace(/start[\s\S]*end/)` 且不做预算裁决。
 * 2. **`extractRules` 只认本件登记的标记段**（不再散落第二份 marker 字面量）。
 * 3. 保留全部事故配套判据：派发前校验工作区（`workspaceStatus`）、提交前扫 child 终态
 *    （`scanSessionOutcome`）、跨代残留集合差（`planWorkspaceReset` / `workspaceSetDiff`）。
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { EvolveStore } from './ledger-store.js'
import type { Borrowing, Ledger, ResourceId, ResourceSink, RunBudget, VersionRef } from './types.js'
import { renderPreset } from './presets.js'
import { runFullEval } from './evaluator.js'
import {
  DEFAULT_EXPECTED_MS,
  TRUNCATED_CAVEAT,
  describeOrphan,
  findOrphans,
  reapNote,
  scanSessionOutcome,
  workspaceMissingMessage,
  workspaceStatus,
} from './orphans.js'
import {
  looksLikeWorkspace,
  planWorkspaceReset,
  sweptSummary,
  workspaceResetMessage,
  workspaceSetDiff,
} from './workspace-reset.js'
import { MANAGED_BLOCKS } from './wiring.js'

export const RULES_BLOCK_ID = 'evolve'
export const RULES_FILE = 'AGENTS.md'
/** 候选任务说明书的文件名（落点表与 `initLedger` **共用这一个常量**，不各写一份字面量） */
export const CANDIDATE_PROMPT_FILE = 'CANDIDATE_PROMPT.md'

/** 落点解析所需的环境（路径由调用方解析后注入——本模块不读环境变量、不拼 DSH_HOME） */
export interface SinkEnv {
  /** 受管规则文件的**绝对路径**（调用方用 `resolveRulesPath` 解析） */
  readonly rulesPath: string
  /** modeltest 工作目录（候选任务说明书的家） */
  readonly modeltestDir: string
  /** 规则标记段的字节上限 */
  readonly maxBytes: number
}

/**
 * 有落点的资源（**顺序即声明顺序**）。
 *
 * ⚠ `composition` **不在其中**——理由见 `sinkOf` 注释（它是「已声明未实现」，给它落点会造出第二写者）。
 * 本常量是「哪些资源有落点描述」的单一真源：状态读数、账本回滚遍历读它。
 * ⚠ 它**不是** `rewrite_commit` 的写盘授权表——那由 `commitSinkOf` 单独回答（只有 candidate-prompt）。
 */
export const SINK_RESOURCE_IDS: readonly ResourceId[] = ['agent-rules', 'candidate-prompt']

/**
 * `rewrite_commit` 路径**唯一允许落盘**的落点（v0.12.0）。
 *
 * 为什么不是 `SINK_RESOURCE_IDS`：后者是“落点描述表”，同时给状态读数
 * （`artifactsOf` 要报 AGENTS.md 字节预算）与账本回滚遍历用。这里答的是另一个问题——
 * **这条写入路径有没有资格写盘**。`agent-rules` 不在其中：
 * `AGENTS.md` 的唯一合法实际写端是过门控的 `rewrite_verdict`；
 * `rewrite_commit` 的 edit/rollback 都不能把规则文本写回盘上。
 */
export function commitSinkOf(env: SinkEnv, resource: ResourceId, content: string): ResourceSink | null {
  if (resource === 'candidate-prompt') return sinkOf(env, resource, content)
  return null
}

/**
 * 落点表（**单一真源**）：每个资源「写到哪里、怎么写、有没有上限」只在这里声明一次。
 *
 * | 资源 | 落点 | 模式 | 上限 |
 * |---|---|---|---|
 * | `agent-rules` | `env.rulesPath` | `block`（标记段 `evolve`，走 `applyBlockSet` 预算裁决） | `env.maxBytes` |
 * | `candidate-prompt` | `<modeltestDir>/CANDIDATE_PROMPT.md` | `file`（整文件覆盖） | `null`（不是注入面，无预算） |
 * | `composition` | **不注册** | — | — |
 *
 * ⚠ `composition` 为何不注册：`ResourceId` 声明了它，但账本里它**连基线版本都没有**
 * （`initLedger` 只注册前两个），且渲染真源是 `ledger.compositionSource`（**另一个字段**）
 * ⇒ 编辑 `resources['composition']` 对实际渲染**零影响**。这是「已声明未实现」，不是
 * 「可写但没落点」——给它一个落点等于造出**第二个写者**（§5.19）。
 *
 * 返回 `null` 的语义 = **无落点**：调用方必须如实告知「账本变了、盘上没变」，不许静默。
 */
export function sinkOf(env: SinkEnv, resource: ResourceId, content: string): ResourceSink | null {
  if (resource === 'agent-rules') {
    return {
      id: resource,
      path: env.rulesPath,
      mode: 'block',
      blockId: RULES_BLOCK_ID,
      maxBytes: env.maxBytes,
      content,
    }
  }
  if (resource === 'candidate-prompt') {
    return {
      id: resource,
      path: join(env.modeltestDir, CANDIDATE_PROMPT_FILE),
      mode: 'file',
      maxBytes: null,
      content,
    }
  }
  return null
}

export interface RoundConfig {
  readonly modeltestDir: string
  readonly workspaceDir: string
  readonly dshHome: string
  readonly pythonBin: string
  readonly evalTimeoutMs: number
}

/** 抽取本件受管标记段的块内文本（marker 字面量取自 `MANAGED_BLOCKS`，不另写一份） */
export function extractRules(full: string): string {
  const block = MANAGED_BLOCKS.find((b) => b.id === RULES_BLOCK_ID)
  if (block === undefined) return ''
  const start = full.indexOf(block.start)
  const end = full.indexOf(block.end)
  if (start === -1 || end === -1 || end < start) return ''
  return full.slice(start + block.start.length, end).trim()
}

/** 子智能体任务文本：任务说明书 + 本体规则段（规则为空则不附该节） */
export function buildTaskPrompt(candidate: string, rules: string): string {
  const ruleSection = rules.trim().length > 0
    ? '\n\n【本体规则（继承自宿主，必须遵守）】\n' + rules + '\n'
    : ''
  return candidate + ruleSection + '\n\n【输出】完成后简要报告：修改了哪些模块、验证结果、未验证风险。'
}

/** 跑外部命令（用于 modeltest 的 `make_broken_project.py`）；超时 → 124，启动失败 → -2 */
export function runCmd(bin: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], { cwd, windowsHide: true })
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      child.kill()
    }, timeoutMs)
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      resolve({ code: killed ? 124 : (code ?? -1) })
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ code: -2 })
    })
  })
}

/** 无 compositionSource 时的兜底组合（与旧实现同文本） */
export const defaultComposition = "# evolve-live default composition (v1: minimal-ish)\n- id: persona\n  name: '@deepseek-ai/dsh-persona'\n  config:\n    prefix: |-\n      You are a coding agent powered by the {{model}} model. Your working directory is {{cwd}}.\n- id: tool-pwsh\n  name: '@deepseek-ai/dsh-tool-pwsh'\n  disabled: !!js process.platform !== 'win32'\n- id: tool-fs\n  name: '@deepseek-ai/dsh-tool-fs'\n- id: tool-fs-search\n  name: '@deepseek-ai/dsh-tool-fs-search'\n- id: tool-jobs\n  name: '@deepseek-ai/dsh-tool-jobs'"

export interface InitResult {
  readonly candidatePromptFile: string
  readonly anchors: Record<string, string>
}

/** 初始化：读 AGENTS.md 规则段与 modeltest 任务说明书注册 v0.0 基线并锁锚点（幂等） */
export function initLedger(store: EvolveStore, config: RoundConfig): InitResult {
  const l = store.ensureLedger()
  const rulesPath = join(config.workspaceDir, RULES_FILE)
  const rulesText = existsSync(rulesPath) ? extractRules(readFileSync(rulesPath, 'utf8')) : ''
  store.addVersion(l, 'agent-rules', rulesText, 'v0.0 基线：本体规则段')
  const cpPath = join(config.modeltestDir, CANDIDATE_PROMPT_FILE)
  const cpText = existsSync(cpPath) ? readFileSync(cpPath, 'utf8') : ''
  store.addVersion(l, 'candidate-prompt', cpText, 'v0.0 基线：modeltest 任务说明书')
  for (const id of ['agent-rules', 'candidate-prompt'] as ResourceId[]) {
    const res = l.resources[id]
    const first = res?.versions[0]
    if (res !== undefined && first !== undefined && !res.anchors.includes(first.version)) res.anchors.push(first.version)
  }
  store.writeLedger(l)
  return {
    candidatePromptFile: cpPath,
    anchors: {
      'agent-rules': l.resources['agent-rules']?.anchors.at(-1) ?? 'v0.0',
      'candidate-prompt': l.resources['candidate-prompt']?.anchors.at(-1) ?? 'v0.0',
    },
  }
}

export interface EditResult {
  readonly version: string
  readonly diff: unknown
  /**
   * 落点（`null` = **无落点**：账本版本已产生、盘上不会变）。
   *
   * 旧版这里是 `needsDiskWrite: boolean` + `rulesContent: string`，两个缺陷：
   * ① boolean 表达不了「哪个资源、写到哪、怎么写」——多资源下 `true` 不知道写谁；
   * ② `rulesContent` 恒取 `agent-rules` 的文本（**编辑 candidate-prompt 时也返回它**）
   * ⇒ 即使照着写，写进去的也是**另一个资源的内容**。落点自带 `content`，这两条一起消失。
   */
  readonly sink: ResourceSink | null
}

/**
 * 编辑资源：新版本 + diff 留痕；**不落盘**。
 *
 * ⚠ v0.12.0 起工具层 `rewrite_commit(edit)` 只允许 `candidate-prompt`（及无落点的 composition）到达这里；
 * `agent-rules` 在调用前整次拒绝。低层仍返回 `sink` 作为落点描述供测试/读数，但它**不是** commit 写盘授权；
 * commit 路径的落盘资格由 `commitSinkOf` 单独回答（只有 candidate-prompt）。
 */
export function editResource(store: EvolveStore, env: SinkEnv, resource: ResourceId, newContent: string, note: string): EditResult {
  const l = store.ensureLedger()
  const version = store.addVersion(l, resource, newContent, note)
  l.active[resource] = version
  store.writeLedger(l)
  const v = l.resources[resource]?.versions.find((x) => x.version === version)
  return {
    version,
    diff: v?.diff ?? { added: 0, removed: 0, newLength: 0 },
    // 落点内容取**本次编辑的文本**（不是 `contentOf`——那取的是账本里「当前生效」的版本，
    // 对 `agent-rules` 恰好相同，对别的资源就是错的）
    sink: sinkOf(env, resource, newContent),
  }
}

export interface CommitResult {
  readonly action: 'commit' | 'rollback'
  readonly anchor: string
  readonly rollbackFrom?: string
  /**
   * 本次真正发生账本变化的资源（commit：新锚定的 floating；rollback：被清掉的 floating）。
   * 调用方据此如实报告“账本变了什么”，不把“零 sink”误报成“什么都没回滚”。
   */
  readonly changed: readonly ResourceId[]
  /**
   * 需要重写盘上的落点（版本变了）——**只允许 candidate-prompt**。
   * `agent-rules` 永不出现在这里（AGENTS.md 只由门控 verdict 写）。
   *
   * 旧版是单个 `needsDiskWrite: boolean`：它只能表达「有东西要写」，表达不了「写哪个」
   * ⇒ 多资源下这个 boolean 是**有损**的（回滚 candidate-prompt 时无从落盘）。
   */
  readonly sinks: readonly ResourceSink[]
}

/**
 * 提交（浮动版本成为锚点）或回滚（回到最近锚点，不产生新版本号）。
 *
 * 回滚**遍历全部资源回账本**，但只有 candidate-prompt 生成落盘 sink；
 * `agent-rules` 只清账本 active，不产生 sink、绝不写 AGENTS.md（v0.12.0 旁路封堵）。
 * 旧版给规则也返回 sink，导致 rollback 成为绕过 verdict 门的写盘旁路。
 */
export function commitOrRollback(store: EvolveStore, env: SinkEnv, rollback: boolean, note: string): CommitResult {
  const l = store.ensureLedger()
  if (rollback) {
    const sinks: ResourceSink[] = []
    const changed: ResourceId[] = []
    // 规则锚点取账本里的**真实当前值**（只回滚 candidate-prompt 时也如实报它，而不是误报初值 v0.0）。
    // 若本次确实回滚了 agent-rules，下面会用 latestAnchor 覆写为被回滚的那条规则锚点。
    let anchor = store.anchorOf(l, 'agent-rules')
    let rollbackFrom: string | undefined
    for (const id of SINK_RESOURCE_IDS) {
      const res = l.resources[id]
      const latestAnchor = res?.anchors.at(-1)
      const active = l.active[id]
      if (res === undefined || latestAnchor === undefined || active === undefined || active === latestAnchor) continue
      l.rollbacks.push({ at: new Date().toISOString(), fromVersion: active, toVersion: latestAnchor, note })
      delete l.active[id]
      changed.push(id)
      // **只有 candidate-prompt 有落盘资格**：agent-rules 的回滚只回账本，
      // 不生成 sink、不调用 applySink、不写 AGENTS.md（唯一实际写端是门控 verdict）。
      const sink = commitSinkOf(env, id, store.contentOf(l, id))
      if (sink !== null) sinks.push(sink)
      // `anchor` / `rollbackFrom` 报**规则资源**那一份（它是主锚点）；其余资源的版本由
      // 各自的 `sinks[].id` 指认——把两条资源的版本混成一个数就是口径失真。
      if (id === 'agent-rules') {
        anchor = latestAnchor
        rollbackFrom = active
      }
    }
    store.writeLedger(l)
    return { action: 'rollback', anchor, ...(rollbackFrom !== undefined ? { rollbackFrom } : {}), changed, sinks }
  }
  const changed: ResourceId[] = []
  for (const id of SINK_RESOURCE_IDS) {
    const res = l.resources[id]
    if (res === undefined) continue
    const active = l.active[id]
    if (active !== undefined && !res.anchors.includes(active)) {
      res.anchors.push(active)
      delete l.active[id]
      changed.push(id)
    }
  }
  store.writeLedger(l)
  return { action: 'commit', anchor: l.resources['agent-rules']?.anchors.at(-1) ?? 'v0.0', changed, sinks: [] }
}

export interface RoundStartResult {
  readonly workspace: string
  readonly candidatePromptVersion: string
  readonly rulesVersion: string
  readonly swept: string
}

/**
 * 开始一代：清理 `workspace/` 顶层跨代残留（`make_broken_project.py` 只清 `project2_task/` 内部）
 * → 重置坏项目 → **当场断言集合差** → 渲染配置。
 */
export async function startRound(store: EvolveStore, config: RoundConfig): Promise<RoundStartResult> {
  const l = store.ensureLedger()
  const wsRoot = join(config.modeltestDir, 'workspace')
  const before = existsSync(wsRoot) ? readdirSync(wsRoot) : []
  if (before.length > 0 && !looksLikeWorkspace(before)) {
    throw new Error('拒绝重置：' + wsRoot + ' 顶层无脚手架锚（reference/tests/tools）——疑似 modeltestDir 配错，**未做任何删除**。')
  }
  const plan = planWorkspaceReset(before)
  for (const name of plan.remove) rmSync(join(wsRoot, name), { recursive: true, force: true })
  await runCmd(config.pythonBin, [join(config.modeltestDir, 'evaluator', 'make_broken_project.py')], config.modeltestDir, 300000)
  const after = existsSync(wsRoot) ? readdirSync(wsRoot) : []
  const diff = workspaceSetDiff(after)
  if (!diff.ok) throw new Error(workspaceResetMessage(diff))
  const rules = store.contentOf(l, 'agent-rules')
  renderPreset(config.dshHome, l, rules, l.compositionSource || defaultComposition)
  return {
    workspace: join(config.modeltestDir, 'workspace', 'project2_task'),
    candidatePromptVersion: store.versionOf(l, 'candidate-prompt'),
    rulesVersion: store.versionOf(l, 'agent-rules'),
    swept: sweptSummary(plan),
  }
}

/** 派发前的准备工作区校验（真因：归档时把活跃工作区搬走，此后每轮都无从下手却照常派发） */
export function assertWorkspaceReady(config: RoundConfig): void {
  const ws = workspaceStatus(config.modeltestDir, existsSync, join)
  if (ws.missing) throw new Error(workspaceMissingMessage(ws.project, config.modeltestDir))
}

/** 记录一次派发（run 落盘；sessionId 由调用方从 subagents 拿到） */
export function recordRun(
  store: EvolveStore,
  args: {
    runId: string
    gen: number
    sessionId: string
    parentSessionId?: string
    /** 本轮预算（与起点快照一起构成「同条件」的另一半）。缺省不写。 */
    budget?: RunBudget
  },
): void {
  // 起点快照**自动采集**，不从参数收：手工填的起点快照没有证据力，
  // 而「同起点」正是「同起点同预算对照」这一列要能**证明**的东西。
  // 2026-10-27 审计的层 A 结论：账本缺起点与预算 ⇒ 该列结构上无法表达（不是行为缺失）。
  //
  // ⚠ **只采集真实存在的资源**：`versionOf` 对「资源不存在」也返回 `'v0.0'`（兜底），
  // 而真实第一版的版本号恰好**也是 `'v0.0'`** ⇒ 若照抄兜底值，「起点没有这个资源」
  // 与「资源在 v0.0」在快照里就无法区分了。缺键 = 起点没有它，这是**明确的读数**，
  // 不是缺失。空账本的快照是 `{}`，同样是读数（起点什么都没有）。
  const l = store.ensureLedger()
  const startSnapshot: Record<string, string> = {}
  for (const id of ['agent-rules', 'candidate-prompt'] as const) {
    if (l.resources[id] !== undefined) startSnapshot[id] = store.versionOf(l, id)
  }
  store.writeRun({
    runId: args.runId,
    gen: args.gen,
    sessionId: args.sessionId,
    status: 'pending',
    at: new Date().toISOString(),
    ...(args.parentSessionId !== undefined ? { parentSessionId: args.parentSessionId } : {}),
    expectedMs: DEFAULT_EXPECTED_MS,
    ...(args.budget !== undefined ? { budget: args.budget } : {}),
    startSnapshot,
  })
}

export interface SubmitDeps {
  /** child 会话终态扫描器（会话不在场时返回 undefined = 无法判定） */
  readonly scanChild: (sessionId: string) => { truncated: boolean } | undefined
}

export interface SubmitResult {
  readonly ability: number
  readonly ship: number
  readonly releaseClass: string
  readonly dimensions: unknown
  readonly truncated: boolean
}

/** 收尾一轮：扫 child 终态（截断要标记，否则会被误读成能力回归）→ 跑官方评测 → 入账本 */
export async function submitRun(
  store: EvolveStore,
  config: RoundConfig,
  runId: string,
  deps: SubmitDeps,
): Promise<SubmitResult> {
  const run = store.readRun(runId)
  if (run === null) throw new Error('未知 run：' + runId)
  const l = store.ensureLedger()
  let truncated = false
  if (run.sessionId !== undefined && run.sessionId !== '') {
    const scanned = deps.scanChild(run.sessionId)
    if (scanned !== undefined) truncated = scanned.truncated
  }
  if (truncated) {
    run.note = ((run.note ?? '') + ' ' + TRUNCATED_CAVEAT).trim()
    store.writeRun(run)
  }
  const project = join(config.modeltestDir, 'workspace', 'project2_task')
  const score = await runFullEval(config.modeltestDir, config.pythonBin, project, {
    model: 'dsh-rewrite',
    harness: 'rewrite',
    runGroupId: 'rewrite-gen' + run.gen,
  }, config.evalTimeoutMs)
  run.status = 'done'
  run.doneAt = new Date().toISOString()
  store.writeRun(run)
  l.generations.push({
    gen: run.gen,
    version: store.versionOf(l, 'agent-rules'),
    runId: run.runId,
    sessionId: run.sessionId ?? '',
    ability: score.ability,
    ship: score.ship,
    releaseClass: score.releaseClass,
    dimensions: score.dimensions,
    at: new Date().toISOString(),
    note: run.note ?? '',
  })
  store.writeLedger(l)
  return {
    ability: score.ability ?? 0,
    ship: score.ship ?? 0,
    releaseClass: score.releaseClass ?? '',
    dimensions: score.dimensions,
    truncated,
  }
}

export interface ReapResult {
  readonly dryRun: boolean
  readonly reaped: string[]
}

/** 收尸：超期 run 标 failed（带原因与时刻），**不删记录**；缺省只预览 */
export function reapRuns(
  store: EvolveStore,
  args: { reason?: string; runId?: string; dryRun?: boolean; graceFactor?: number },
): ReapResult {
  const reason = args.reason ?? '超期未收尾（孤儿）'
  const dryRun = args.dryRun !== false
  const all = store.listRuns()
  const targets = args.runId !== undefined && args.runId !== ''
    ? all.filter((r) => r.runId === args.runId)
    : findOrphans(all, Date.now(), args.graceFactor ?? 3)
      .map((o) => all.find((r) => r.runId === o.runId))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
  const done: string[] = []
  for (const r of targets) {
    if (r.status === 'done' || r.status === 'failed') continue
    if (!dryRun) {
      const at = new Date().toISOString()
      store.writeRun({
        ...r,
        status: 'failed',
        doneAt: at,
        reaped: { at, reason },
        note: ((r.note ?? '') + ' ' + reapNote(reason)).trim(),
      })
    }
    done.push(r.runId + '（gen' + r.gen + ' · ' + r.status + ' ⇒ failed）')
  }
  return { dryRun, reaped: done }
}

/** 孤儿清单（只读，不收尸） */
export function listOrphans(store: EvolveStore, graceFactor: number): string[] {
  return findOrphans(store.listRuns(), Date.now(), graceFactor).map(describeOrphan)
}

/** 账本瘦身视图（代 / 活跃版本 / 锚点链 / 撤回记录 / **分支**） */
export function ledgerView(store: EvolveStore): unknown {
  const l: Ledger = store.ensureLedger()
  return {
    generations: l.generations,
    active: l.active,
    anchors: Object.fromEntries(Object.entries(l.resources).map(([k, r]) => [k, r.anchors])),
    rollbacks: l.rollbacks,
    // 分支（Tree topology）：**空数组也是读数**——「没有分支」与「读不到」必须长得不一样
    branches: l.branches ?? [],
    // 借鉴边（Graph topology）：同上——空数组是读数，不是「读不到」
    borrowings: l.borrowings ?? [],
  }
}

// ── 分支（RSI topology = Tree · 域图 P2） ──────────────────────────────────
//
// 判据（域图 §4 P2）：「能从既有锚点分叉出新版本并**并存**；判据：两条竞争性改动同时在账本里」。
//
// ⚠ **刻意不做合并语义**：判据只要求「并存」——把两条改动**都留在账本里**供比较与择一。
// 自动合成第三份内容是判断代填，且内容冲突无法机械裁决。`merge` 的语义因此是
// 「**把这条分支的 head 认作主干的新浮动版本**」（择一），不是「合体」。

export interface BranchResult {
  readonly branchId: string
  readonly from: string
  readonly head: string
  /** 本次分叉新产出的版本号（= `head`） */
  readonly version: string
}

/**
 * 从既有版本分叉出新分支（**主干不动** ⇒ 两条改动并存）。
 *
 * 三处守卫（都是 fail-loud，不静默兜底）：
 * ① `fromVersion` 必须是该资源**已有**的版本 ⇒ 否则抛错（凭空造祖先会让谱系断掉）
 * ② 该资源必须已有版本链 ⇒ 否则抛错（给不存在的资源开分支 = 造幽灵资源）
 * ③ 分支 id 由现有条数分配（`b0` 起）——**不复用已收口的 id**（历史不重名）
 */
export function openBranch(store: EvolveStore, resource: ResourceId, fromVersion: string, content: string, note: string): BranchResult {
  const l = store.ensureLedger()
  const res = l.resources[resource]
  if (res === undefined || res.versions.length === 0) {
    throw new Error('拒绝开分支：资源 `' + resource + '` 没有版本链（先 initLedger 或 edit 产生基线）')
  }
  if (!res.versions.some((v) => v.version === fromVersion)) {
    throw new Error('拒绝开分支：`from` = ' + fromVersion + ' 不是 ' + resource + ' 的已有版本（不许凭空造祖先）')
  }
  const branches = l.branches ?? []
  const version = store.addVersion(l, resource, content, 'branch(' + fromVersion + '): ' + note)
  const id = 'b' + String(branches.length)
  branches.push({ id, resource, from: fromVersion, head: version, note, at: new Date().toISOString(), state: 'open' })
  l.branches = branches
  store.writeLedger(l)
  return { branchId: id, from: fromVersion, head: version, version }
}

export interface CloseBranchResult {
  readonly branchId: string
  readonly state: 'merged' | 'abandoned'
  /** merge 时：主干的新浮动版本（= 该分支的 head） */
  readonly activated?: string
}

/**
 * 收口一条分支。
 *
 * - `merge`：把该分支的 head **认作主干的新浮动版本**（`l.active[resource] = head`）——
 *   语义是**择一**，不是合体（见上方注释）。主干原有的浮动版本被顶替，但它仍在
 *   `versions` 里（**不丢**），可用 `rollback` 找回。
 * - `abandon`：只改状态，**不动主干、不删版本**（放弃 ≠ 抹掉历史）。
 *
 * 只对 `open` 生效：重复收口抛错（静默成功会让「合并了两次」这种事实消失）。
 */
export function closeBranch(store: EvolveStore, branchId: string, action: 'merge' | 'abandon', note: string): CloseBranchResult {
  const l = store.ensureLedger()
  const branch = (l.branches ?? []).find((b) => b.id === branchId)
  if (branch === undefined) throw new Error('未知分支：' + branchId)
  if (branch.state !== 'open') throw new Error('分支 ' + branchId + ' 已是 ' + branch.state + '（收口只对 open 生效）')
  branch.state = action === 'merge' ? 'merged' : 'abandoned'
  branch.closedNote = note
  branch.closedAt = new Date().toISOString()
  if (action === 'merge') l.active[branch.resource] = branch.head
  store.writeLedger(l)
  return action === 'merge'
    ? { branchId, state: 'merged', activated: branch.head }
    : { branchId, state: 'abandoned' }
}

/** child 终态扫描器的默认实现（会话不在场 ⇒ undefined，不假装「完整」也不无中生有扣帽子） */
export function makeChildScanner(getAgent: (sessionId: string) => unknown): (sessionId: string) => { truncated: boolean } | undefined {
  return (sessionId: string) => {
    const child = getAgent(sessionId)
    if (child === undefined || child === null) return undefined
    const session = (child as { session?: { eventAt?: unknown; seq?: unknown } }).session
    if (session === undefined || typeof session.eventAt !== 'function') return undefined
    const read = (session.eventAt as (seq: number) => unknown).bind(session)
    return scanSessionOutcome(read, session.seq as number)
  }
}

// ── 借鉴（RSI topology = Graph · 域图 P6） ────────────────────────────────
//
// 判据（域图 §4 P6）：「版本谱系可跨线索借鉴」。
//
// ⚠ **与 Tree 的差别在多父**：`branches` 只记分叉（每版本一个父），版本层因此仍是树；
// 借鉴边让一个版本**同时**从多条线索学（跨 resource / 跨分支）⇒ 版本层成为 DAG。
// ⚠ **刻意不产内容**：借鉴只登记「这个版本从谁那里学的」这一事实。自动合成第三份内容是
// 判断代填（内容冲突无法机械裁决）——与 P2 拒掉 merge 合体的理由同一条。合成由我写
// （action=edit），写完再登记来源边。

/** 版本坐标的规范化键（比较与查表用；`resource@version` 无歧义） */
function refKey(r: VersionRef): string {
  return r.resource + '@' + r.version
}

/** 该版本坐标在账本里**确实存在**（凭空造来源会让谱系断掉，故两端都要查） */
function hasVersion(l: Ledger, ref: VersionRef): boolean {
  const res = l.resources[ref.resource]
  return res !== undefined && res.versions.some((v) => v.version === ref.version)
}

/**
 * 从 `start` 沿借鉴边**正向**是否可达 `target`（防环判据）。
 *
 * 新增边 `from → to` 会成环 ⇔ `to` 已可达 `from`。用 `seen` 集合保证终止——
 * 不依赖「图里本来无环」这个前提（那正是本函数要守的不变量，循环论证不算守卫）。
 */
function reachable(l: Ledger, start: VersionRef, target: VersionRef): boolean {
  const edges = l.borrowings ?? []
  const seen = new Set<string>([refKey(start)])
  const queue: VersionRef[] = [start]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    for (const b of edges) {
      if (refKey(b.from) !== refKey(cur)) continue
      const k = refKey(b.to)
      if (k === refKey(target)) return true
      if (seen.has(k)) continue
      seen.add(k)
      queue.push(b.to)
    }
  }
  return false
}

export interface BorrowResult {
  readonly borrowingId: string
  readonly from: VersionRef
  readonly to: VersionRef
}

/**
 * 登记一条借鉴边（跨线索来源 → 借鉴产物）。
 *
 * 五处守卫（都是 fail-loud，不静默兜底）：
 * ① 自指 ⇒ 拒（同一个版本借自己会让谱系凭空多一环）
 * ② 两端的版本必须**已存在** ⇒ 拒（不许凭空造来源；`composition` 没有版本链，自然被这条拦住）
 * ③ 同一条边重复登记 ⇒ 拒（图里出现两条同样的边会让读数虚高）
 * ④ **成环** ⇒ 拒（谱系必须是 DAG——它同时是 `lineageOf` 终止的前提）
 * ⑤ id 由现有条数分配（`x0` 起）——不复用已删 id（历史不重名）
 *
 * ⚠ **不写盘**：借鉴是账本层的关系声明，没有内容要落到盘上。调用方必须如实这么报。
 */
export function openBorrowing(store: EvolveStore, from: VersionRef, to: VersionRef, note: string): BorrowResult {
  const l = store.ensureLedger()
  if (refKey(from) === refKey(to)) {
    throw new Error('拒绝登记借鉴：两端是同一个版本（' + refKey(from) + '）——自指会让谱系凭空多一环')
  }
  if (!hasVersion(l, from)) {
    throw new Error('拒绝登记借鉴：from = ' + refKey(from) + ' 不是**已有**版本（不许凭空造来源）')
  }
  if (!hasVersion(l, to)) {
    throw new Error('拒绝登记借鉴：to = ' + refKey(to) + ' 不是**已有**版本（不许凭空造产物）')
  }
  const list = l.borrowings ?? []
  if (list.some((b) => refKey(b.from) === refKey(from) && refKey(b.to) === refKey(to))) {
    throw new Error('拒绝登记借鉴：这条边已存在（' + refKey(from) + ' → ' + refKey(to) + '）——重复登记会让图里出现两条同样的边')
  }
  if (reachable(l, to, from)) {
    throw new Error('拒绝登记借鉴：会成环——' + refKey(to) + ' 已可达 ' + refKey(from)
      + '，再登记 ' + refKey(from) + ' → ' + refKey(to) + ' 会让谱系不是 DAG')
  }
  const id = 'x' + String(list.length)
  list.push({ id, from, to, note, at: new Date().toISOString() })
  l.borrowings = list
  store.writeLedger(l)
  return { borrowingId: id, from, to }
}

/** 谱系上的一行（坐标 + 距离 + 边说明） */
export interface LineageRow {
  readonly resource: ResourceId
  readonly version: string
  /** 距离：1 = 直接来源，2 = 来源的来源…（起点自己不算来源，故从 1 起） */
  readonly depth: number
  readonly note: string
}

/**
 * 正向来源（**祖先**）：这个版本从哪些版本学来的——跨线索，多跳。
 *
 * 纯函数（传账本，不碰盘）⇒ 可离线测。返回**空数组**是读数（「没有登记来源」），
 * 与「读不到」必须长得不一样。
 */
export function lineageOf(l: Ledger, ref: VersionRef): LineageRow[] {
  const edges = l.borrowings ?? []
  const rows: LineageRow[] = []
  const seen = new Set<string>([refKey(ref)])
  let frontier: { ref: VersionRef; depth: number }[] = [{ ref, depth: 0 }]
  while (frontier.length > 0) {
    const next: { ref: VersionRef; depth: number }[] = []
    for (const node of frontier) {
      for (const b of edges) {
        if (refKey(b.to) !== refKey(node.ref)) continue
        const k = refKey(b.from)
        if (seen.has(k)) continue
        seen.add(k)
        rows.push({ resource: b.from.resource, version: b.from.version, depth: node.depth + 1, note: b.note })
        next.push({ ref: b.from, depth: node.depth + 1 })
      }
    }
    frontier = next
  }
  return rows
}

/**
 * 反向影响（**后代**）：这个版本被哪些版本借鉴过——跨线索，多跳。
 *
 * 与 `lineageOf` 是一对：前者答「我从哪来」，本函数答「谁用过我」。
 */
export function borrowedBy(l: Ledger, ref: VersionRef): LineageRow[] {
  const edges = l.borrowings ?? []
  const rows: LineageRow[] = []
  const seen = new Set<string>([refKey(ref)])
  let frontier: { ref: VersionRef; depth: number }[] = [{ ref, depth: 0 }]
  while (frontier.length > 0) {
    const next: { ref: VersionRef; depth: number }[] = []
    for (const node of frontier) {
      for (const b of edges) {
        if (refKey(b.from) !== refKey(node.ref)) continue
        const k = refKey(b.to)
        if (seen.has(k)) continue
        seen.add(k)
        rows.push({ resource: b.to.resource, version: b.to.version, depth: node.depth + 1, note: b.note })
        next.push({ ref: b.to, depth: node.depth + 1 })
      }
    }
    frontier = next
  }
  return rows
}

/** 全部借鉴边（**空数组也是读数**——「没有登记借鉴」≠「读不到」） */
export function borrowingsOf(l: Ledger): Borrowing[] {
  return l.borrowings ?? []
}
