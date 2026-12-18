# 变更说明：同一号码多次接码（多轮接码）

| 项目   | 内容                                                 |
| ---- | -------------------------------------------------- |
| 变更目录 | `接码原版 -2`                                          |
| 变更文件 | `functions/api/order.js`、`admin.html`、`index.html` |
| 数据库  | **无结构变更**（复用状态存放在 `orders.filters_json`）           |
| 兼容性  | 旧订单无 `maxRecv` 字段，自动按 1 次（单次接码）处理，行为与改动前一致         |

---

## 1. 需求与目标

原逻辑：一个订单链接 → 取一个号 → 收一条验证码 → 订单结束（`done`）。

新需求：卖家在创建订单时可设置"该链接可接码 N 次"：

1. 第 1 次正常取号（随机号 / 号池 / 后台指定号）。
2. **一旦该号码成功接到验证码**，后续每一次再接码都固定沿用这个号码，不再重新分配。
3. 用户端能看到卖家设置的次数、已接次数、剩余次数。
4. **第 1 次没接到码或超时**：照旧释放号码，允许重新取新号，不消耗次数。
5. 次数全部用完后，链接结束。

> 复用能力依赖豪猪「指定号码」接口：`/sms/?api=getPhone&token=...&sid=...&phone=原号码`，先用该接口重新占用号码，再走 `getMessage` 读短信。

---

## 2. 数据结构

复用状态全部写入订单的 `filters_json`（`orders.filters_json`），**不新增 D1 列**。

| 字段           | 类型     | 说明                                |
| ------------ | ------ | --------------------------------- |
| `maxRecv`    | number | 该链接最多可接码次数，`1` 表示单次接码（默认），上限 `20` |
| `recvCount`  | number | 已成功接到验证码的次数                       |
| `reusePhone` | string | 最近一次成功接码的号码，第 2 次起固定复用；为空表示无可复用号  |

`ttl`（倒计时秒数）保持原有字段，继续存在 `filters_json` 中。

### 复用判定（唯一入口）

`resolveReuse(filters)` 返回：

```js
{
  maxRecv,      // 归一化后的次数（非法值回退 1，上限 20）
  recvCount,    // 已接次数
  remaining,    // 剩余次数
  reusePhone,   // 复用号码
  multi,        // maxRecv >= 2
  canReuse      // multi && recvCount > 0 && recvCount < maxRecv && !!reusePhone
}
```

只有 `canReuse === true` 时才会走"沿用原号码"分支。

---

## 3. 后端改动：`functions/api/order.js`

### 3.1 新增常量与工具函数

| 名称                      | 说明                                                                  |
| ----------------------- | ------------------------------------------------------------------- |
| `DEFAULT_MAX_RECV = 1`  | 默认单次接码                                                              |
| `MAX_MAX_RECV = 20`     | 次数上限                                                                |
| `resolveReuse(filters)` | 解析/归一化复用状态，计算 `canReuse`                                            |
| `reusePayload(order)`   | 统一输出给前端的复用信息：`maxRecv / recvCount / remaining / multi / reusePhone` |

### 3.2 `createOrder`

新增请求参数：

| 参数        | 必填 | 说明                       |
| --------- | -- | ------------------------ |
| `maxRecv` | 否  | 可接码次数，`1–20`；缺省/非法按 1 处理 |

写入订单：

```js
filters: { ascription, paragraph, exclude, isp, province, uid, ttl,
           maxRecv, recvCount: 0, reusePhone: '' }
```

响应追加 `maxRecv`。

### 3.3 `getSMS`（接码成功时计数）

识别到验证码后：

- `recvCount = 原 recvCount + 1`
- `reusePhone = 本次号码`
- 订单置 `status = 'done'`，写入 `code`、`done_time`，同步更新 `filters_json`
- 从 `active_orders` 移除

响应新增字段：

```json
{ "code": "123456", "status": "done",
  "maxRecv": 5, "recvCount": 1, "remaining": 4,
  "multi": true, "reusePhone": "138xxxxxxxx", "allDone": false }
```

### 3.4 `getPhone`（核心状态机）

入口先计算 `reuse = resolveReuse(order.filters)`。

**A. `status === 'done'`**

- `reuse.canReuse` 为 true → 允许继续，进入复用分支；
- 否则返回 `403`：`multi` 时提示「本链接接码次数已用完」，单次接码仍为「订单已完成」。

