/**
 * IPC 通道常量（zod-free，Lead 维护；ADR-0004 契约 v1）
 *
 * 为什么单独一个文件：`sandbox:true` 的 preload 只能 `require('electron')`，不能加载第三方包。
 * 若 preload 从 `ipc.ts` 引入通道常量，会把 zod 一起带进运行时依赖（electron-vite 默认外置
 * dependencies，产物会出现 `require("zod")` → preload 加载失败、`window.pet` 不注入）。
 * 因此通道常量放在本文件，preload 只引这里；`ipc.ts` 负责 zod/类型，仅 main 与 renderer 类型层使用。
 *
 * 当前通道 = **51 个 invoke + 1 个推送通道**（0.6.0 增加 7 项专注通道，0.5.2 增加备份，0.5.1 增加项目排序）；历史 40 invoke（0.5.0 契约 3.0：追加任务今日/日志与日志查询×2；
 * 2.1：追加 4 个 drag 通道；0.4.0 契约 2.0：删除旧 tasks:checkin，新增 tasks:set-archived 与 6 个 habits 通道）。
 */
export const IPC = {
  // app
  focusGet: 'pet:focus:get',
  focusStart: 'pet:focus:start',
  focusPause: 'pet:focus:pause',
  focusResume: 'pet:focus:resume',
  focusStop: 'pet:focus:stop',
  focusStartBreak: 'pet:focus:start-break',
  focusUpdateDurations: 'pet:focus:update-durations',
  appBootstrap: 'pet:app:bootstrap',
  // 窗口
  windowSetClickThrough: 'pet:window:set-click-through',
  windowGetClickThrough: 'pet:window:get-click-through',
  windowMoveBy: 'pet:window:move-by',
  windowSetVisible: 'pet:window:set-visible',
  windowResetPosition: 'pet:window:reset-position',
  windowGetPlacement: 'pet:window:get-placement',
  windowShowContextMenu: 'pet:window:show-context-menu',
  // v1.1（minor）：气泡可见性 → 命中区域（renderer 显示/隐藏气泡时通知 main）
  windowSetBubbleVisible: 'pet:window:set-bubble-visible',
  // v1.2（minor）：气泡实际矩形 → 精确命中区域（替代固定 300×140 近似）
  windowSetBubbleRegion: 'pet:window:set-bubble-region',
  // 2.1（0.4.3 minor）：显式拖拽会话（仅 pet 窗口；位置由 main 读 DIP）
  windowDragBegin: 'pet:window:drag-begin',
  windowDragUpdate: 'pet:window:drag-update',
  windowDragHeartbeat: 'pet:window:drag-heartbeat',
  windowDragEnd: 'pet:window:drag-end',
  // 2.2（0.4.3 A3 minor）：角色透明命中快照（仅 pet；renderer 帧/矩阵，不传图片）
  windowHitMaskSnapshot: 'pet:window:hit-mask-snapshot',
  // 设置
  settingsGet: 'pet:settings:get',
  settingsUpdate: 'pet:settings:update',
  backupCreate: 'pet:backup:create',
  backupInspect: 'pet:backup:inspect',
  backupRestoreNew: 'pet:backup:restore-new',
  // 任务清单（v1.5 minor；自用 MVP）
  tasksList: 'pet:tasks:list',
  tasksCreate: 'pet:tasks:create',
  tasksUpdate: 'pet:tasks:update',
  tasksToggle: 'pet:tasks:toggle',
  tasksDelete: 'pet:tasks:delete',
  tasksStats: 'pet:tasks:stats',
  tasksRestore: 'pet:tasks:restore',
  tasksOpen: 'pet:tasks:open',
  // 0.4（major 2.0）：任务搁置/恢复
  tasksSetArchived: 'pet:tasks:set-archived',
  // 0.5.0（major 3.0）：手动今日、不可恢复日志归档与只读日历日志
  tasksSetToday: 'pet:tasks:set-today',
  tasksLog: 'pet:tasks:log',
  journalMonth: 'pet:journal:month',
  journalDay: 'pet:journal:day',
  // 0.4（major 2.0）：独立打卡（无旧 checkin 历史通道）
  habitsList: 'pet:habits:list',
  habitsCreate: 'pet:habits:create',
  habitsUpdate: 'pet:habits:update',
  habitsDelete: 'pet:habits:delete',
  habitsCheckin: 'pet:habits:checkin',
  habitsHistory: 'pet:habits:history',
  // 项目（0.3.1b，契约 1.8 minor）：项目 CRUD；项目任务仍走 tasks:*（scope='project'）
  projectsList: 'pet:projects:list',
  projectsCreate: 'pet:projects:create',
  projectsUpdate: 'pet:projects:update',
  projectsDelete: 'pet:projects:delete',
  projectsReorder: 'pet:projects:reorder',
  // main → renderer 推送（唯一事件通道）
  event: 'pet:event',
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

/** 所有 invoke 通道（排除唯一的 main→renderer 推送通道 pet:event） */
export type IpcInvokeChannel = Exclude<IpcChannel, typeof IPC.event>
