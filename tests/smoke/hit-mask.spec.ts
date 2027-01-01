/**
 * 0.4.3 A3 透明命中快照冒烟（契约 2.2）
 *
 * 只覆盖可确定的契约/快照语义，**不冒充物理点击**：
 * - PetApi 暴露 sendHitMaskSnapshot；非法入参/非法 frameId/奇异矩阵被拒绝；
 * - 合法快照 accepted；旧 generation / 旧 seq 被拒绝；
 * - 托盘「重试角色交互」会通知 renderer（hit-mask-retry），重试后新 generation 快照可再接受。
 *
 * 真实透明点击、混合 DPI、帧/合成同步、无快照/过期 250ms 的角色穿透与气泡/HUD 可点、
 * A1 session 活跃时 hit-mask 不抢，必须宿主真机按 docs/qa-checklist §12 执行；
 * 快照过期/generation/seq/retry 的纯运行时语义另由 tests/unit/hit-mask.test.ts 覆盖。
 *
 * 注：产品 renderer 会持续发送真实快照；本文件的合成快照用独立随机 generation，
 * 断言只依赖「新 generation 接受、已见 generation 拒绝」等与并发快照共存仍成立的规则。
 *
 * 本机 DSH 沙箱内 Electron 无法启动（spawn EPERM），由宿主执行 `pnpm smoke`。
 */
import type { ElectronApplication, Page } from '@playwright/test'
import type { Menu } from 'electron'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type {
  HitMaskLayer,
  HitMaskSnapshotInput,
  HitMaskSnapshotResult,
  PetApi,
} from '../../src/shared/ipc'
import { expect, test } from './fixtures'

interface ManifestLike {
  frames: Array<{ id: string }>
}

const MANIFEST_PATH = resolve(__dirname, '../../assets/hit-masks/manifest.json')
const MANIFEST = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ManifestLike
const FRAME_ID = MANIFEST.frames[0]?.id
if (FRAME_ID === undefined) throw new Error('hit-mask manifest 缺少帧')

/** 480×480 source → 240×240 DIP（sprite 位于内容区 40,4）；仅用于快照合法矩阵。 */
const LAYER: HitMaskLayer = {
  frameId: FRAME_ID,
  matrix: [0.5, 0, 0, 0.5, 40, 4],
  opacity: 1,
}

async function captureTray(app: ElectronApplication, pet: Page): Promise<void> {
  await app.evaluate(({ Tray }) => {
    const state = globalThis as unknown as { smokeTrayMenu: Menu | null }
    state.smokeTrayMenu = null
    const original = Tray.prototype.setContextMenu
    Tray.prototype.setContextMenu = function (menu) {
      state.smokeTrayMenu = menu
      return original.call(this, menu)
    }
  })
  await pet.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.updateSettings({}))
}

async function clickTray(app: ElectronApplication, label: string): Promise<void> {
  await app.evaluate((_electron, label) => {
    const state = globalThis as unknown as { smokeTrayMenu: Menu | null }
    const item = state.smokeTrayMenu?.items.find((entry) => entry.label.includes(label))
    if (item === undefined) throw new Error(`托盘入口缺失: ${label}`)
    item.click()
  }, label)
}

async function sendSnapshots(
  page: Page,
  inputs: readonly HitMaskSnapshotInput[],
): Promise<HitMaskSnapshotResult[]> {
  return page.evaluate(async (payloads) => {
    const pet = (globalThis as unknown as { pet: PetApi }).pet
    // 同一任务内同步发出，减少与产品 renderer 逐帧快照交错的窗口
    const promises = payloads.map((input) => pet.sendHitMaskSnapshot(input))
    return Promise.all(promises)
  }, inputs)
}

