# A3 hit-mask artifacts (0.4.3 internal)

这些文件由 `scripts/build-hit-masks.cjs` 生成；`renderer` 只读取 manifest 元数据与显示帧，
运行期不解码 WebP、不读 alpha 文件；`main` 依 manifest 读取 alpha 做命中反查。

## 目录

```text
assets/hit-masks/
  manifest.json          # schemaVersion 1 / frames / animations
  alpha/<animation>-<n>.u8
                         # 44 个 raw 8-bit 行主序 alpha 平面（宽×高字节，无压缩）
  base-frames/index.json # 从现有 WebP 一次性解码出的 12 帧 PNG 中间产物索引
  base-frames/<state>-<n>.png
                         # idle/happy/sleepy 各 4 帧；build inputs，不是新美术
```

## 44 帧

- 动作（原始 PNG）：`pat/celebrate/concern/idle-look` 各 8 帧，共 32。
- 基础态（现有动画 WebP 解出的 PNG 中间帧）：`idle/happy/sleepy` 各 4 帧，共 12。
- frame id：`<animation>:<index>`，例如 `pat:0`、`idle:2`。
- alpha 文件名把 `:` 换成 `-`：例如 `alpha/pat-0.u8`。

## 生成

```powershell
node scripts/build-hit-masks.cjs           # 生成 manifest + alpha
node scripts/build-hit-masks.cjs --verify  # 只校验 44 帧、alpha hash、源 hash
```

- 只用 Node 内置模块（zlib/fs/crypto/path），无新增 npm 依赖；不读取个人数据。
- 动作 alpha 从原始 PNG 构建期提取；基础态 alpha 从 `base-frames/` 的 PNG 构建期提取。
- `manifest.sourceHash` 覆盖 `animation.json`、32 张动作 PNG、3 个源 WebP、base-frames index 与 12 张 PNG；
  源素材或中间帧变化时 `--verify` 会失败，需要重新生成。
- `base-frames/` 的 12 张 PNG 由现有 WebP 用 Chromium `ImageDecoder` 一次性解码（A3 原型验证的同一路径），
  记录 `sourceSha256` 与逐帧 `pngSha256`；不修改美术，不参与运行期解码。

## alpha 格式

- raw 8-bit、row-major，长度 `width × height`（当前全部 480×480，`alphaBytes = 230400`）。
- 与 `manifest.frames[].alphaSha256` 对应；Main 应校验长度与 hash，拒绝越界/缺帧。

## 快照

Renderer 只发 `{ generation, seq, layers:[{ frameId, matrix:[6], opacity }] }`：
`matrix` 为素材像素 → 内容区 DIP（含 240 按钮偏移/状态微动效/呼吸/旋转缩放），不含 DPR；
最多两层，按绘制顺序先底后顶。不传图片字节或文件路径。
