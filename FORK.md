# Custom CDN of Bilibili (CCB) — 修改版

这是 **Custom CDN of Bilibili (CCB)** 的修改版（fork）。

## 来源

| | |
|---|---|
| 原作者 | **鼠鼠今天吃嘉然** |
| 原仓库 | https://github.com/Kanda-Akihito-Kun/ccb |
| 许可证 | MIT（见 [LICENSE](./LICENSE)，版权归原作者） |

**原作者的名字和 MIT 许可证原文完整保留在仓库里，没有改动。**

## 这个修改版是谁做的

修改者：**StillMi**（https://github.com/StillMi）

修改仓库：https://github.com/StillMi/ccb

## 改了哪些地方

只动了下面五处，原版的 CDN 数据接口、设置面板、多区域配置等全部保持原样。

### 1. CDN 健康判定改成按「分片」记，不再按「主机」记

原版遇到 403 / 404 就把整个 CDN 主机拉黑。但 B 站的分片 URL 带签名参数
（`upsig` / `uparams` / `deadline`），常见的情况是：

> CDN 节点本身是通的，只是这个节点上没有存这个视频的分片。

按主机记的话，一个 404 会把一个整体健康的节点误杀十分钟，而它在同一时间对别的
视频完全正常。现在改成按「主机 + 路径」记（查询串每次都变，所以只取 pathname），
不同视频、不同分段各自独立判定。

### 2. 新增运行时回退

原版只做「改写」，改完就不管了。现在加了「事后」一层：

改写后的分片请求如果失败（403 / 404 / 410 / 502 / 503 / 504 / 网络错 / 超时），
就地用**原始地址**重发一次。XHR 和 fetch 两条路径都覆盖——B 站播放器现在大量走
fetch，只在 XHR 上做回退根本碰不到。

重发之前会记一笔「这条分片在这个节点上没有」，下次直接不换。

### 3. 跳过 `baseUrl` / `base_url` 字段

这两个字段是 B 站自己拼地址用的，**不带签名参数**。换到别的 CDN 之后拼出来的
地址必然 403。而且它们常常还带着转义（`http:\/\/`），直接替换会把 JSON 弄坏。

### 4. 视频页新增状态徽标

显示当前实际走的是「设定值」还是「已回退」，分三种状态：

- 绿色：设定 CDN 可用（带已验证分片数）
- 黄色：部分回退——CDN 通，但有 N 段分片该节点没有，已单条退回
- 红色：节点连不上（连续多次失败），已整体退回 B 站原地址

### 5. 徽标不插进 B 站的 Vue 组件树

视频页是 Vue 2 应用。把节点 `insertBefore` 到 `#arc_toolbar_report` 这类位置，
会让虚拟 DOM 与真实 DOM 的索引错位，下一次 patch 直接抛：

```
HierarchyRequestError: Failed to execute 'appendChild' on 'Node'
TypeError: Cannot read properties of undefined (reading '$scopedSlots')
```

整块不渲染，评论区、推荐位的封面全停在灰底占位上。

所以徽标只挂在 `document.body` 上，用 `position: fixed`，位置靠
`getBoundingClientRect` 算出来贴着标题下面那一行（播放量/弹幕/日期/声明）
的右侧，绝不往 Vue 树里塞节点。

## 版本

`2.8.0-storefallback`

## 安装

把 `script/ccb.js` 加进 Tampermonkey。

**装之前先把原版删掉或禁用**——两个版本同时跑会互相改 URL。

## 已知边界

- 只在 Chrome + Tampermonkey 下验证过，其它管理器/浏览器没测。
- 分片健康判定的键用 pathname，前提是同一段分片的 pathname 在不同请求间稳定。
  这个假设合理，但没有在完整流量里跑过全量验证。
- 徽标的位置是按 bilibili 当前版式算的，站点改版可能需要跟着调。

## 致谢

功能全部来自原作者的 CCB。这个仓库只是在它的基础上补了回退与状态显示。
如果原仓库更新，建议优先跟原版。

## 许可证

MIT，与上游一致。原作者的版权声明保留在 [LICENSE](./LICENSE) 中。
