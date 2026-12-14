# 暂停后恢复无字幕：待排查文档

- 状态：待排查（未修复）
- 日期：2026-12-12
- 适用版本：0.4.2
- 范围：capture / offscreen 生命周期

## 1. 现象

暂停一段时间后继续播放：

- 实时字幕不再出现；
- 没有新的 ASR 段；
- Debug 显示：

```text
音频电平为 0，检查静音、DRM、capture 是否暂停。
offscreen 未启动；capture 尚未接上。
```

这不是 ASR/翻译错误，而是 **capture 链路丢失**。

## 2. 初步判断

可能是以下一类或多类问题：

1. 长暂停期间 offscreen document 被 Chrome 回收；
2. offscreen port 断开，但 `SessionManager` 仍认为 capture 在运行；
3. MV3 service worker 被挂起，内存中的 session 丢失；
4. offscreen 关闭后原 `streamId` 失效，无法直接重开 capture；
5. `capture.ended` 或 stop 路径误触发，导致 capture 已停止。

在拿到日志前，不把任一假设当成结论。

## 3. 待验证假设

### H1：offscreen 被回收

- 暂停后标签页音频静音；
- Chrome 可能回收 offscreen/音频上下文；
- `OffscreenManager.port` 变为 null；
- 恢复时 `capture.resume` 发往 null port，静默无效。

### H2：port 断开但 session 仍 running

- `OffscreenManager.onDisconnect` 只清 port/ready；
- 没有通知 `SessionManager`；
- 会话状态仍显示运行；
- Debug 的 `offscreen` 为空，但 session 存在。

### H3：SW 被挂起

- offscreen 的 20s ping 本应保活；
- 若 offscreen 先关闭，SW 可能随后挂起；
- 重新打开 popup 时 session 已不存在；
- Debug 只看到“offscreen 未启动”。

### H4：streamId 失效

- offscreen 关闭后 tabCapture 流结束；
- 旧 `streamId` 不一定可复用；
- 恢复需要新的 `getMediaStreamId`，不能伪造旧 ID。

### H5：capture 已停止

- 暂停本身不应结束 capture；
- 需确认长暂停期间是否收到 `capture.ended`；
- 或 stop 路径是否被误触发。

## 4. 需要的证据

排查时记录：

```text
session 是否存在
session.state
tabId
streamId 是否存在（不记录原值）
generation
captureEpoch
capturePaused
pauseReasons
chrome.offscreen.hasDocument()
offscreen port ready
capture debugStatus
SW 是否重启
长暂停期间是否收到 capture.ended
```

建议新增日志：

```text
offscreen.port.disconnect
offscreen.ensure.start
offscreen.ensure.ok / fail
capture.recover.start / ok / fail
capture.lost
```

## 5. 复现步骤

1. 打开有日语语音的 VOD；
2. 开始翻译，确认有实时字幕；
3. 暂停 30 秒；
4. 继续播放，观察字幕；
5. 再测试暂停 1 分钟、5 分钟；
6. 再测试切标签页、锁屏、长时间静音；
7. 每次记录 Debug 与日志。

记录：

- 暂停前音频电平；
- 暂停时 capture 是否 paused；
- 恢复后 audio level；
- offscreen 是否存在；
- port 是否 ready；
- 是否出现 `capture.ended`；
- SW 是否重启。

## 6. 建议修复方向

以下为候选，需复现后选择：

### 6.1 port 断开可感知

- `OffscreenManager` 暴露 disconnect 事件；
- `SessionManager` 在 disconnect 时标记 capture lost；
- 不再静默向 null port 发 `capture.resume`。

### 6.2 恢复 capture

- Session 保存 `streamId` 与恢复状态；
- 恢复前检查 port/offscreen；
- port 不可用时尝试重建 offscreen + capture；
- 失败时停止会话并明确提示“音频捕获已中断，请重新开始翻译”。

### 6.3 防止 offscreen 回收

若确认是长静音导致：

- 保持不可听的音频上下文活跃；
- 不产生可听声音；
- 验证不会影响用户音频。

### 6.4 SW 状态恢复

若确认 SW 被挂起：

- 用 `chrome.storage.session` 保存最小 live 摘要；
- streamId 失效时提示重新开始，不假装恢复。

## 7. 验收

- [ ] 长暂停恢复后 capture 自动恢复；
- [ ] 恢复失败有明确提示，不静默无字幕；
- [ ] Debug 可见 offscreen/port/stream 状态；
- [ ] 不再出现“会话运行但 capture 未接上”；
- [ ] 恢复后时间轴正确；
- [ ] SW 重启场景有明确处理；
- [ ] 不伪造失效 streamId。

## 8. 非目标

- 不在本文直接修改代码；
- 不调整 ASR/翻译 provider；
- 不为恢复伪造旧 streamId；
- 不生成 zip。