**B. `status === 'expired'`**

- `canReuse` → 保留号码，直接走复用分支（不清空 `phone`）；
- 否则 → 按原逻辑重置为 `new`，清空号码与 `reusePhone`，重新取号。

**C. `status === 'active'`**

- 未到期：直接返回当前号码（不重复占用），响应带 `reused` 与次数信息；
- 已到期：`canReuse` → 置 `expired`、保留号码、移出 `active_orders`；否则按原逻辑释放并重置。

**D. 复用分支（canReuse）**

```
GET /sms/?api=getPhone&token=...&sid=...&phone=<reusePhone>
  ├─ code == 0 → 置 active、新 expire、code=null，返回 { reused: true, ... }
  └─ 失败/异常 → 清空复用状态（reusePhone='', assignedPhone=''）
                → status='new'、号码清空、释放号池占用（若来自号池）
                → 立即继续走"取新号"流程
                → 响应带 { reuseFailed: true, reuseMsg: '原号码已无法继续接码，已为你分配新号码' }
```

> 复用失败不会让用户卡死：本次请求直接回退到新号；即使新号也失败，订单已落库为 `new`，下次点击就是正常取新号。

**E. `getPhone` 所有成功响应**均追加：

```json
{ "phone": "...", "expire": 0, "ttl": 180, "reused": true,
  "maxRecv": 5, "recvCount": 1, "remaining": 4, "multi": true, "reusePhone": "..." }
```

### 3.5 `status`

- 返回值追加 `reusePayload`；
- 到期分支：`canReuse` 时**不调用 `cancelRecv`**，保留号码并返回 `status: 'expired'` + 原 `phone`；否则维持原释放逻辑。

### 3.6 `listAllOrders`

- SQL 增加 `filters_json`；
- 每条记录追加 `maxRecv / recvCount / remaining / multi`，供后台历史记录展示进度。

### 3.7 未改动

`release`、`lockOrder`、`releaseAllOrders`、号池、卡密、配置、公告等逻辑均未调整。

---

## 4. 管理端改动：`admin.html`

### 4.1 新增设置项

「📱 订单创建」卡片，倒计时下方新增：

- 输入框 `#customMaxRecv`（`min=1 max=20`）
- 按钮「保存」→ `saveMaxRecvSetting()`
- 提示文案：`1 = 单次接码；≥2 = 该链接可接 N 次，第 2 次起沿用同一号码`

持久化：`localStorage['hao_admin_maxrecv']`（与 `hao_admin_ttl`、`hao_admin_config` 同级，仅本机生效）。

### 4.2 创建订单

`createOrderOnly()` 追加：

```js
const maxRecv = getStoredMaxRecv();
if (maxRecv >= 2) apiUrl += `&maxRecv=${maxRecv}`;
```

因此「创建新订单 / 批量创建 / 指定号码创建」三种入口都会带上次数。

### 4.3 展示

- 卡片徽标 `#ttlCurrentBadge`：`180 秒 · 可接 5 次`（`maxRecv < 2` 时不显示后半段）。
- 历史记录新增 `.reuse-tag`：`🔁 2/5`。

### 4.4 新增函数

| 函数                     | 作用                |
| ---------------------- | ----------------- |
| `getStoredMaxRecv()`   | 读取并归一化本地次数（1–20）  |
| `applyStoredMaxRecv()` | 初始化输入框与徽标         |
| `saveMaxRecvSetting()` | 校验、保存、刷新徽标并 toast |
| `updateTtlBadge(sec)`  | 改为同时拼接次数信息        |

---

## 5. 用户端改动：`index.html`

### 5.1 新增元素

| 元素                                                | 位置    | 作用                                                    |
| ------------------------------------------------- | ----- | ----------------------------------------------------- |
| `#reuseChip`                                      | 订单号下方 | `🔁 可接码 5 次 · 已接 1 次 · 剩余 4 次`，`maxRecv < 2` 时隐藏；用完变灰 |
| `#continueBox` / `#continueBtn` / `#continueHint` | 完成页   | 「🔁 继续接码（沿用 138xxxxxxxx，剩余 4 次）」                      |
| `#timeoutDesc` / `#getPhoneBtnTimeout`            | 超时页   | 保留号码时改为「继续使用原号码」                                      |
| `#countdownHint`                                  | 倒计时卡片 | 复用订单改为「倒计时结束后号码保留，可继续用同号接码」                           |

