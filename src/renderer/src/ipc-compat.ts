import { IPC_VERSION, isIpcVersionCompatible } from '@shared/ipc-version'
import type { Bootstrap } from '@shared/types'

/**
 * main/preload/renderer 同包发布，bootstrap 是唯一握手入口。
 * 不匹配时在任何业务 IPC 前失败，防止混合版本对任务数据做部分写入。
 */
export function assertCompatibleBootstrap(bootstrap: Bootstrap): Bootstrap {
  if (!isIpcVersionCompatible(bootstrap.ipcVersion)) {
    throw new Error(
      `IPC_VERSION_MISMATCH: 界面契约 ${IPC_VERSION}，主进程契约 ${bootstrap.ipcVersion}；请完整重启或重新安装同一版本。`,
    )
  }
  return bootstrap
}
