/**
 * IPC 契约版本（Lead 维护）
 *
 * A13：契约「只加不改」。应用是 main/preload/renderer 同包交付，运行时必须精确匹配；
 * major/minor 规则只用于评审和版本号演进，不用于放宽同包运行时握手。
 * - 新增通道 / 新增可选字段 / 新增响应字段 → minor +1（向后兼容）
 * - 删除、重命名、修改字段语义或必填性 → major +1（需要同步迁移 renderer 与 preload）
 *
 * 版本不一致时：renderer 必须显示「客户端版本过旧/过新」并禁止调用业务 IPC，
 * 不能静默降级（避免半写入）。
 *
 * 3.3.0（0.6.0）：新增独立专注计时与推送，51 invoke + 1 event。
 *
 * 3.2.0（0.5.2）：新增 3 个 settings-only 本地备份/恢复通道，44 invoke + 1 event。
 *
 * 3.1.0（0.5.1）：新增 projects:reorder（仅任务窗）及 HUD today 档，41 invoke + 1 event。
 *
 * 3.0.0（0.5.0）：tasks:create 改为必填幂等键/今日选择，list/stats 今日语义改变；新增
 * tasks:set-today、tasks:log、journal:month/day；共 40 invoke + 1 event。
 *
 * 2.2.0（0.4.3 A3）：新增 pet:window:hit-mask-snapshot（仅 pet；renderer 帧/矩阵，不传图片）；
 * pet:event 追加 hit-mask-retry；共 36 invoke + 1 event。
 *
 * 2.1.0（0.4.3）：新增 pet:window:drag-begin/update/heartbeat/end；仅 pet 窗口；
 * 新 session 存活期间旧 window:move-by 拒绝位移（非 session 行为不变）；共 35 invoke + 1 event。
 *
 * 2.0.0（0.4.0）：删除旧整体打卡 `tasks:checkin` 与 TaskStats 旧打卡字段（major）；
 * tasks 新增 set-archived；新增 habits list/create/update/delete/checkin/history；
 * 共 31 invoke + 1 event。
 *
 * 1.10.0（0.3.3）：pet:event 追加 pet-action 瞬时动作；无新增 invoke、数据变更。
 *
 * 1.9.0（0.3.2）：Bootstrap.urgentTasks + `pet:event.tasks-urgent`（HUD）；settings 新增可选
 * `hudScope`（仅紧急 / 紧急+今日到期）。无新增 invoke 通道（25 invoke + 1 event）。
 *
 * 1.8.0（0.3.1b）：新增 projects:list/create/update/delete（4 个 invoke）；`tasks:list` 增加
 * project scope；`tasks:create` 增加可选 projectId；Task/Project 的 XOR 校验由 store 保证。
 *
 * 1.7.0（0.3.1a）：settings 新增可选字段 `reminderLeadMin`；任务模型切 tasks.json v2
 * （三分类、importance=urgent、Task.projectId/todayPinnedDayKey）。
 */
export const IPC_VERSION = '3.3.0'

export const IPC_VERSION_MAJOR = 3
export const IPC_VERSION_MINOR = 3
export const IPC_VERSION_PATCH = 0

/** 契约兼容规则说明（用于 README / AGENTS / 错误提示） */
export const IPC_COMPAT_RULE =
  '契约只加不改：新增用 minor，删除/改语义用 major；跨 major 必须由 Lead 评审并同步 preload/renderer。'

/** 同一安装包内 main 与 renderer 必须精确匹配，避免部分升级后半写入。 */
export function isIpcVersionCompatible(remoteVersion: string): boolean {
  return remoteVersion === IPC_VERSION
}
