import type { ElectronApplication } from '@playwright/test'

import type { SpriteState } from '../../src/shared/types'
import { expect, test } from './fixtures'

async function setState(app: ElectronApplication, state: SpriteState): Promise<void> {
  await app.evaluate(({ BrowserWindow }, state) => {
    const win = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().endsWith('/index.html'),
    )
    if (win === undefined) throw new Error('宠物窗口不存在')
    win.webContents.send('pet:event', { type: 'pet-state', spriteState: state })
  }, state)
}

/**
 * 0.4.3 A3 起精灵由 ControlledPetSprite 用 Canvas 绘制，并逐帧发送 hit-mask 快照。
 * 不再有 `<img class="pet-sprite__image">`；这里验证画布就绪/命中盒/静态模式切换。
 */
test('三态精灵画布就绪、命中盒固定，减少动态切静态并停止 CSS 动画', async ({ petApp, petPage }) => {
  await petPage.emulateMedia({ reducedMotion: 'no-preference' })
  const sprite = petPage.locator('.pet-sprite')
  await expect(sprite).toHaveAttribute('data-hit-mask-ready', 'true', { timeout: 20_000 })
  await expect(sprite).toHaveAttribute('data-static', 'false')
  await expect(petPage.locator('.controlled-pet__canvas')).toBeVisible()

  for (const state of ['idle', 'happy', 'sleepy'] as const) {
    await setState(petApp, state)
    await expect(petPage.locator(`.pet-sprite--${state}`)).toHaveCount(1)
    expect(await sprite.boundingBox()).toEqual({ x: 40, y: 4, width: 240, height: 240 })
    await petPage.emulateMedia({ reducedMotion: 'reduce' })
    await expect(sprite).toHaveAttribute('data-static', 'true')
    await expect(petPage.locator('.controlled-pet__canvas')).toBeVisible()
    const animation = await petPage.locator('.pet-sprite__body').evaluate((element) => {
      const view = globalThis as unknown as {
        getComputedStyle: (element: unknown) => { animationName: string }
      }
      return view.getComputedStyle(element).animationName
    })
    expect(animation).toBe('none')
    await petPage.emulateMedia({ reducedMotion: 'no-preference' })
  }

  // 正常动态模式下画布逐帧变化（静置 idle 也应有呼吸/眨眼帧变化）
  await petPage.emulateMedia({ reducedMotion: 'no-preference' })
  const first = await sprite.screenshot()
  await expect
    .poll(async () => !first.equals(await sprite.screenshot()), {
      timeout: 8_000,
      intervals: [200, 300, 400],
    })
    .toBe(true)
})

test('隐藏窗口暂停为静态帧，显示后恢复动态画布', async ({ petApp, petPage }) => {
  const sprite = petPage.locator('.pet-sprite')
  await petPage.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(sprite).toHaveAttribute('data-hit-mask-ready', 'true', { timeout: 20_000 })
  await expect(sprite).toHaveAttribute('data-static', 'false')

  try {
    await petApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().endsWith('/index.html'))
        ?.hide(),
    )
    await expect(sprite).toHaveAttribute('data-static', 'true')
    await expect(petPage.locator('.pet-sprite__body')).toHaveAttribute(
      'data-animation-paused',
      'true',
    )
    await expect(petPage.locator('.controlled-pet__canvas')).toBeVisible()
  } finally {
    await petApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().endsWith('/index.html'))
        ?.show(),
    )
  }
  await expect(sprite).toHaveAttribute('data-static', 'false')
  await expect(petPage.locator('.controlled-pet__canvas')).toBeVisible()
})