### 5.2 新增/调整逻辑

| 函数                                 | 说明                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| `applyReuseInfo(data)`             | 从任意接口响应同步 `maxRecv / recvCount / reusePhone`，刷新信息条与倒计时文案                              |
| `renderReuseChip()`                | 渲染次数信息条                                                                               |
| `renderContinue(phone)`            | 有剩余次数时显示"继续接码"，按钮文案带号码与剩余次数                                                           |
| `continueRecv()`                   | 重置 `isOrderDone / isOrderExpired / hasShownCodeModal / pollAttempts` 后重新 `getPhone()` |
| `handleGotCode(phone, code, info)` | 增加第三个参数用于同步次数；接码后渲染"继续接码"                                                             |
| `handleExpired()`                  | 复用订单提示"原号码已保留"，按钮改为"继续使用原号码"；首次超时仍提示取新号                                               |
| `getPhone()`                       | 处理 `reused` / `reuseFailed` 状态文案；`次数已用完` 不再误判为链接失效                                    |
| `checkOrder()`                     | 完成态渲染"继续接码"；到期态走统一的 `handleExpired()`                                                 |

### 5.3 交互流程

```
首轮：点"获取手机号" → 正常取号 → 倒计时 → 轮询
  ├─ 超时（0 次成功）→ 释放号码 → 可重新取新号
  └─ 接到验证码 → 完成页 + "继续接码（剩余 N-1 次）"
                        ↓
二轮起：点"继续接码" → 指定号码接口占用原号 → 新倒计时 → 轮询
  ├─ 超时 → 号码保留 → "继续使用原号码"
  ├─ 接到验证码 → 完成页（次数+1）
  └─ 原号已失效 → 自动换新号并提示（次数不增加）
```

---

## 6. 边界与异常处理

| 场景                         | 行为                                                                       |
| -------------------------- | ------------------------------------------------------------------------ |
| 旧订单 / 未设置次数                | `maxRecv=1`，与改动前完全一致                                                     |
| `maxRecv` 非法（0、负数、>20、非数字） | 回退 1 / 截断到 20                                                            |
| 次数用完后再请求取号                 | `403`，提示「本链接接码次数已用完」，前端展示完成页                                             |
| 复用号被平台收回                   | 自动清空复用状态并换新号，`reuseFailed=true` 提示用户                                     |
| 复用号来自号池且复用失败               | 同步把该号置回 `available`，避免号池被长期占用                                            |
| 复用期间到期                     | **不调用 `cancelRecv`**，保留号码等待下一轮；管理员释放链接仍会正常释放                             |
| 用户中途刷新                     | `status` 返回次数信息；完成态/到期态均可从界面继续                                           |
| 并发重复点击                     | `isGettingPhone` 守卫；轮询 `isOrderDone / isOrderLocked / isOrderExpired` 守卫 |
| 指定号码 + 多次接码                | 首轮用指定号，成功后同一号码继续复用                                                       |

---

## 7. 部署与自测清单

1. 覆盖 `functions/api/order.js`、`admin.html`、`index.html` 后重新部署 Pages。
2. 后台把次数设为 `3`，创建订单，确认卡片徽标与链接参数（Network 中 `createOrder` 带 `maxRecv=3`）。
3. 用户端打开链接，确认顶部显示「可接码 3 次 · 已接 0 次 · 剩余 3 次」。
4. 接第 1 个码 → 确认完成页出现「继续接码（沿用 xxx，剩余 2 次）」。
5. 点继续 → 确认请求的 `getPhone` 带 `phone=原号码`，且返回 `reused: true`。
6. 让本轮超时 → 确认号码未被释放、页面提示「原号码已保留」。
7. 接满 3 次 → 确认"继续接码"消失、信息条显示"已全部用完"、再请求返回 403。
8. 新建 `maxRecv=1` 的订单回归：流程、文案、释放逻辑均与旧版一致。

## 8. 回滚

本次未改数据库结构。回滚只需还原上述三个文件；已产生的 `maxRecv/recvCount/reusePhone` 字段会残留在 `filters_json` 中，旧代码读取时忽略，不影响运行。
