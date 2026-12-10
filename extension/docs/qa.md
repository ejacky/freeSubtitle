# QA 清单

适用版本：0.4.0

## 加载与构建

- [ ] `npm run typecheck` 无错误
- [ ] `npm test` 全绿
- [ ] `npm run build` 生成 `dist/`
- [ ] `chrome://extensions` 加载无错误
- [ ] popup / options / debug 无 console 异常
- [ ] 发布时打 tag 后 `npm run zip` 生成 zip（日常构建不产出）

## 识别质量

切段与参数说明见 [whisper-segmentation.md](whisper-segmentation.md)。


- [ ] 默认 Whisper 为 turbo，8 秒分段
- [ ] 首条字幕前有占位，首条字幕出现后消失
- [ ] 暂停 10s/auto-pause/seek 恢复后 cue 时间正确
- [ ] 可见视频从 0:00 起播：锚点保持 0（0×0 / 隐藏元素本来就不会锚定）
- [ ] 迟到视频（启动时 content 选不中、几秒后才出现）：锚点由首段自愈建立，不打在视频出现时刻
- [ ] 视频在捕获开始后从头重开：诊断页 `untimed=是`，只出实时字幕、不产生新 track
- [ ] 暂停提示在实时行到达后仍可见（离开前 15s 窗口也能看到）
- [ ] 无语音/静音持续 40s 后占位自动收起，不再永久显示「正在识别」
- [ ] 换视频元素/换源后，首条字幕前有占位
- [ ] 播完的视频上点开始：显示「视频已播完」且不会自动重播
- [ ] partial（有 cue）第二遍直接播放缓存，不抓音频、不请求 ASR/翻译
- [ ] cached 中未翻译 cue 显示原文 +「未翻译」，后台补全后下次变中文
- [ ] 点停止时最后一句仍在缓存里（capture.flush 生效）
- [ ] 有 backlog 时 popup 显示「后台补全：N 段 / M 条」，排空后消失
- [ ] 预算溢出后诊断/摘要能看到 gaps 计数
- [ ] 旧 timelineVersion 缓存被忽略
- [ ] 设置页不出现 preset/model/prompt/术语/归一化控件
- [ ] 识别配置变更后旧 TrackRecord 不复用
- [ ] large-v3 不可用时有明确错误（仅内部评测）
- [ ] 30–50 条日语样本 CER 对比记录（未完成前不宣称质量优化）

## 字幕显示

- [ ] 默认 compact：pending 显示原文，中文完成后隐藏原文
- [ ] 翻译失败仍显示原文/未翻译
- [ ] bilingual/zh/source 行为不变
- [ ] 底部安全区不压播放器控制条（720p/1080p/全屏/iframe）
- [ ] 透明度 0.25/0.5/0.85 可调并持久化
- [ ] compact 原文 1 行、中文 2 行，不溢出
- [ ] 点击视频可播放/暂停，只有拖动把手接收事件
- [ ] 拖动/吸附/按站点记忆/恢复默认
- [ ] 视频下方有空间时可拖到视频外，但不超出视口
- [ ] 视频铺满视口时贴底、不越界
- [ ] 字幕变高后仍不越界
- [ ] 全屏/iframe 重挂载后位置正确

## iframe

- [ ] 同源 iframe：不弹权限，能找到 video 并显示 overlay
- [ ] 跨域 iframe：Popup 显示授权卡，不直接报“没有视频”
- [ ] 拒绝授权：不启动，文案正确，可重试
- [ ] 授权后：逐 frame 注入，active frame 选中 iframe video
- [ ] 多 iframe：选 playing/最大可见视频
- [ ] iframe 换源/移除：重新选择或明确停止
- [ ] sandbox iframe：明确提示无法注入
- [ ] 其他 iframe 不被 play/unmute

## 实时

