/**
 * 0.4.3 全局搁置数字角标冒烟（task-32）
 *
 * 覆盖：
 * - 零态弱化显示 + 完整数量 aria（aria-hidden 徽章文字只做视觉）；
 * - N / >99 显示 99+，但 aria-label 始终是完整数量；
 * - 初始加载、切页（待办/打卡/项目）不播放提示；
 * - 数量增加时单次 400ms 提示（data-archived-pulse），不持续闪；
 * - prefers-reduced-motion 下静态变色（动画名 none）；
 * - 重启后首次加载不播放提示。
 *
 * 角标计数口径（0.4.3）：全局「未完成且已搁置」，不受今日/分类/项目筛选影响；
 * 0.5 起再排除日志归档。这里通过合成任务/隔离 profile 验证，不读取个人数据。
 *
 * 本机 DSH 沙箱内 Electron 无法启动（spawn EPERM），由宿主执行 `pnpm smoke`。
 */
import { _electron as electron, test as baseTest } from '@playwright/test'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { PetApi } from '../../src/shared/ipc'
import { expect, test } from './fixtures'
import { prepareTaskIsolation } from './task-isolation'

const MAIN_ENTRY = resolve(__dirname, '../../out/main/index.js')

async function openTasks(petApp: ElectronApplication, petPage: Page): Promise<Page> {
  const opened = petApp.waitForEvent('window')
  await petPage.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.openTasks())
  const page = await opened
  await expect(page.getByRole('heading', { level: 1, name: '任务清单' })).toBeVisible()
  return page
}

function archiveEntry(page: Page): Locator {
  return page.locator('.tasks__archive-entry')
}

/** 合成 N 条已完成创建并搁置的任务（不读个人数据） */
async function seedArchived(petPage: Page, count: number, prefix = '角标任务'): Promise<void> {
  await petPage.evaluate(
    async ({ count, prefix }) => {
      const pet = (globalThis as unknown as { pet: PetApi }).pet
      for (let index = 1; index <= count; index += 1) {
        const task = await pet.createTask({
          title: `${prefix}${String(index)}`,
          clientRequestId: crypto.randomUUID(),
          addToToday: false,
        })
        await pet.setTaskArchived({ id: task.id, archived: true })
      }
    },
    { count, prefix },
  )
}

async function expectBadge(
  page: Page,
  expected: { count: number; text: string; pulse?: boolean },
): Promise<void> {
  const entry = archiveEntry(page)
  await expect(entry).toHaveAttribute('data-archived-count', String(expected.count), {
    timeout: 15_000,
  })
  await expect(entry).toHaveAttribute('aria-label', `打开搁置任务清单，共 ${expected.count} 项`)
  await expect(entry.locator('.tasks__archive-badge')).toHaveText(expected.text)
  if (expected.pulse !== undefined) {
    await expect(entry).toHaveAttribute('data-archived-pulse', expected.pulse ? 'true' : 'false')
  }
}

test('① 零态：弱化显示 + 完整 aria；初始加载与切页（待办/项目/打卡）不播放提示', async ({
  petApp,
  petPage,
}) => {
  const page = await openTasks(petApp, petPage)
  await expectBadge(page, { count: 0, text: '0', pulse: false })
  await expect(archiveEntry(page)).toHaveClass(/tasks__archive-entry--zero/)
  await expect(archiveEntry(page).locator('.tasks__archive-badge')).toHaveClass(
    /tasks__archive-badge--zero/,
  )

  // 切到项目分类（空态）
  await page.getByRole('group', { name: '任务分类' }).getByRole('button', { name: '项目' }).click()
  await expect(page.getByText('还没有项目，先建一个')).toBeVisible()
  await expectBadge(page, { count: 0, text: '0', pulse: false })

  // 切到打卡页：入口迁移到顶部一级导航右侧，仍显示全局数量且不播提示
  await page.getByRole('tab', { name: '打卡', exact: true }).click()
  await expect(page.getByText(/每项独立/)).toBeVisible({ timeout: 15_000 })
  await expectBadge(page, { count: 0, text: '0', pulse: false })

  await page.getByRole('tab', { name: '待办', exact: true }).click()
  await expectBadge(page, { count: 0, text: '0', pulse: false })
})

test('② 数字角标：N=3 显示 3；>99 显示 99+，aria 仍为完整数量', async ({ petApp, petPage }) => {
  await seedArchived(petPage, 3)
  const page = await openTasks(petApp, petPage)
  await expectBadge(page, { count: 3, text: '3', pulse: false })

  // 再合成 97 条 → 100：视觉显示 99+，辅助技术/标题得到完整数量
  await seedArchived(petPage, 97, '角标批量任务')
  await expectBadge(page, { count: 100, text: '99+' })
  await expect(archiveEntry(page)).toHaveAttribute('title', '搁置任务：100 项（全部分类与项目）')
  await expect(archiveEntry(page)).not.toHaveClass(/tasks__archive-entry--zero/)
})