test('① 契约：sendHitMaskSnapshot 存在；非法入参/未知 frameId/奇异矩阵被拒绝', async ({
  petPage,
}) => {
  await expect(petPage.locator('.pet-sprite')).toBeVisible()
  const available = await petPage.evaluate(
    () =>
      typeof (globalThis as unknown as { pet: Record<string, unknown> }).pet['sendHitMaskSnapshot'],
  )
  expect(available).toBe('function')

  const schemaRejected = await petPage.evaluate(async (layer) => {
    const pet = (globalThis as unknown as { pet: Record<string, unknown> }).pet
    const send = pet['sendHitMaskSnapshot'] as (input: unknown) => Promise<unknown>
    const attempts = [
      () => send({ generation: '', seq: 1, layers: [layer] }),
      () => send({ generation: 'g', seq: 1, layers: [] }),
      () => send({ generation: 'g', seq: 1, layers: [layer, layer, layer] }),
      () => send({ generation: 'g', seq: 1, layers: [{ ...layer, opacity: 2 }] }),
    ]
    const outcomes: boolean[] = []
    for (const attempt of attempts) {
      try {
        await attempt()
        outcomes.push(false)
      } catch {
        outcomes.push(true)
      }
    }
    return outcomes
  }, LAYER)
  expect(schemaRejected).toEqual([true, true, true, true])

  const rejections = await sendSnapshots(petPage, [
    { generation: 'smoke-a3-unknown', seq: 1, layers: [{ ...LAYER, frameId: 'no-such-frame' }] },
    {
      generation: 'smoke-a3-singular',
      seq: 1,
      layers: [
        {
          ...LAYER,
          matrix: [0, 0, 0, 0, 0, 0] as [number, number, number, number, number, number],
        },
      ],
    },
  ])
  expect(rejections[0]).toEqual({ accepted: false, reason: 'unknown-frame' })
  expect(rejections[1]).toEqual({ accepted: false, reason: 'invalid-layer' })
})

test('② 快照语义：新 generation 接受、旧 generation/旧 seq 拒绝', async ({ petPage }) => {
  const results = await sendSnapshots(petPage, [
    { generation: 'smoke-gen-a', seq: 1, layers: [LAYER] },
    { generation: 'smoke-gen-b', seq: 1, layers: [LAYER] },
    // 已见过的 generation a（无论当前是 b 还是产品 renderer 的 generation）必须拒绝
    { generation: 'smoke-gen-a', seq: 2, layers: [LAYER] },
  ])
  expect(results[0]).toEqual({ accepted: true, reason: null })
  expect(results[1]).toEqual({ accepted: true, reason: null })
  expect(results[2]).toMatchObject({ accepted: false, reason: 'stale-generation' })

  // 旧 seq：同一新 generation 内 seq 递减/重复必须拒绝
  const seqResults = await sendSnapshots(petPage, [
    { generation: 'smoke-gen-seq', seq: 5, layers: [LAYER] },
    { generation: 'smoke-gen-seq', seq: 4, layers: [LAYER] },
  ])
  expect(seqResults[0]).toEqual({ accepted: true, reason: null })
  // 产品和测试并发时可能有 renderer 快照交错；两种拒绝都说明旧 seq 未被应用
  expect(['stale-seq', 'stale-generation']).toContain(seqResults[1]?.reason ?? '')
  expect(seqResults[1]?.accepted).toBe(false)
})

test('③ 托盘「重试角色交互」：通知 renderer、清快照后新 generation 可再次接受', async ({
  petApp,
  petPage,
}) => {
  await captureTray(petApp, petPage)
  // 先建立合法快照，确保 retry 有内容可清
  const before = await sendSnapshots(petPage, [
    { generation: 'smoke-retry-before', seq: 1, layers: [LAYER] },
  ])
  expect(before[0]).toEqual({ accepted: true, reason: null })

  // Await listener registration before triggering the main-process action.
  await petPage.evaluate(() => {
    const state = globalThis as unknown as { pet: PetApi; smokeRetryReceived: boolean }
    state.smokeRetryReceived = false
    const off = state.pet.onEvent((event) => {
      if (event.type !== 'hit-mask-retry') return
      state.smokeRetryReceived = true
      off()
    })
  })
  await clickTray(petApp, '重试角色交互')
  await petPage.waitForFunction(
    () => (globalThis as unknown as { smokeRetryReceived: boolean }).smokeRetryReceived,
  )

  // retry 重载 manifest/清空快照；新 generation 快照应再次接受（产品 renderer 也会重发）
  const after = await sendSnapshots(petPage, [
    { generation: 'smoke-retry-after', seq: 1, layers: [LAYER] },
  ])
  expect(after[0]).toEqual({ accepted: true, reason: null })
  await expect(petPage.locator('.pet-sprite')).toBeVisible()
  await expect(petApp.windows().length).toBeGreaterThan(0)
})

// 显式不测试：无快照/过期 250ms 的角色穿透、气泡/HUD 可点、A1 session 锁优先级。
// 这些依赖真实光标位置/物理按下或运行时内部状态，合成快照无法可靠证明；
// 由宿主按 docs/qa-checklist §12 (QA-101..QA-108) 真机执行，不能写成自动通过。