- [ ] 无缓存从当前位置开始，不 seek 0
- [ ] 开始翻译后、首条字幕出现前显示「正在生成字幕…」，首条字幕后消失
- [ ] 暂停时显示「已暂停，继续播放后生成字幕」；视频播完后占位消失
- [ ] 找不到 video 的 fallback 会话同样有占位并照常出字幕
- [ ] 翻译完成才上屏（实时不显示日文原文），角标 `实时`
- [ ] 翻译完成同一 id 更新中文，角标 `实时`
- [ ] 暂停中的视频从当前时间播放
- [ ] 无音轨/静音：提示未检测到音频
- [ ] tabCapture 失败：显示具体错误，不进入正常会话
- [ ] DRM：提示不支持
- [ ] 多视频/iframe：选择最大可见视频，overlay 只出现一次
- [ ] 全屏：overlay 重挂载
- [ ] 用户手动暂停优先，恢复后 capture resume
- [ ] 自动暂停：有 ASR 积压、lag > 2.5s 持续 1.5s，每次播放最多一次
- [ ] 自动暂停卡片 5 秒倒计时；点继续立即恢复
- [ ] 页面在后台时轮询/rAF 行为符合预期

## 缓存

- [ ] 无缓存：intent=live
- [ ] partial：intent=live；当前 cue 立即显示；只补当前位置之后
- [ ] complete：intent=cached；不抓音频、不调用 ASR/翻译
- [ ] complete 当前无 cue：显示缺口，不调用 API
- [ ] partial 当前无 cue：从当前位置 live 补
- [ ] 缓存 key 不同（页面/视频/时长）不串轨
- [ ] 当前时间有缓存时 overlay 立即显示
- [ ] `实时 / 缓存 x.xs` 角标与 currentTime 对照
- [ ] track.status complete 只在视频 ended 后
- [ ] complete 但 usable <100% 可解释
- [ ] 清空缓存后重新实时
- [ ] 无时间轴的会话（content 选不中 video 的 fallback）只出实时字幕，诊断页不产生新 track

## seek / 时间轴

- [ ] 拖到未缓存区：从新位置 live
- [ ] 拖到已缓存区：立即显示缓存
- [ ] seek 后 captureStartVideoTime rebase
- [ ] 暂停 ≥1 秒再继续：captureStartVideoTime 重锚到恢复位置，`captureEpoch` +1
- [ ] 可见视频从 0:00 起播：锚点为 0 且不再漂移；诊断页 `anchor` 不为 `-1`（0×0 元素例外）
- [ ] 暂停恢复后诊断页 `staleSegment` / `selfHealed` 不持续增长
- [ ] seek 后 generation 增加，live/ASR 队列清空
- [ ] seek 后 TrackRecord 保留并重新发送给 overlay
- [ ] 快速连续拖动不会产生 seek 风暴（使用 seeked）
- [ ] 字幕时间与视频 currentTime 一致

## Provider

- [ ] Groq Key 测试成功/失败提示
- [ ] OpenCode Key 测试成功/失败提示
- [ ] 缺 Key：设置页提示，不启动翻译
- [ ] 401/429/超时：冷却/重试/最终原文，不整段空白
- [ ] 翻译失败：原文保留，中文未翻译
- [ ] OpenCode：`x-opencode-session` 已发送
- [ ] DeepL：`DeepL-Auth-Key` 已发送，Free/Pro endpoint 正确
- [ ] Groq / OpenCode / DeepL Key 不出现在日志/诊断 JSON

## 生命周期

- [ ] 停止：capture 释放、原声恢复、overlay 移除、offscreen 关闭
- [ ] 关闭 tab：会话清理
- [ ] 刷新页面：旧会话停止或干净恢复
- [ ] SW 手动终止：offscreen 重连/停止，不卡死
- [ ] 连续 30–60 分钟：内存增长可接受

## 隐私/权限

- [ ] 安装无 `<all_urls>` 内容脚本警告
- [ ] 仅 `api.groq.com` / `opencode.ai` / DeepL host
- [ ] 翻译自动选择：只填 DeepL Key 时用 DeepL；只填 OpenCode Key 时自动走 OpenCode；两者都填时优先 DeepL
- [ ] DeepL 返回 401/456/超时后，同一句自动改用 OpenCode 且字幕不中断
- [ ] 默认 Whisper turbo / 8s；无 ASR 选项
- [ ] 旧 Settings v2 / TrackRecord v1 被忽略
- [ ] Key 不出现在内容脚本/日志
- [ ] 清空缓存生效
- [ ] 首次使用需勾选隐私同意
- [ ] 诊断页复制 JSON 已脱敏

## 性能

- [ ] 1 小时视频无 OOM
- [ ] ASR 队列不无限增长
- [ ] 音频电平持续非 0（有声音时）
- [ ] 延迟/ASR 耗时记录可查