test('③ 数量增加单次 400ms 提示；初始不播；减少动态静态变色', async ({ petApp, petPage }) => {
  const page = await openTasks(petApp, petPage)
  await expectBadge(page, { count: 0, text: '0', pulse: false })

  // 增加 → 只一次 pulse；徽章长度变化不持续闪
  await seedArchived(petPage, 1, '角标提示任务')
  const entry = archiveEntry(page)
  await expect(entry).toHaveAttribute('data-archived-pulse', 'true', { timeout: 5_000 })
  await expect(entry).toHaveClass(/tasks__archive-entry--pulse/)
  await expectBadge(page, { count: 1, text: '1' })
  // 400ms 后自动结束
  await expect(entry).toHaveAttribute('data-archived-pulse', 'false', { timeout: 5_000 })
  await expect(entry).not.toHaveClass(/tasks__archive-entry--pulse/)

  // 减少不播放提示，且再次增加仍只触发一次
  await petPage.evaluate(async () => {
    const pet = (globalThis as unknown as { pet: PetApi }).pet
    const archived = await pet.listTasks({ scope: 'all', view: 'archived', category: null })
    const first = archived.tasks[0]
    if (first === undefined) throw new Error('缺少搁置任务')
    await pet.setTaskArchived({ id: first.id, archived: false })
  })
  await expectBadge(page, { count: 0, text: '0', pulse: false })

  // 减少动态效果：仍标记 pulse 数据，但 CSS 动画为 none（静态变色）
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await seedArchived(petPage, 1, '角标减少动态任务')
  await expect(entry).toHaveAttribute('data-archived-pulse', 'true', { timeout: 5_000 })
  const animation = await entry.evaluate((element) => {
    // tsconfig.node 的 lib 不含 DOM：通过 globalThis 取浏览器的 getComputedStyle
    const view = globalThis as unknown as {
      getComputedStyle: (target: unknown) => { animationName: string; animationDuration: string }
    }
    const style = view.getComputedStyle(element)
    return { name: style.animationName, duration: style.animationDuration }
  })
  expect(animation.name).toBe('none')
  await page.emulateMedia({ reducedMotion: null })
  await expect(entry).toHaveAttribute('data-archived-pulse', 'false', { timeout: 5_000 })
})

// ---------------------------------------------------------------------------
// 重启初始加载不播：独立 profile 启动 → 合成 1 条搁置 → 退出 → 重启
// ---------------------------------------------------------------------------

function isolatedEnv(profile: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  env['APPDATA'] = profile
  env['LOCALAPPDATA'] = profile
  env['WHALE_050_DATA_ROOT'] = prepareTaskIsolation(profile)
  delete env['ELECTRON_RUN_AS_NODE']
  delete env['ELECTRON_RENDERER_URL']
  delete env['WHALE_PET_HIT_TRACE']
  return env
}

function launchIsolated(profile: string): Promise<ElectronApplication> {
  return electron.launch({
    args: [MAIN_ENTRY, `--user-data-dir=${profile}`],
    env: isolatedEnv(profile),
  })
}

baseTest('④ 重启后首次加载不播放角标提示：合成 1 条搁置 → 退出 → 重启仍静默', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'whale-pet-archive-badge-'))
  let first: ElectronApplication | undefined
  let second: ElectronApplication | undefined
  try {
    first = await launchIsolated(profile)
    const pet = await first.firstWindow()
    await expect(pet.locator('.pet-sprite')).toBeVisible()
    await pet.evaluate(async () => {
      const api = (globalThis as unknown as { pet: PetApi }).pet
      const task = await api.createTask({
        title: '重启角标任务',
        clientRequestId: crypto.randomUUID(),
        addToToday: false,
      })
      await api.setTaskArchived({ id: task.id, archived: true })
    })
    await first.close()
    first = undefined

    second = await launchIsolated(profile)
    const pet2 = await second.firstWindow()
    await expect(pet2.locator('.pet-sprite')).toBeVisible()
    const opened = second.waitForEvent('window')
    await pet2.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.openTasks())
    const page = await opened
    await expect(page.getByRole('heading', { level: 1, name: '任务清单' })).toBeVisible()
    // 首次加载只记录基线，不播放 400ms 提示
    await expectBadge(page, { count: 1, text: '1', pulse: false })
    await page.waitForTimeout(600)
    await expectBadge(page, { count: 1, text: '1', pulse: false })
  } finally {
    try {
      if (first !== undefined) await first.close()
      if (second !== undefined) await second.close()
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    }
  }
})
