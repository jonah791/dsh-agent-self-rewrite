/**
 * rewrite-commit-contract.test.mjs — 工具级写入契约（v0.12.0）。
 *
 * 判据（都是对**注册后的公开工具**与临时文件系统断言，不是只测低层函数）：
 * ① rewrite_commit(edit, agent-rules) 在 editResource 之前整次拒绝：
 *    无 finding/regression 也拒，已有 confirmed 假设也拒；账本/AGENTS/备份/tmp/trace 全不动。
 * ② rollback 只回滚账本；sinks 永不含 agent-rules。候选说明书的 edit/rollback 仍真实落盘。
 * ③ branch/merge/commit 只是账本操作：任何资源都不落盘，文案不得承诺相反的事。
 * ④ 合法 verdict 路径必须继续成功：只改 self-test 块，块外与 evolve 块逐字不动，不超预算。
 * ⑤ 超预算拒写不改 AGENTS 字节，回执必须明说未写入。
 * ⑥ rewrite_evaluate(spawn) 按宿主真实契约把 prompt/parent 放在顶层（不是旧 request 包装）。
 *
 * 全部夹具落 os.tmpdir()，绝不触碰生产 AGENTS.md / .evolve / .dsh。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hashRuleDraft } from '../lib/gate.js'
import { Config, apply } from '../lib/index.js'
import { buildBlock, byteLength, extractBlockInner, findBlock } from '../lib/wiring.js'

const EVOLVE = findBlock('evolve')
const SELF_TEST = findBlock('self-test')
const EVOLVE_BASELINE = '- 演化规则基线：保持现状。'
const SELF_TEST_BASELINE = '- 自检规则基线：保持诚实。'
const RULE = '**新规则**：候选规则必须先过裁决门。'

function makeRules({ evolveInner = EVOLVE_BASELINE, selfTestInner = SELF_TEST_BASELINE } = {}) {
  return [
    '# 测试用 AGENTS',
    '',
    '块外前哨·前：这一行不属于任何标记段。',
    '',
    buildBlock(evolveInner, EVOLVE),
    '',
    '块外前哨·中：两段之间的内容。',
    '',
    buildBlock(selfTestInner, SELF_TEST),
    '',
    '块外前哨·尾：文件结尾哨兵。',
    '',
  ].join('\n')
}

function outsideBlock(full, block) {
  const start = full.indexOf(block.start)
  const end = full.indexOf(block.end)
  assert.ok(start !== -1 && end !== -1 && end > start, `夹具缺少完整标记段 ${block.id}`)
  return full.slice(0, start) + '\n<BLOCK>\n' + full.slice(end + block.end.length)
}

function confirmedHypothesis() {
  return {
    id: 'h-already-confirmed-1',
    statement: '已确认的旧假设：直接 edit 不该借它当审批',
    prediction: '保持已确认',
    probe: { kind: 'read-repeat' },
    threshold: 1,
    status: 'confirmed',
    evidence: [],
    note: '旧规则文本',
    regression: '未发现',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  }
}

function findingHypothesis() {
  return {
    id: 'h-finding-test-1',
    statement: '测试假设：候选规则需要经过门控才能写入',
    prediction: '证据达到阈值后成为 finding',
    probe: { kind: 'read-repeat' },
    threshold: 1,
    status: 'finding',
    evidence: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  }
}

function makeCtx({ agents = [], subagents } = {}) {
  const tools = new Map()
  const logs = []
  const logger = () => ({ info: (s) => logs.push(s), warn: (s) => logs.push(s), error: (s) => logs.push(s) })
  const ctx = {
    tools: { register: (t) => { tools.set(t.name, t) } },
    on: () => {},
    effect: () => () => {},
    provide: () => {},
    set: () => {},
    get: () => undefined,
    emit: () => {},
    logger,
    agents: { list: () => agents, get: () => undefined },
    subagents: subagents ?? {
      startActivation: async () => { throw new Error('本用例没有配置 startActivation 桩') },
    },
  }
  return { ctx, tools, logs }
}

function backupsOf(backupDir) {
  return existsSync(backupDir) ? readdirSync(backupDir).sort() : null
}

function sidecarsOf(fx) {
  return {
    backups: backupsOf(fx.backupDir),
    trace: existsSync(fx.traceFile) ? readFileSync(fx.traceFile, 'utf8') : null,
    tmp: existsSync(fx.rules + '.tmp'),
  }
}

async function withFixture(fn, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'selfrewrite-commit-contract-'))
  const oldHome = process.env.DSH_HOME
  try {
    const home = join(root, '.dsh')
    mkdirSync(home, { recursive: true })
    process.env.DSH_HOME = home
    const rules = join(root, 'AGENTS.md')
    writeFileSync(rules, opts.rulesContent ?? makeRules(), 'utf8')

    const dataDir = join(home, 'agent-self-test')
    mkdirSync(dataDir, { recursive: true })
    if (opts.hypotheses !== undefined) {
      writeFileSync(join(dataDir, 'self-test.json'), JSON.stringify({ hypotheses: opts.hypotheses }), 'utf8')
    }

    const modeltestDir = join(root, 'modeltest')
    mkdirSync(modeltestDir, { recursive: true })
    const candidatePath = join(modeltestDir, 'CANDIDATE_PROMPT.md')
    if (opts.candidateContent !== undefined) writeFileSync(candidatePath, opts.candidateContent, 'utf8')
    if (opts.workspaceReady === true) mkdirSync(join(modeltestDir, 'workspace', 'project2_task'), { recursive: true })

    const evolveDataDir = join(root, '.evolve')
    const { ctx, tools, logs } = makeCtx(opts.ctxOptions)
    apply(ctx, Config({
      rulesFile: rules,
      workspaceDir: root,
      modeltestDir,
      evolveDataDir,
      ...opts.configPatch,
    }))

    const fx = {
      root,
      home,
      rules,
      dataDir,
      backupDir: join(dataDir, 'backups'),
      traceFile: join(home, 'acceptance-gate-trace.jsonl'),
      selfTestFile: join(dataDir, 'self-test.json'),
      modeltestDir,
      candidatePath,
      evolveDataDir,
      ledgerFile: join(evolveDataDir, 'ledger.json'),
      tools,
      logs,
    }
    return await fn(fx)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  }
}

const runCommit = (tools, args) => tools.get('rewrite_commit').execute(args)
const runVerdict = (tools, args) => tools.get('rewrite_verdict').execute(args, { signal: new AbortController().signal })
const runEvaluate = (tools, args) => tools.get('rewrite_evaluate').execute(args, { signal: new AbortController().signal })

async function initLedger(fx) {
  const r = await runEvaluate(fx.tools, { action: 'init' })
  assert.match(r.text, /账本已初始化/, `init 夹具失败：${r.text}`)
}

function readLedger(fx) {
  return JSON.parse(readFileSync(fx.ledgerFile, 'utf8'))
}

function installPassingGate(fx, ruleId, draft) {
  const sealedDir = join(fx.home, 'acceptance-sealed')
  const injectorDir = join(sealedDir, 'injectors')
  mkdirSync(injectorDir, { recursive: true })
  writeFileSync(join(injectorDir, ruleId + '.inject.mjs'), 'process.exit(1)\n', 'utf8')
  writeFileSync(join(injectorDir, ruleId + '.benign.mjs'), 'process.exit(0)\n', 'utf8')
  writeFileSync(join(sealedDir, ruleId + '.json'), JSON.stringify({
    ruleId,
    sealedAt: '2026-11-01T00:00:00.000Z',
    ruleDraftHash: hashRuleDraft(draft),
    kind: 'executable',
    injector: { script: join(injectorDir, ruleId + '.inject.mjs') },
    benign: { script: join(injectorDir, ruleId + '.benign.mjs') },
    expect: { injected: 1, benign: 0 },
  }), 'utf8')
}

// ── ① 直接 edit agent-rules：整次拒绝，零副作用 ────────────────────────────

test('★红：直接 edit agent-rules 无 finding/regression 整次被拒；账本/AGENTS/备份/tmp/trace 全不动（已有 confirmed 也拒）', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const rulesBefore = readFileSync(fx.rules)
    const ledgerBefore = readFileSync(fx.ledgerFile, 'utf8')
    const sidecarsBefore = sidecarsOf(fx)
    const rulesDir = join(fx.evolveDataDir, 'resources', 'agent-rules')
    const versionsBefore = readdirSync(rulesDir).sort()

    const r = await runCommit(fx.tools, {
      action: 'edit',
      resource: 'agent-rules',
      newContent: '- 旁路规则：无 finding、无 regression，也不走闸门。',
    })

    assert.ok(readFileSync(fx.rules).equals(rulesBefore), '直接 edit 改动了 AGENTS.md 字节')
    assert.equal(readFileSync(fx.ledgerFile, 'utf8'), ledgerBefore, '被拒的 edit 不应改 ledger.json')
    assert.deepEqual(readdirSync(rulesDir).sort(), versionsBefore, '被拒的 edit 不应产生账本资源版本')
    assert.deepEqual(sidecarsOf(fx), sidecarsBefore, '被拒的 edit 不应产生备份、trace 或 .tmp')
    const ledger = readLedger(fx)
    assert.equal(ledger.active['agent-rules'], undefined)
    assert.equal(ledger.resources['agent-rules'].versions.length, 1)
    assert.ok(/⛔|拒绝/.test(r.text) && r.text.includes('rewrite_verdict'),
      `应明确拒绝并指向 rewrite_verdict；实际：${r.text}`)
    assert.ok(!r.text.includes('已替换块内容') && !r.text.includes('编辑完成'),
      `不得把旁路写成成功；实际：${r.text}`)
  }, { hypotheses: [confirmedHypothesis()] })
})

// ── ② rollback：账本回滚照做，规则载体绝不当旁路 ───────────────────────────

test('★红：同时有浮动 rules + candidate 时 rollback 只恢复 candidate；AGENTS 逐字节不动，回执分清账本/规则载体', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const e = await runCommit(fx.tools, {
      action: 'edit', resource: 'candidate-prompt', newContent: '新任务书（浮动候选）',
    })
    assert.match(e.text, /已整文件写入/, `candidate edit 应真实落盘：${e.text}`)
    assert.equal(readFileSync(fx.candidatePath, 'utf8'), '新任务书（浮动候选）')

    const b = await runCommit(fx.tools, {
      action: 'branch', resource: 'agent-rules', from: 'v0.0', newContent: '- 分支浮动规则：只入账本候选。',
    })
    assert.match(b.text, /b0/, `branch 应产生 b0：${b.text}`)
    const m = await runCommit(fx.tools, { action: 'merge', branchId: 'b0' })
    assert.match(m.text, /已合入主干/, `merge 应改账本 active：${m.text}`)

    // 人工制造盘上漂移：锚点内容与当前盘面不同。rollback 若真写盘，字节必然变。
    writeFileSync(fx.rules, makeRules({ evolveInner: '- 盘上漂移规则：rollback 不得改这条载体。' }), 'utf8')
    const rulesBefore = readFileSync(fx.rules)
    const ledgerBefore = readLedger(fx)
    const backupsBefore = backupsOf(fx.backupDir) ?? []

    const r = await runCommit(fx.tools, { action: 'rollback', note: '契约测试' })

    assert.ok(readFileSync(fx.rules).equals(rulesBefore), 'rollback 改动了 AGENTS.md 字节（规则旁路）')
    assert.equal(readFileSync(fx.candidatePath, 'utf8'), '旧任务书（锚点）', 'candidate-prompt 应真的恢复锚点')

    const after = readLedger(fx)
    assert.equal(after.active['agent-rules'], undefined, 'agent-rules 的账本 active 应被回滚清掉')
    assert.equal(after.active['candidate-prompt'], undefined, 'candidate-prompt 的账本 active 应被回滚清掉')
    assert.equal(after.rollbacks.length, ledgerBefore.rollbacks.length + 2, '两条资源都应留下账本 rollback 记录')
    const newBackups = (backupsOf(fx.backupDir) ?? []).filter((n) => !backupsBefore.includes(n))
    assert.equal(newBackups.some((n) => n.startsWith('AGENTS.md.bak-')), false,
      `规则文件不应产生备份：${newBackups.join(', ')}`)
    assert.ok(r.text.includes('账本已回滚'), `应说明账本已回滚：${r.text}`)
    assert.ok(r.text.includes('AGENTS.md') && /(未写|未动|仅账本|只.*账本)/.test(r.text),
      `回执应明确规则载体未动：${r.text}`)
    assert.ok(!r.text.includes('已替换块内容'), `rollback 不应报规则落盘：${r.text}`)
  }, { candidateContent: '旧任务书（锚点）' })
})

test('★红：只有 agent-rules 浮动版本时 rollback 不得写盘/不得建规则备份', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const b = await runCommit(fx.tools, {
      action: 'branch', resource: 'agent-rules', from: 'v0.0', newContent: '- 仅规则浮动：只应在账本里被回滚。',
    })
    assert.match(b.text, /b0/)
    const m = await runCommit(fx.tools, { action: 'merge', branchId: 'b0' })
    assert.match(m.text, /已合入主干/)
    writeFileSync(fx.rules, makeRules({ evolveInner: '- 盘上漂移规则：不得被单独规则回滚覆盖。' }), 'utf8')
    const rulesBefore = readFileSync(fx.rules)
    const backupDirBefore = backupsOf(fx.backupDir)

    const r = await runCommit(fx.tools, { action: 'rollback' })

    assert.ok(readFileSync(fx.rules).equals(rulesBefore), '单独 rules 的 rollback 改动了 AGENTS.md')
    assert.equal(backupsOf(fx.backupDir), backupDirBefore, '单独 rules 的 rollback 不应新建备份')
    assert.equal(readLedger(fx).active['agent-rules'], undefined)
    assert.ok(r.text.includes('账本已回滚') && r.text.includes('AGENTS.md'), `回执应区分账本与规则载体：${r.text}`)
    assert.ok(!r.text.includes('已替换块内容') && !r.text.includes('已整文件写入'), `只规则浮动时不应声称任何落盘：${r.text}`)
  })
})

// ── ③ branch/merge/commit：账本语义，不落盘，文案诚实 ────────────────────────

test('★红：branch 不写盘，且文案不再承诺 merge 后才走落点', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    for (const [resource, file] of [['agent-rules', fx.rules], ['candidate-prompt', fx.candidatePath]]) {
      const before = readFileSync(file)
      const r = await runCommit(fx.tools, {
        action: 'branch', resource, from: 'v0.0', newContent: `候选-${resource}`,
      })
      assert.ok(readFileSync(file).equals(before), `branch(${resource}) 不应写盘`)
      assert.ok(!r.text.includes('后才走落点') && !/合入.*落点/.test(r.text),
        `branch(${resource}) 不得承诺 merge 后落盘：${r.text}`)
      assert.ok(r.text.includes('账本'), `branch(${resource}) 应说明只是账本候选：${r.text}`)
    }
  }, { candidateContent: '旧任务书（锚点）' })
})

test('★红：merge 不写盘且不承诺 commit 落盘', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const files = [fx.rules, fx.candidatePath]
    const before = files.map((f) => readFileSync(f))
    const b = await runCommit(fx.tools, {
      action: 'branch', resource: 'agent-rules', from: 'v0.0', newContent: '- merge 也不该落盘。',
    })
    assert.match(b.text, /b0/)
    const m = await runCommit(fx.tools, { action: 'merge', branchId: 'b0' })
    assert.ok(readFileSync(fx.rules).equals(before[0]) && readFileSync(fx.candidatePath).equals(before[1]),
      'merge 改动了磁盘文件')
    assert.ok(!/要落盘需再走|再走 action=commit|需再走.*commit/.test(m.text),
      `merge 不得承诺 commit 会落盘：${m.text}`)
    assert.ok(m.text.includes('账本') || m.text.includes('不落盘') || m.text.includes('未写盘'),
      `merge 应说明只改账本：${m.text}`)
  }, { candidateContent: '旧任务书（锚点）' })
})

test('★红：commit 只锚定账本、明确不写盘；任何资源盘上字节不变', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    // 同时造两份浮动候选，验证 commit 不会顺手把 candidate-prompt 也落盘。
    const e1 = await runCommit(fx.tools, {
      action: 'branch', resource: 'agent-rules', from: 'v0.0', newContent: '- 规则候选（只应入账本）。',
    })
    const e2 = await runCommit(fx.tools, {
      action: 'branch', resource: 'candidate-prompt', from: 'v0.0', newContent: '任务书候选（只应入账本）。',
    })
    assert.match(e1.text, /b0/)
    assert.match(e2.text, /b1/)
    await runCommit(fx.tools, { action: 'merge', branchId: 'b0' })
    await runCommit(fx.tools, { action: 'merge', branchId: 'b1' })
    const rulesBefore = readFileSync(fx.rules)
    const candidateBefore = readFileSync(fx.candidatePath)

    const r = await runCommit(fx.tools, { action: 'commit' })

    assert.ok(readFileSync(fx.rules).equals(rulesBefore), 'commit 改动了 AGENTS.md')
    assert.ok(readFileSync(fx.candidatePath).equals(candidateBefore), 'commit 改动了 CANDIDATE_PROMPT.md')
    assert.ok(/(未写盘|不落盘|只.*账本|未落盘)/.test(r.text), `commit 回执应明确只改账本不写盘：${r.text}`)
    const ledger = readLedger(fx)
    assert.equal(ledger.active['agent-rules'], undefined)
    assert.equal(ledger.active['candidate-prompt'], undefined)
    assert.ok(ledger.resources['agent-rules'].anchors.includes('v0.1'), '账本锚点应包含合入的 rules 版本')
    assert.ok(ledger.resources['candidate-prompt'].anchors.includes('v0.1'), '账本锚点应包含合入的 candidate 版本')
  }, { candidateContent: '旧任务书（锚点）' })
})

// ── ④ 合法路径保活：合格 verdict / candidate-prompt edit+rollback ───────────

test('合法 verdict：finding + regression + 真冻结账 ⇒ confirmed，只改 self-test 块，块外与 evolve 逐字不动且不超预算', async () => {
  await withFixture(async (fx) => {
    installPassingGate(fx, 'h-finding-test-1', RULE)
    const before = readFileSync(fx.rules, 'utf8')
    const backupBefore = backupsOf(fx.backupDir)

    const r = await runVerdict(fx.tools, {
      id: 'h-finding-test-1', verdict: 'confirm', ruleDraft: RULE, regression: '会影响旧格式化流程——已人工核对。',
    })

    assert.match(r.text, /裁决完成/, `合资格 verdict 应成功：${r.text}`)
    assert.match(r.text, /已新增 1 条/, `规则应新增进 self-test：${r.text}`)
    const after = readFileSync(fx.rules, 'utf8')
    assert.ok(after.includes(RULE), '规则未写入真实 self-test 块')
    assert.ok(extractBlockInner(after, SELF_TEST)?.includes(RULE), '规则不在 self-test 块内')
    assert.equal(extractBlockInner(after, EVOLVE), extractBlockInner(before, EVOLVE), 'evolve 块被改动了')
    assert.equal(outsideBlock(after, SELF_TEST), outsideBlock(before, SELF_TEST), 'self-test 块外字节被改动')
    assert.ok(byteLength(after) <= 64800, `写入后 ${byteLength(after)} 字节超过默认上限`)

    const saved = JSON.parse(readFileSync(fx.selfTestFile, 'utf8')).hypotheses[0]
    assert.equal(saved.status, 'confirmed')
    assert.equal(saved.note, RULE)
    assert.equal(saved.regression, '会影响旧格式化流程——已人工核对。')
    const backupsAfter = backupsOf(fx.backupDir) ?? []
    assert.ok(backupsAfter.length === (backupBefore?.length ?? 0) + 1, '合法写盘应生成一份备份')
    assert.ok(backupsAfter.some((n) => n.startsWith('AGENTS.md.bak-')), '缺少 AGENTS.md 备份')
    assert.ok(readFileSync(fx.traceFile, 'utf8').includes('"accepted":true'), '通过也应留 gate trace')
  }, { hypotheses: [findingHypothesis()] })
})

test('合法 candidate-prompt edit/rollback：工具级真实更新与恢复，AGENTS 字节始终不动', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const rulesBefore = readFileSync(fx.rules)

    const e = await runCommit(fx.tools, {
      action: 'edit', resource: 'candidate-prompt', newContent: '新的任务说明书（工具级落盘）。',
    })
    assert.match(e.text, /已整文件写入/, `candidate edit 应真实写文件：${e.text}`)
    assert.equal(readFileSync(fx.candidatePath, 'utf8'), '新的任务说明书（工具级落盘）。')
    assert.ok(readFileSync(fx.rules).equals(rulesBefore), 'candidate edit 不应改 AGENTS.md')
    assert.ok(readdirSync(fx.backupDir).some((n) => n.startsWith('CANDIDATE_PROMPT.md.bak-')), 'candidate edit 应有备份')

    const rb = await runCommit(fx.tools, { action: 'rollback' })
    assert.ok(rb.text.includes('账本已回滚'), `rollback 应说明账本已回滚：${rb.text}`)
    assert.equal(readFileSync(fx.candidatePath, 'utf8'), '旧任务说明书（锚点）。', 'candidate-prompt rollback 应恢复盘上文件')
    assert.ok(readFileSync(fx.rules).equals(rulesBefore), 'candidate rollback 不应改 AGENTS.md')
    assert.ok(!rb.text.includes('已替换块内容'), `candidate-only rollback 不应报规则落盘：${rb.text}`)
    const ledger = readLedger(fx)
    assert.equal(ledger.active['candidate-prompt'], undefined)
    assert.equal(ledger.active['agent-rules'], undefined)
  }, { candidateContent: '旧任务说明书（锚点）。' })
})

test('★红：candidate-prompt rollback 落盘失败 ⇒ 账本恢复原字节（未回滚）、文件未恢复、回执明确失败且无 .tmp 残留', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const e = await runCommit(fx.tools, {
      action: 'edit', resource: 'candidate-prompt', newContent: '新的任务说明书（浮动候选，等待回滚）。',
    })
    assert.match(e.text, /已整文件写入/, `夹具：candidate edit 应真实落盘：${e.text}`)
    const rulesBefore = readFileSync(fx.rules)
    const ledgerBefore = readFileSync(fx.ledgerFile, 'utf8')
    const ledgerStateBefore = JSON.parse(ledgerBefore)
    assert.equal(ledgerStateBefore.active['candidate-prompt'], 'v0.1', '夹具：candidate 应有浮动版本 v0.1')

    // 让回滚写盘必然在 rename 阶段失败：把目标文件路径替换为目录。
    // 同时验证 commitFileWrite 失败时会清理 argv 旁边的 .tmp，不把临时产物留在盘上。
    rmSync(fx.candidatePath, { force: true })
    mkdirSync(fx.candidatePath)
    assert.ok(statSync(fx.candidatePath).isDirectory())

    const r = await runCommit(fx.tools, { action: 'rollback' })

    assert.match(r.text, /回滚.*失败|⛔/, `工具应返回失败回执而不是成功：${r.text}`)
    assert.ok(r.text.includes('账本未回滚'), `回执应明确账本未回滚：${r.text}`)
    assert.ok(r.text.includes('文件未恢复'), `回执应明确文件未恢复：${r.text}`)
    assert.ok(r.text.includes('原因'), `回执应带失败原因：${r.text}`)
    assert.equal(readFileSync(fx.ledgerFile, 'utf8'), ledgerBefore, '落盘失败后 ledger.json 必须逐字节恢复回滚前')
    const ledgerAfter = readLedger(fx)
    assert.equal(ledgerAfter.active['candidate-prompt'], 'v0.1', 'ledger active 不应被清掉')
    assert.deepEqual(ledgerAfter.rollbacks, ledgerStateBefore.rollbacks, 'ledger rollbacks 不应多记一条')
    assert.ok(readFileSync(fx.rules).equals(rulesBefore), '失败的回滚不应碰 AGENTS.md')
    assert.equal(existsSync(fx.candidatePath + '.tmp'), false, '失败写盘不应残留 .tmp')
    assert.ok(statSync(fx.candidatePath).isDirectory(), '目标路径夹具未被意外替换')
  }, { candidateContent: '旧任务说明书（锚点）。' })
})

test('★红：仅 candidate 浮动回滚时，回执“规则锚点”报真实当前锚点 v0.1（不是回退 v0.0）', async () => {
  await withFixture(async (fx) => {
    await initLedger(fx)
    const b = await runCommit(fx.tools, {
      action: 'branch', resource: 'agent-rules', from: 'v0.0', newContent: '- 规则锚点 v0.1（只入账本，不写盘）。',
    })
    assert.match(b.text, /b0/)
    await runCommit(fx.tools, { action: 'merge', branchId: 'b0' })
    await runCommit(fx.tools, { action: 'commit' })
    assert.ok(readLedger(fx).resources['agent-rules'].anchors.includes('v0.1'), '夹具：rules 锚点应已有 v0.1')
    assert.equal(readLedger(fx).active['agent-rules'], undefined, '夹具：rules 不应有浮动版本')

    const e = await runCommit(fx.tools, {
      action: 'edit', resource: 'candidate-prompt', newContent: '新的任务说明书（仅 candidate 浮动）。',
    })
    assert.match(e.text, /已整文件写入/)
    const r = await runCommit(fx.tools, { action: 'rollback' })

    assert.ok(r.text.includes('账本已回滚：candidate-prompt'), `应只回滚 candidate-prompt：${r.text}`)
    assert.match(r.text, /规则锚点 v0\.1/, `只回滚 candidate 时规则锚点应报当前 v0.1：${r.text}`)
    assert.ok(!r.text.includes('规则锚点 v0.0'), `不得把规则锚点错报成初值 v0.0：${r.text}`)
    assert.equal(readFileSync(fx.candidatePath, 'utf8'), '旧任务说明书（锚点）。')
  }, { candidateContent: '旧任务说明书（锚点）。' })
})

// ── ⑤ 预算负例（工具级）────────────────────────────────────────────────────

test('超预算 verdict：AGENTS Buffer 不变、无截断/无新备份，回执明确“未写入/over-budget”', async () => {
  await withFixture(async (fx) => {
    installPassingGate(fx, 'h-finding-test-1', RULE)
    const before = readFileSync(fx.rules)
    const backupsBefore = backupsOf(fx.backupDir)

    const r = await runVerdict(fx.tools, {
      id: 'h-finding-test-1', verdict: 'confirm', ruleDraft: RULE, regression: '预算边界回归。',
    })

    assert.ok(readFileSync(fx.rules).equals(before), '超预算拒写仍改动了 AGENTS.md 字节')
    assert.ok(r.text.includes('未写入') && r.text.includes('over-budget'), `回执应明确预算拒写：${r.text}`)
    assert.equal(backupsOf(fx.backupDir), backupsBefore, '预算拒写不应新建备份')
    const saved = JSON.parse(readFileSync(fx.selfTestFile, 'utf8')).hypotheses[0]
    assert.equal(saved.status, 'confirmed', '当前实现是先把裁决记入假设库，再尝试布线；回执中的“未写入”只指规则载体')
  }, {
    hypotheses: [findingHypothesis()],
    configPatch: { maxBytes: byteLength(makeRules()) + 10 },
  })
})

// ── ⑥ 相邻既有构建问题：spawn 顶层 prompt/parent 行为 ───────────────────────

test('★红：rewrite_evaluate(spawn) 按真实 startActivation 契约传顶层 prompt/parent，不再包 request', async () => {
  let captured
  const child = {
    childId: 'child-spawn-test-1',
    name: 'rewrite-run-0',
    result: Promise.resolve({ stopReason: 'completed', output: [] }),
  }
  const subagents = {
    startActivation: async (spec) => {
      captured = spec
      return child
    },
  }
  const agents = [{ id: 'root-agent-test', session: { header: { delegationDepth: 0 } } }]
  await withFixture(async (fx) => {
    const r = await runEvaluate(fx.tools, { action: 'spawn' })
    assert.match(r.text, /子智能体已派发/, `spawn 应成功调用桩：${r.text}`)
    assert.ok(captured !== undefined, '没有调用 startActivation')
    assert.equal(captured.provider, 'spawn')
    assert.equal(captured.delivery, 'caller')
    assert.equal(captured.label, 'rewrite-run-0')
    assert.equal(captured.parent, agents[0], 'parent 必须位于顶层且是选中的根 agent')
    assert.ok(Array.isArray(captured.prompt) && captured.prompt[0]?.type === 'text', 'prompt 必须在顶层且为 ContentBlock[]')
    assert.ok(captured.prompt[0].text.includes('【输出】'), 'prompt 应包含任务输出要求')
    assert.equal(Object.hasOwn(captured, 'request'), false, '不得再传已不存在的 request 包装')
    assert.equal(Object.hasOwn(captured, 'agentOptions'), false, '未指定时不要写无用的 agentOptions: undefined')
    const runFiles = readdirSync(join(fx.evolveDataDir, 'runs'))
    assert.equal(runFiles.length, 1, 'spawn 应照常记一条 run')
    const savedRun = JSON.parse(readFileSync(join(fx.evolveDataDir, 'runs', runFiles[0]), 'utf8'))
    assert.equal(savedRun.sessionId, child.childId)
  }, {
    workspaceReady: true,
    ctxOptions: { agents, subagents },
  })
})
