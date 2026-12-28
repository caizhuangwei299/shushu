// ============ 全局常量 ============
const DEFAULT_TTL_SEC = 180;  // 默认手机号有效期（秒）
const MIN_TTL_SEC = 30;
const MAX_TTL_SEC = 3600;

// 从订单 filters 解析 TTL，非法值回退到默认
function resolveTtlSec(filters) {
  const n = parseInt(filters && filters.ttl, 10);
  return Number.isFinite(n) && n >= MIN_TTL_SEC && n <= MAX_TTL_SEC ? n : DEFAULT_TTL_SEC;
}

// ============ 多次接码（同一号码复用）============
// maxRecv：该链接最多可接码次数（1 = 单次接码，不启用复用）
// recvCount：已成功接到验证码的次数
// reusePhone：最近一次成功接码的号码，第 2 次起固定沿用该号码
const DEFAULT_MAX_RECV = 1;
const MAX_MAX_RECV = 30;

// reuseMode：多次接码时的号码策略
//   same（默认，兼容历史订单）= 第 2 次起沿用同一号码
//   new  = 第 2 次起每轮换一个新号码（旧号在平台下架时不再卡住）
// modeOverride：买家可在用户端临时切换本次策略（仅对多次接码订单生效）
function resolveReuseMode(filters, modeOverride) {
  const requested = String(modeOverride || '').trim().toLowerCase();
  if (requested === 'new' || requested === 'same') return requested;
  const stored = String((filters && filters.reuseMode) || '').trim().toLowerCase();
  return stored === 'new' ? 'new' : 'same';
}

function resolveReuse(filters, modeOverride) {
  const f = filters || {};
  let maxRecv = parseInt(f.maxRecv, 10);
  if (!Number.isFinite(maxRecv) || maxRecv < 2) maxRecv = DEFAULT_MAX_RECV;
  if (maxRecv > MAX_MAX_RECV) maxRecv = MAX_MAX_RECV;
  let recvCount = parseInt(f.recvCount, 10);
  if (!Number.isFinite(recvCount) || recvCount < 0) recvCount = 0;
  const reusePhone = typeof f.reusePhone === 'string' ? f.reusePhone : '';
  const mode = resolveReuseMode(f, modeOverride);
  const multi = maxRecv >= 2;
  // 是否还能继续接码（只看次数，与号码策略无关）——两种模式接码成功都要扣次数
  const canContinue = multi && recvCount > 0 && recvCount < maxRecv;
  return {
    maxRecv,
    recvCount,
    remaining: Math.max(0, maxRecv - recvCount),
    reusePhone,
    mode,
    multi,
    canContinue,
    // 沿用同号：仅 same 模式且有缓存号码时才复用
    canReuse: canContinue && mode === 'same' && !!reusePhone
  };
}

// 返回给前端的复用信息
function reusePayload(order, modeOverride) {
  const r = resolveReuse(order && order.filters, modeOverride);
  return {
    maxRecv: r.maxRecv,
    recvCount: r.recvCount,
    remaining: r.remaining,
    multi: r.multi,
    mode: r.mode,
    canContinue: r.canContinue,
    reusePhone: r.multi && r.mode === 'same' ? r.reusePhone : ''
  };
}

// ============ 订单号格式校验 ============
// 兼容新旧两种长度：
//   旧订单：HZ + 12 位（14 位）
//   新订单：HZ + 8 位（10 位）
// 统一放宽为 HZ 开头 + 6~20 位大写字母/数字，大小写不敏感
const OID_PATTERN = /^HZ[A-Z0-9]{6,20}$/i;
function isValidOid(value) {
  return typeof value === 'string' && OID_PATTERN.test(value);
}

// ============ 带超时的 fetch ============
async function fetchWithTimeout(url, options = {}, timeout = 15000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(id);
    return response;
  } catch (error) {
    clearTimeout(id);
    throw new Error('接码平台请求超时或被中断');
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    // 不开放跨域：买家页与后台都是同源调用 /api/order，无需 CORS 头（避免第三方站点读取接口数据）
    return new Response(null, {
      status: 204,
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      }
    });
  }

  const action = url.searchParams.get('action');
  const oid = url.searchParams.get('oid');

  // 【改动】统一校验 oid 格式，拒绝非法订单号（防止异常数据写入 D1）
  if (oid && !isValidOid(oid)) {
    return jsonResponse({ error: '订单ID格式不正确' }, 400);
  }

  try {
    const DB = env.DB;
    if (!DB) throw new Error('严重错误：D1 数据库 (DB) 未绑定');

    // ===== 管理端鉴权 =====
    // adminKey 存在环境变量 ADMIN_KEY（不进 D1、不进仓库），前端管理页输入后随请求携带。
    // 未配置 ADMIN_KEY 时，管理接口一律拒绝（fail-closed），避免误开放。
    const ADMIN_KEY = String(env.ADMIN_KEY || '').trim();
    function isAdminAuthorized() {
      if (!ADMIN_KEY) return false;
      const provided = (url.searchParams.get('adminKey') || '').trim();
      // 用恒定时间比较，降低时序侧信道风险
      const a = provided, b = ADMIN_KEY;
      let diff = a.length ^ b.length;
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
      }
      return diff === 0;
    }
    function adminDeniedResponse() {
      return jsonResponse({ error: '无权限访问（管理接口需要正确的 adminKey）' }, 403);
    }
    // 管理端接口清单：这些接口会读/写敏感数据（API 配置、号池、订单、卡密、余额等），必须鉴权
    const ADMIN_ACTIONS = new Set([
      'getApiConfig', 'saveApiConfig', 'listActiveOrders', 'listAllOrders',
      'createOrder', 'releaseAllOrders', 'rebuildOrderIndex', 'cancelRecvPhone',
      'generateCard', 'activateCard', 'verifyCard', 'cardList', 'deleteCard',
      'platformProjects', 'debugPhone', 'getBalance', 'blockPhone', 'lockOrder',
      'poolList', 'addPhone', 'removePhone', 'resetPool', 'releasePoolPhone',
      'logList', 'setPhone',
      'dashboardStats', 'diagnoseOrder'
    ]);

    // ===== 配置读写工具（替代 __api_config__ / __token_data__）=====
    async function getConfig(key) {
      const row = await DB.prepare('SELECT value FROM kv_store WHERE key = ?').bind(key).first();
      return row ? JSON.parse(row.value) : null;
    }
    async function putConfig(key, obj) {
      await DB.prepare(
        'INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).bind(key, JSON.stringify(obj)).run();
    }
    async function deleteConfig(key) {
      await DB.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
    }

    // ===== 管理登录防爆破：按来源 IP 记录失败次数，先在 15 分钟窗口内失败 5 次锁 10 分钟 =====
    const LOGIN_MAX_FAILS = 5;
    const LOGIN_WINDOW_MS = 15 * 60 * 1000;
    const LOGIN_LOCK_MS = 10 * 60 * 1000;
    function getClientIp() {
      try {
        const h = request.headers;
        const raw = (h && (h.get('cf-connecting-ip') || h.get('x-forwarded-for'))) || 'unknown';
        return String(raw).split(',')[0].trim().slice(0, 64) || 'unknown';
      } catch (e) { return 'unknown'; }
    }
    function loginGuardKey() {
      return '__login_guard__:' + getClientIp();
    }
    async function readLoginGuard() {
      try {
        const g = await getConfig(loginGuardKey()) || {};
        return { fails: Number(g.fails) || 0, firstAt: Number(g.firstAt) || 0, lockUntil: Number(g.lockUntil) || 0 };
      } catch (e) {
        return { fails: 0, firstAt: 0, lockUntil: 0 };
      }
    }
    async function getLoginLockMinutes() {
      const g = await readLoginGuard();
      const now = Date.now();
      if (g.lockUntil && g.lockUntil > now) return Math.ceil((g.lockUntil - now) / 60000);
      return 0;
    }
    async function noteLoginFailure() {
      const g = await readLoginGuard();
      const now = Date.now();
      const inWindow = g.firstAt && (now - g.firstAt) <= LOGIN_WINDOW_MS;
      const fails = (inWindow ? g.fails : 0) + 1;
      const firstAt = inWindow ? g.firstAt : now;
      const lockUntil = fails >= LOGIN_MAX_FAILS ? now + LOGIN_LOCK_MS : 0;
      try { await putConfig(loginGuardKey(), { fails, firstAt, lockUntil }); } catch (e) {}
    }
    async function clearLoginFailures() {
      try { await deleteConfig(loginGuardKey()); } catch (e) {}
    }
    function loginLockedResponse(mins) {
      return jsonResponse({ success: false, error: `尝试次数过多，请 ${mins} 分钟后再试` }, 429);
    }

    // ===== 后台登录密码 =====
    // 前端源码里不放任何明文密码：超管密码 shiwoa299 与默认登录密码 qq123654
    // 只以 SHA-256 的形式存在于后端。登录密码修改后存进 D1，跨设备生效。
    const SUPER_PASSWORD_HASH = 'c0bfba037d7db756aceccc961d1d432238f12cdb3b6c9754882b3d13987ba1ff';
    const DEFAULT_LOGIN_PASSWORD_HASH = '7d57a21ae4f96a41869242764c63c2b5a307b44955cf486e4b7b7e2ec2255396';

    async function sha256Hex(value) {
      const data = new TextEncoder().encode(String(value == null ? '' : value));
      const digest = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    function constantTimeEqual(a, b) {
      const x = String(a || ''), y = String(b || '');
      let diff = x.length ^ y.length;
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
      }
      return diff === 0;
    }
    async function getLoginPasswordHash() {
      const cfg = await getConfig('__login_password__');
      return String((cfg && cfg.hash) || DEFAULT_LOGIN_PASSWORD_HASH);
    }
    // 密码优先从 POST 请求体读，避免明文出现在 URL / 访问日志里
    async function readPasswordParams() {
      let body = {};
      try {
        if (request.method === 'POST') {
          const ct = String(request.headers.get('content-type') || '');
          body = ct.includes('application/json')
            ? await request.json()
            : Object.fromEntries(await request.formData());
        }
      } catch (e) {}
      const pick = (name) => {
        const v = body[name] !== undefined ? body[name] : url.searchParams.get(name);
        return String(v == null ? '' : v).trim();
      };
      return { password: pick('password'), currentPassword: pick('currentPassword'), newPassword: pick('newPassword') };
    }

    const apiCfg = await getConfig('__api_config__') || {};
    const apiUser = apiCfg.user || '';
    const apiPass = apiCfg.pass || '';

    // 【安全】买家端接口一律忽略 URL 里的 sid，只用云端配置的项目ID。
    // 订单链接只带订单号 oid，后端凭 oid 查订单即可知道该用哪个项目，URL 无需暴露项目ID；
    // 同时防止买家手动拼 ?sid=xxx 篡改项目ID、借你的 token 取别人的号。
    // 管理端接口（已 adminKey 鉴权）仍可用 ?sid= 指定项目，用于创建订单/试取号。
    const USER_ACTIONS = ['status', 'getPhone', 'getSMS', 'release', 'getNotice'];
    const isUserAction = USER_ACTIONS.includes(action);
    // 【改动】不再硬编码兜底项目ID：云端配置值 > 空（空则直接报错，避免静默走错误项目返回测试号）
    const sidFromQuery = isUserAction ? '' : (url.searchParams.get('sid') || '').trim();
    const sidFromConfig = String(apiCfg.sid || '').trim();
    const sid = sidFromQuery || sidFromConfig;
    const sidSource = sidFromQuery ? 'request' : (sidFromConfig ? 'cloud' : 'none');

    // 【改动】号码与调试工具
    function isValidPhoneNumber(value) {
      return /^1\d{10}$/.test(String(value || '').trim());
    }
    function maskToken(text) {
      return String(text == null ? '' : text)
        .replace(/token=[^&"'\s]+/gi, 'token=***')
        .replace(/\bsid=[^&"'\s]+/gi, 'sid=***')
        .replace(/\buid=[^&"'\s]+/gi, 'uid=***');
    }
    // 【改动】平台「演示号/占位号」识别
    // 豪猪在项目ID无效、未开通、账号无该项目权限时，仍返回 code=0 且 phone=13800138000（移动测试号段）
    // 这类号码格式合法，会骗过格式校验，必须单独拦截，否则会被当作真实号码发给用户
    const DEMO_PHONE_EXACT = ['13800138000', '13800138001', '138000138000'];
    function isDemoPhone(value) {
      const p = String(value || '').trim();
      if (!p) return false;
      if (DEMO_PHONE_EXACT.includes(p)) return true;
      // 138001380xx 整段都是移动的测试号
      if (/^138001380\d{2}$/.test(p)) return true;
      return false;
    }
    function demoPhoneResponse(raw, extra) {
      return jsonResponse({
        error: '暂无可用账号，请联系商家',
        debug: platformDebug(Object.assign({ reason: 'demo_phone', demoPhone: true, raw }, extra || {}))
      }, 502);
    }
    function platformDebug(extra) {
      return Object.assign({
        sidSource,
        server: 'api.haozhuma.com'
      }, extra || {});
    }
    function sidMissingResponse() {
      return jsonResponse({
        error: '未配置项目ID（sid），已停止取号。请在管理端「基础配置」填写并保存后再生成订单。',
        debug: platformDebug({ reason: 'sid_empty', hint: '云端 __api_config__.sid 为空，且请求未携带 sid' })
      }, 400);
    }

    // 【安全】买家端返回订单时只给必要字段，绝不外泄 sid（项目ID）、filters（含对接码 uid）等内部配置
    function publicOrder(order) {
      return {
        status: order.status,
        phone: order.phone,
        expire: order.expire,
        code: order.code,
        fromPool: order.fromPool
      };
    }

    const poolActions = [
      'addPhone', 'removePhone', 'poolList', 'resetPool', 'releasePoolPhone', 'logList',
      'getBalance', 'lockOrder', 'blockPhone',
      'generateCard', 'activateCard', 'verifyCard', 'cardList', 'deleteCard',
      'createOrder', 'listActiveOrders', 'listAllOrders', 'releaseAllOrders',
      'cancelRecvPhone', 'saveApiConfig', 'getApiConfig', 'rebuildOrderIndex',
      'getNotice', 'platformProjects', 'debugPhone',
      'verifyLoginPassword', 'changeLoginPassword',
      'dashboardStats', 'diagnoseOrder'
    ];
    if (!oid && !poolActions.includes(action)) {
      return jsonResponse({ error: '缺少订单ID' }, 400);
    }

    const HAOZHU = { server: 'api.haozhuma.com', user: apiUser, pass: apiPass, sid };

    // 【改动】项目ID在「创建订单时」固化到订单上，之后云端配置再怎么改都不影响旧链接。
    // 旧逻辑：云端 sid 永远覆盖订单 sid —— 换项目ID后，上一批订单会被带去新项目取号，必然取不到。
    // 新逻辑：订单里已记录 sid 就以订单为准；只有订单没记录（历史脏数据）才回退到云端配置。
    function resolveOrderSid(order) {
      const stored = String((order && order.sid) || '').trim();
      const cloud  = String(HAOZHU.sid || '').trim();
      if (stored) return { sid: stored, source: 'order', mismatch: '' };
      return { sid: cloud, source: cloud ? 'cloud' : 'none', mismatch: '' };
    }

    // 管理员按号码手动释放/拉黑时，也要用该号码所属订单创建时的项目ID，
    // 否则云端已换成新项目，旧项目的号码不会被真正取消/拉黑。
    async function resolvePhoneSid(phone) {
      const fallback = String(HAOZHU.sid || '').trim();
      if (!phone) return fallback;
      const poolRow = await DB.prepare('SELECT oid FROM phone_pool WHERE phone = ?').bind(phone).first();
      let boundOid = poolRow && poolRow.oid;
      if (!boundOid) {
        // 多次接码订单收到码后状态是 done，但号码仍占用，也要能反查到它的项目ID
        const orderRow = await DB.prepare(
          "SELECT oid FROM orders WHERE phone = ? ORDER BY phone_assigned_at DESC LIMIT 1"
        ).bind(phone).first();
        boundOid = orderRow && orderRow.oid;
      }
      if (boundOid) {
        const boundOrder = await getOrder(boundOid);
        const sid = boundOrder ? resolveOrderSid(boundOrder).sid : '';
        if (sid) return sid;
      }
      return fallback;
    }

    // ===== 订单读写 =====
    async function getOrder(oid) {
      const row = await DB.prepare('SELECT * FROM orders WHERE oid = ?').bind(oid).first();
      if (!row) return null;
      return {
        status: row.status,
        sid: row.sid,
        assignedPhone: row.assigned_phone,
        phone: row.phone,
        expire: row.expire,
        code: row.code,
        fromPool: !!row.from_pool,
        createdAt: row.created_at,
        doneTime: row.done_time,
        phoneAssignedAt: row.phone_assigned_at,
        filters: row.filters_json ? JSON.parse(row.filters_json) : {}
      };
    }

    async function saveOrder(oid, order) {
      await DB.prepare(`
        INSERT INTO orders (oid, status, sid, assigned_phone, phone, expire, code, from_pool,
                            created_at, done_time, phone_assigned_at, filters_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(oid) DO UPDATE SET
          status = excluded.status,
          sid = excluded.sid,
          assigned_phone = excluded.assigned_phone,
          phone = excluded.phone,
          expire = excluded.expire,
          code = excluded.code,
          from_pool = excluded.from_pool,
          done_time = excluded.done_time,
          phone_assigned_at = excluded.phone_assigned_at,
          filters_json = excluded.filters_json
      `).bind(
        oid,
        order.status || 'new',
        order.sid || null,
        order.assignedPhone || null,
        order.phone || null,
        order.expire || null,
        order.code || null,
        order.fromPool ? 1 : 0,
        order.createdAt || 0,
        order.doneTime || null,
        order.phoneAssignedAt || null,
        order.filters ? JSON.stringify(order.filters) : null
      ).run();
    }

    // ===== 手机池 =====
    async function getPool() {
      const { results } = await DB.prepare('SELECT * FROM phone_pool').all();
      return results.map(r => ({
        phone: r.phone,
        status: r.status,
        oid: r.oid,
        expire: r.expire
      }));
    }

    // ===== 卡密 =====
    async function getCards() {
      const { results } = await DB.prepare('SELECT * FROM cards').all();
      return results.map(r => ({
        key: r.key,
        type: r.type,
        duration: r.duration,
        activated: !!r.activated,
        activated_at: r.activated_at,
        expire_at: r.expire_at,
        created_at: r.created_at
      }));
    }

    // ===== 活跃订单索引 =====
    async function updateActiveIndex(oid, phone, expire) {
      await DB.prepare(
        'INSERT INTO active_orders (oid, phone, expire) VALUES (?, ?, ?) ' +
        'ON CONFLICT(oid) DO UPDATE SET phone = excluded.phone, expire = excluded.expire'
      ).bind(oid, phone, expire).run();
    }
    async function removeFromActiveIndex(oid) {
      await DB.prepare('DELETE FROM active_orders WHERE oid = ?').bind(oid).run();
    }

    // ===== 日志 =====
    async function addLog(phone, oid, action) {
      if (action !== 'sms_received') return;
      await DB.batch([
        DB.prepare(
          'INSERT INTO phone_logs (phone, oid, action, time) VALUES (?, ?, ?, ?)'
        ).bind(phone, oid, action, new Date().toISOString()),
        DB.prepare(
          'DELETE FROM phone_logs WHERE id NOT IN (SELECT id FROM phone_logs ORDER BY id DESC LIMIT 100)'
        )
      ]);
    }

    // ===== 卡密生成 =====
    function generateCardKey() {
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const segment = () => {
        let s = '';
        for (let i = 0; i < 4; i++) s += chars[Math.floor(Math.random() * chars.length)];
        return s;
      };
      return `HZ-${segment()}-${segment()}`;
    }

    // ===== Token =====
    // 用 SHA-256 哈希记录账号/密码指纹，仅用于判断账号是否变更，不在 D1 里存明文密码
    async function credentialFingerprint(user, pass) {
      const data = new TextEncoder().encode(`${user}\u0000${pass}`);
      const digest = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    async function getValidToken() {
      if (!HAOZHU.user || !HAOZHU.pass) throw new Error('未配置接码平台账号密码');

      const tokenData = await getConfig('__token_data__');
      let tokenStr = tokenData ? tokenData.token : null;
      let tokenExpiry = tokenData ? tokenData.expire : 0;
      const tokenFingerprint = tokenData ? tokenData.fingerprint : null;
      const currentFingerprint = await credentialFingerprint(HAOZHU.user, HAOZHU.pass);

      const needLogin = !tokenStr || Date.now() >= tokenExpiry - 300000
        || tokenFingerprint !== currentFingerprint;

      if (needLogin) {
        const loginResp = await fetchWithTimeout(
          `https://${HAOZHU.server}/sms/?api=login&user=${HAOZHU.user}&pass=${HAOZHU.pass}`
        );
        const loginData = await loginResp.json();
        if (loginData.code == 0) {
          tokenStr = loginData.token || loginData.Token || loginData.access_token;
          tokenExpiry = Date.now() + 3500000;
          await putConfig('__token_data__', {
            token: tokenStr, expire: tokenExpiry, fingerprint: currentFingerprint
          });
        } else {
          throw new Error('接码平台登录失败：' + (loginData.msg || ''));
        }
      }
      return tokenStr;
    }

    // ===== 释放订单号码 =====
    async function releaseOrderPhone(order, oid) {
      if (!order || !order.phone) return;
      if (order.fromPool) {
        await DB.prepare(
          "UPDATE phone_pool SET status = 'available', oid = NULL, expire = NULL WHERE phone = ? AND status = 'in_use'"
        ).bind(order.phone).run();
      } else {
        try {
          const tokenStr = await getValidToken();
          const orderSid = resolveOrderSid(order).sid;
          if (!orderSid) return;
          await fetchWithTimeout(`https://${HAOZHU.server}/sms/?api=cancelRecv&token=${tokenStr}&sid=${orderSid}&phone=${order.phone}`);
        } catch (e) { console.error('释放号码失败:', e); }
      }
      if (oid) await removeFromActiveIndex(oid);
    }

    async function releaseOrderByOid(oid) {
      const order = await getOrder(oid);
      if (!order) return { success: false, error: '订单不存在' };
      if (order.status === 'released') return { success: false, error: '订单已被释放过' };

      // 【改动】状态为 done 的订单也允许释放。
      // 原因：多次接码链接「首次接到验证码」后状态就是 done（之后还能用同号继续接），
      // 它并不是真正结束；单次订单收到码后平台号码也仍占着，都需要能主动回收。
      // 释放时保留 code / done_time，历史记录里的验证码不会丢，只回收号码并结束链接。
      const isDone = order.status === 'done';

      await releaseOrderPhone(order, oid);
      await DB.prepare(
        isDone
          ? "UPDATE orders SET status = 'released', phone = NULL, expire = NULL WHERE oid = ?"
          : "UPDATE orders SET status = 'released', phone = NULL, expire = NULL, code = NULL WHERE oid = ?"
      ).bind(oid).run();
      return { success: true };
    }

    // ===== 业务分发 =====
    // 管理接口统一鉴权：未通过直接拒绝（用户端 status/getPhone/getSMS/release/getNotice 除外）
    if (ADMIN_ACTIONS.has(action) && !isAdminAuthorized()) {
      return adminDeniedResponse();
    }

    switch (action) {
      // 登录密码相关接口不需要 adminKey：用户凭现有登录密码即可自行修改
      case 'verifyLoginPassword': {
        const lockMins = await getLoginLockMinutes();
        if (lockMins > 0) return loginLockedResponse(lockMins);
        const { password } = await readPasswordParams();
        if (!password) return jsonResponse({ success: false, error: '请输入密码' }, 400);
        const hash = await sha256Hex(password);
        const stored = await getLoginPasswordHash();
        const isSuper = constantTimeEqual(hash, SUPER_PASSWORD_HASH);
        const ok = isSuper || constantTimeEqual(hash, stored);
        if (ok) await clearLoginFailures();
        else await noteLoginFailure();
        return jsonResponse({ success: ok, isSuper });
      }

      case 'changeLoginPassword': {
        const lockMins = await getLoginLockMinutes();
        if (lockMins > 0) return loginLockedResponse(lockMins);
        const { currentPassword, newPassword } = await readPasswordParams();
        if (newPassword.length < 6) return jsonResponse({ error: '新密码至少 6 位' }, 400);
        const oldHash = await sha256Hex(currentPassword);
        const stored = await getLoginPasswordHash();
        const isSuper = constantTimeEqual(oldHash, SUPER_PASSWORD_HASH);
        if (!isSuper && !constantTimeEqual(oldHash, stored)) {
          await noteLoginFailure();
          return jsonResponse({ error: '当前登录密码不正确' }, 403);
        }
        await clearLoginFailures();
        await putConfig('__login_password__', { hash: await sha256Hex(newPassword), updatedAt: Date.now() });
        return jsonResponse({ success: true });
      }

      case 'getApiConfig': {
        const cfg = await getConfig('__api_config__') || {};
        return jsonResponse({
          success: true,
          apiUser: cfg.user || '',
          apiPassConfigured: !!String(cfg.pass || '').trim(),
          // 【新增】reveal=1 时才返回明文密码：用于「新设备输入管理密钥 → 一键恢复云端全部配置」。
          // 该接口必须带正确 adminKey 才会执行到这里（未授权请求早已被 403 拦下），
          // 不传 reveal 时 apiPass 为 undefined，JSON 序列化后不会出现该字段。
          apiPass: url.searchParams.get('reveal') === '1' ? String(cfg.pass || '') : undefined,
          sid: cfg.sid || '',
          sidConfigured: !!String(cfg.sid || '').trim(),
          sidSource: String(cfg.sid || '').trim() ? 'cloud' : 'none',
          ascription: cfg.ascription || '',
          paragraph: cfg.paragraph || '',
          exclude: cfg.exclude || '',
          uid: cfg.uid || '',
          customNotice: cfg.customNotice || ''
        });
      }

      // 用户端公告接口：只返回公告，不暴露任何账号/配置
      case 'getNotice': {
        const cfg = await getConfig('__api_config__') || {};
        return jsonResponse({ success: true, customNotice: cfg.customNotice || '' });
      }

      case 'saveApiConfig': {
        const newUser = url.searchParams.get('apiUser');
        const newPass = url.searchParams.get('apiPass');
        // 【改动】是否显式传了 sid 参数：显式传空也要能清空云端配置，避免旧值被顶回来清不掉
        const sidProvided = url.searchParams.has('sid');
        const newSidRaw = url.searchParams.get('sid');
        const newSid = (newSidRaw == null ? '' : String(newSidRaw)).trim();
        const newAscription = url.searchParams.get('ascription') || '';
        const newParagraph = url.searchParams.get('paragraph') || '';
        const newExclude = url.searchParams.get('exclude') || '';
        const newUid = url.searchParams.get('uid') || '';
        const newCustomNotice = url.searchParams.get('customNotice');

        // 【改动】项目ID只接受纯数字，并且不再用硬编码默认值顶替
        if (newSid && !/^\d{3,10}$/.test(newSid)) {
          return jsonResponse({ error: '项目ID格式不正确（应为 3–10 位纯数字，可在豪猪后台项目列表查看）' }, 400);
        }

        const existing = await getConfig('__api_config__') || {};

        let finalUser = existing.user || '';
        let finalPass = existing.pass || '';

        if (newUser && newPass) {
          finalUser = newUser;
          finalPass = newPass;
        } else if (newUser || newPass) {
          return jsonResponse({ error: '账号和密码必须同时提供' }, 400);
        } else {
          if (!finalUser || !finalPass) {
            return jsonResponse({ error: '首次配置需要提供账号和密码' }, 400);
          }
        }

        const newConfig = {
          user: finalUser,
          pass: finalPass,
          // 显式传了 sid 就采用（含空值，可清空）；完全没传才沿用旧值
          sid: sidProvided ? newSid : (existing.sid || ''),
          ascription: newAscription,
          paragraph: newParagraph,
          exclude: newExclude,
          uid: newUid,
          customNotice: newCustomNotice !== null ? newCustomNotice : (existing.customNotice || '')
        };

        await putConfig('__api_config__', newConfig);

        if (finalUser !== existing.user || finalPass !== existing.pass) {
          await deleteConfig('__token_data__');
        }

        return jsonResponse({ success: true });
      }

      case 'cancelRecvPhone': {
        const phone = url.searchParams.get('phone');
        if (!phone) return jsonResponse({ error: '缺少 phone 参数' }, 400);
        try {
          const tokenStr = await getValidToken();
          const orderSid = await resolvePhoneSid(phone);
          if (!orderSid) return sidMissingResponse();
          const cancelUrl = `https://${HAOZHU.server}/sms/?api=cancelRecv&token=${tokenStr}&sid=${encodeURIComponent(orderSid)}&phone=${encodeURIComponent(phone)}`;
          const cancelResp = await fetchWithTimeout(cancelUrl);
          const cancelData = await cancelResp.json();

          if (cancelData.code == 0 || cancelData.msg?.includes('成功')) {
            const entry = await DB.prepare('SELECT * FROM phone_pool WHERE phone = ?').bind(phone).first();
            if (entry && entry.status === 'in_use') {
              if (entry.oid) {
                const order = await getOrder(entry.oid);
                if (order && order.status === 'active') {
                  await DB.batch([
                    DB.prepare("UPDATE orders SET status = 'released', phone = NULL, expire = NULL WHERE oid = ?").bind(entry.oid),
                    DB.prepare('DELETE FROM active_orders WHERE oid = ?').bind(entry.oid)
                  ]);
                }
              }
              await DB.prepare(
                "UPDATE phone_pool SET status = 'available', oid = NULL, expire = NULL WHERE phone = ?"
              ).bind(phone).run();
            }
            return jsonResponse({ success: true, msg: cancelData.msg || '释放成功' });
          }
          return jsonResponse({ success: false, error: cancelData.msg || '平台释放失败' }, 400);
        } catch (e) {
          return jsonResponse({ error: '请求接码平台失败: ' + e.message }, 500);
        }
      }

      case 'listActiveOrders': {
        const now = Date.now();
        await DB.prepare('DELETE FROM active_orders WHERE expire IS NOT NULL AND expire <= ?').bind(now).run();
        const { results } = await DB.prepare('SELECT oid, phone, expire FROM active_orders').all();
        return jsonResponse({ orders: results });
      }

      case 'listAllOrders': {
        const cursorStr = url.searchParams.get('cursor') || null;
        const limit = Math.min(parseInt(url.searchParams.get('limit')) || 100, 200);

        // 【改动】按「接码完成时间」(done_time) 排序，而非订单创建时间；done_time 为空时回退 created_at
        // 游标格式：`doneTime:oid`（复合游标，避免同一毫秒内翻页丢数据）
        let cursor = null;
        if (cursorStr) {
          const idx = cursorStr.indexOf(':');
          if (idx > 0) {
            const doneTime = Number(cursorStr.slice(0, idx));
            const cursorOid = cursorStr.slice(idx + 1);
            if (Number.isFinite(doneTime) && cursorOid) cursor = { doneTime, oid: cursorOid };
          }
        }

        let sql = `SELECT oid, phone, assigned_phone, status, code, expire, done_time, created_at, phone_assigned_at, filters_json
                   FROM orders WHERE status = 'done'`;
        const params = [];
        if (cursor) {
          sql += ' AND (COALESCE(done_time, created_at) < ? OR (COALESCE(done_time, created_at) = ? AND oid < ?))';
          params.push(cursor.doneTime, cursor.doneTime, cursor.oid);
        }
        sql += ' ORDER BY COALESCE(done_time, created_at) DESC, oid DESC LIMIT ?';
        params.push(limit);

        const { results } = await DB.prepare(sql).bind(...params).all();

        const orders = results.map(r => {
          let f = {};
          try { f = r.filters_json ? JSON.parse(r.filters_json) : {}; } catch (e) { f = {}; }
          const rr = resolveReuse(f);
          return {
            oid: r.oid,
            phone: r.phone || '---',
            assignedPhone: r.assigned_phone || '',
            status: r.status,
            code: r.code || '',
            expire: r.expire || null,
            doneTime: r.done_time || null,
            createdAt: r.created_at || null,
            phoneAssignedAt: r.phone_assigned_at || null,
            maxRecv: rr.maxRecv,
            recvCount: rr.recvCount,
            remaining: rr.remaining,
            multi: rr.multi
          };
        });

        const totalRow = await DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'done'").first();

        const last = orders[orders.length - 1];
        const hasMore = orders.length === limit;
        const nextCursor = hasMore && last ? `${last.doneTime || last.createdAt}:${last.oid}` : null;

        return jsonResponse({
          orders,
          cursor: nextCursor,
          list_complete: !hasMore,
          total: totalRow ? totalRow.c : 0
        });
      }

      case 'rebuildOrderIndex': {
        // D1 模式不再需要 JSON 索引，保留接口以兼容前端
        return jsonResponse({ success: true, total: 0, message: 'D1 模式无需重建索引' });
      }

      case 'releaseAllOrders': {
        const { results } = await DB.prepare('SELECT oid FROM active_orders').all();
        const details = [];
        for (const row of results) {
          const result = await releaseOrderByOid(row.oid);
          details.push({ oid: row.oid, success: result.success, error: result.error });
        }
        const successCount = details.filter(r => r.success).length;
        return jsonResponse({ success: true, released: successCount, total: details.length, details });
      }

      case 'createOrder': {
        if (!oid) return jsonResponse({ error: '缺少订单ID' }, 400);
        // 【改动】没有项目ID直接拒绝创建，避免生成一批注定取到错误号码的订单
        if (!sid) return sidMissingResponse();
        const existing = await getOrder(oid);
        if (existing) return jsonResponse({ error: '订单已存在' }, 400);

        const specifiedPhone = url.searchParams.get('phone') || '';
        const ascription = url.searchParams.get('ascription') || '';
        const paragraph  = url.searchParams.get('paragraph')  || '';
        const exclude    = url.searchParams.get('exclude')    || '';
        const isp        = url.searchParams.get('isp')        || '';
        const province   = url.searchParams.get('Province')   || '';
        const uid        = url.searchParams.get('uid')        || '';
        const ttlRaw     = url.searchParams.get('ttl');
        const ttl        = Number.isFinite(parseInt(ttlRaw, 10))
          ? Math.min(MAX_TTL_SEC, Math.max(MIN_TTL_SEC, parseInt(ttlRaw, 10)))
          : DEFAULT_TTL_SEC;

        // 多次接码：maxRecv >= 2 时，第 2 次起可继续接码
        const maxRecvRaw = url.searchParams.get('maxRecv');
        let maxRecv      = parseInt(maxRecvRaw, 10);
        if (!Number.isFinite(maxRecv) || maxRecv < 1) maxRecv = DEFAULT_MAX_RECV;
        if (maxRecv > MAX_MAX_RECV) maxRecv = MAX_MAX_RECV;
        // 号码策略：new=每轮换新号，same（默认）=沿用同号。未传时默认 same 兼容历史行为。
        const reuseModeRaw = String(url.searchParams.get('reuseMode') || '').trim().toLowerCase();
        const reuseMode = reuseModeRaw === 'new' ? 'new' : 'same';

        const createdAt = Date.now();
        const newOrder = {
          status: 'new',
          sid,
          assignedPhone: specifiedPhone,
          phone: null, expire: null, code: null,
          fromPool: false,
          createdAt,
          // sidLocked 只是标记「此订单的项目ID已在创建时固化」，取号逻辑以 order.sid 为准
          filters: { ascription, paragraph, exclude, isp, province, uid, ttl, maxRecv, reuseMode, recvCount: 0, reusePhone: '', sidLocked: true }
        };

        await saveOrder(oid, newOrder);
        return jsonResponse({ success: true, maxRecv, reuseMode });
      }

      case 'generateCard': {
        const type = url.searchParams.get('type') || 'trial';
        const count = parseInt(url.searchParams.get('count')) || 1;
        if (count < 1 || count > 100) return jsonResponse({ error: '数量需在1-100之间' }, 400);
        const duration = type === 'month' ? 30 : 1;
        const generated = [];
        const stmts = [];
        const now = Date.now();
        for (let i = 0; i < count; i++) {
          const key = generateCardKey();
          stmts.push(
            DB.prepare('INSERT INTO cards (key, type, duration, activated, created_at) VALUES (?, ?, ?, 0, ?)')
              .bind(key, type, duration, now)
          );
          generated.push(key);
        }
        await DB.batch(stmts);
        return jsonResponse({ success: true, keys: generated });
      }

      case 'activateCard': {
        const key = url.searchParams.get('key');
        if (!key) return jsonResponse({ error: '缺少卡密' }, 400);
        const card = await DB.prepare('SELECT * FROM cards WHERE key = ?').bind(key).first();
        if (!card) return jsonResponse({ error: '卡密不存在' }, 404);
        if (card.activated) {
          if (Date.now() > card.expire_at) return jsonResponse({ error: '卡密已过期' }, 400);
          return jsonResponse({ success: true, expire_at: card.expire_at });
        }
        const now = Date.now();
        const expireAt = now + card.duration * 86400 * 1000;
        await DB.prepare('UPDATE cards SET activated = 1, activated_at = ?, expire_at = ? WHERE key = ?')
          .bind(now, expireAt, key).run();
        return jsonResponse({ success: true, expire_at: expireAt });
      }

      case 'verifyCard': {
        const key = url.searchParams.get('key');
        if (!key) return jsonResponse({ error: '缺少卡密' }, 400);
        const card = await DB.prepare('SELECT * FROM cards WHERE key = ?').bind(key).first();
        if (!card) return jsonResponse({ error: '卡密不存在' }, 404);
        if (!card.activated) return jsonResponse({ valid: false, msg: '未激活' });
        if (Date.now() > card.expire_at) return jsonResponse({ valid: false, msg: '已过期' });
        return jsonResponse({ valid: true, expire_at: card.expire_at });
      }

      case 'cardList': {
        const cards = await getCards();
        return jsonResponse({ cards });
      }

      case 'deleteCard': {
        const key = url.searchParams.get('key');
        if (!key) return jsonResponse({ error: '缺少卡密' }, 400);
        await DB.prepare('DELETE FROM cards WHERE key = ?').bind(key).run();
        return jsonResponse({ success: true });
      }

      // 【新增】一键自检：列出该账号下真实可用的项目ID，用来确认当前 sid 是否真的属于自己
      case 'platformProjects': {
        const tokenStr = await getValidToken();
        const resp = await fetchWithTimeout(`https://${HAOZHU.server}/sms/?api=getProject&token=${tokenStr}`);
        const text = await resp.text();
        let data = null;
        try { data = JSON.parse(text); } catch (e) {}
        let list = [];
        if (Array.isArray(data)) list = data;
        else if (data && Array.isArray(data.data)) list = data.data;
        else if (data && data.data && Array.isArray(data.data.list)) list = data.data.list;
        else if (data && Array.isArray(data.list)) list = data.list;
        const ids = list.map(it => String((it && (it.sid || it.id || it.projectId || it.project_id)) || '')).filter(Boolean);
        return jsonResponse({
          success: !data ? false : (data.code == 0),
          httpStatus: resp.status,
          currentSid: HAOZHU.sid,
          sidSource,
          sidInList: ids.length ? ids.includes(String(HAOZHU.sid)) : null,
          total: list.length,
          ids: ids.slice(0, 200),
          projects: list.slice(0, 200),
          raw: data || String(text).slice(0, 800)
        });
      }

      // 【新增】一键自检：用云端配置真实取一次号，把平台的原始返回原样暴露出来（拿到号会立即释放）
      case 'debugPhone': {
        if (!sid) return sidMissingResponse();
        const tokenStr = await getValidToken();
        let testUrl = `https://${HAOZHU.server}/sms/?api=getPhone&token=${tokenStr}&sid=${sid}`;
        ['ascription', 'paragraph', 'exclude', 'isp', 'Province', 'uid'].forEach(k => {
          const v = url.searchParams.get(k);
          if (v) testUrl += `&${k}=${encodeURIComponent(v)}`;
        });
        const resp = await fetchWithTimeout(testUrl);
        const text = await resp.text();
        let data = null;
        try { data = JSON.parse(text); } catch (e) {}
        const gotPhone = data && (data.phone || data.Phone || data.mobile);
        let released = false;
        if (data && data.code == 0 && gotPhone) {
          try {
            await fetchWithTimeout(`https://${HAOZHU.server}/sms/?api=cancelRecv&token=${tokenStr}&sid=${sid}&phone=${encodeURIComponent(gotPhone)}`);
            released = true;
          } catch (e) {}
        }
        return jsonResponse({
          success: !!(data && data.code == 0),
          url: maskToken(testUrl),
          httpStatus: resp.status,
          sid,
          sidSource,
          uid: (url.searchParams.get('uid') || '').trim(),
          phone: gotPhone || null,
          demoPhone: !!gotPhone && isDemoPhone(gotPhone),
          released,
          verdict: gotPhone && isDemoPhone(gotPhone)
            ? '拿到了演示号 13800138000：当前项目ID对该账号无效/未开通/是测试项目'
            : (data && data.code == 0 ? '拿到了真实号码，配置正常' : '取号失败，见 raw 的平台原始返回'),
          raw: data || String(text).slice(0, 800)
        });
      }

      case 'getBalance': {
        const tokenStr = await getValidToken();
        const balanceResp = await fetchWithTimeout(`https://${HAOZHU.server}/sms/?api=getSummary&token=${tokenStr}`);
        const balanceData = await balanceResp.json();
        if (balanceData.code == 0) {
          const bal = balanceData.balance || balanceData.summary || balanceData.money ||
                      balanceData.data?.balance || balanceData.data?.money || balanceData.amount;
          if (bal === undefined || bal === null) {
            return jsonResponse({ error: '未找到余额字段，原始响应: ' + JSON.stringify(balanceData) });
          }
          // 记录余额历史供「数据看板」画趋势（最多 60 个点，失败不影响主流程）
          try {
            const hist = await getConfig('__balance_history__') || [];
            const num = Number(bal);
            if (Number.isFinite(num)) {
              hist.push({ t: Date.now(), b: num });
              while (hist.length > 60) hist.shift();
              await putConfig('__balance_history__', hist);
            }
          } catch (e) {}
          return jsonResponse({ balance: bal });
        }
        return jsonResponse({ error: balanceData.msg || '查询失败' });
      }

      case 'blockPhone': {
        const rawPhone = (url.searchParams.get('phone') || '').trim();
        if (!rawPhone) return jsonResponse({ error: '缺少 phone 参数' }, 400);
        // 兼容粘贴 +86/86 前缀、空格、横线、括号，统一归一化成 11 位手机号再校验
        let phone = rawPhone.replace(/[\s\-()（）]/g, '');
        if (phone.startsWith('+86')) phone = phone.slice(3);
        else if (/^86\d{11}$/.test(phone)) phone = phone.slice(2);
        if (!/^1\d{10}$/.test(phone)) return jsonResponse({ error: '号码格式不合法（需 11 位、1 开头）' }, 400);
        const tokenStr = await getValidToken();
        const orderSid = await resolvePhoneSid(phone);
        if (!orderSid) return sidMissingResponse();
        // 豪猪官方文档：api=addBlacklist（小写 l）；兼容旧写法 addBlackList：先按文档调用，失败再试旧写法
        const attempts = [];
        let lastData = null;
        let lastErr = '';
        let ok = false;
        for (const apiName of ['addBlacklist', 'addBlackList']) {
          try {
            const blockUrl = `https://${HAOZHU.server}/sms/?api=${apiName}&token=${encodeURIComponent(tokenStr)}&sid=${encodeURIComponent(orderSid)}&phone=${phone}`;
            const blockResp = await fetchWithTimeout(blockUrl);
            let blockData = null;
            try { blockData = await blockResp.json(); } catch (e) { lastErr = '平台返回非 JSON（HTTP ' + blockResp.status + '）'; }
            attempts.push({ api: apiName, httpStatus: blockResp.status, code: blockData && blockData.code, msg: blockData && blockData.msg });
            if (blockData && blockData.code == 0) { lastData = blockData; ok = true; break; }
            if (blockData) { lastData = blockData; lastErr = blockData.msg || lastErr; }
          } catch (e) {
            lastErr = (e && e.message) || String(e);
            attempts.push({ api: apiName, error: lastErr });
          }
        }
        if (ok) {
          // 本地号池同步剔除，避免从本地池再次发出
          await DB.prepare('DELETE FROM phone_pool WHERE phone = ?').bind(phone).run();
          return jsonResponse({ success: true, phone });
        }
        return jsonResponse({
          error: lastErr || (lastData && lastData.msg) || '拉黑失败',
          debug: platformDebug({
            action: 'addBlacklist', sid: orderSid, phone, attempts,
            platformCode: lastData && lastData.code,
            platformMsg: (lastData && lastData.msg) || '',
            raw: lastData || null
          })
        });
      }

      case 'lockOrder': {
        if (!oid) return jsonResponse({ error: '缺少订单ID' }, 400);
        const result = await releaseOrderByOid(oid);
        return result.success ? jsonResponse({ success: true }) : jsonResponse({ error: result.error }, 400);
      }

      case 'poolList': {
        const pool = await getPool();
        return jsonResponse({ pool });
      }

      case 'addPhone': {
        const phone = (url.searchParams.get('phone') || '').trim();
        if (!phone) return jsonResponse({ error: '缺少 phone 参数' }, 400);
        // 【改动】号池不收非法号与平台演示号，避免脏号长期循环发放
        if (!isValidPhoneNumber(phone)) return jsonResponse({ error: '号码格式不合法（需 11 位、1 开头）' }, 400);
        if (isDemoPhone(phone)) return jsonResponse({ error: '拒收平台演示号 13800138000（不是真实号码）' }, 400);
        const existing = await DB.prepare('SELECT phone FROM phone_pool WHERE phone = ?').bind(phone).first();
        if (existing) return jsonResponse({ error: '号码已存在' }, 400);
        await DB.prepare("INSERT INTO phone_pool (phone, status, oid, expire) VALUES (?, 'available', NULL, NULL)")
          .bind(phone).run();
        return jsonResponse({ success: true });
      }

      case 'removePhone': {
        const phone = url.searchParams.get('phone');
        if (!phone) return jsonResponse({ error: '缺少 phone 参数' }, 400);
        await DB.prepare('DELETE FROM phone_pool WHERE phone = ?').bind(phone).run();
        return jsonResponse({ success: true });
      }

      case 'resetPool': {
        const { results } = await DB.prepare("SELECT phone, oid FROM phone_pool WHERE status = 'in_use'").all();
        const stmts = [];
        for (const row of results) {
          if (row.oid) {
            const order = await getOrder(row.oid);
            if (order && order.status === 'active') {
              stmts.push(DB.prepare("UPDATE orders SET status = 'released', phone = NULL, expire = NULL WHERE oid = ?").bind(row.oid));
              stmts.push(DB.prepare('DELETE FROM active_orders WHERE oid = ?').bind(row.oid));
            }
          }
          stmts.push(DB.prepare("UPDATE phone_pool SET status = 'available', oid = NULL, expire = NULL WHERE phone = ?").bind(row.phone));
        }
        // 分批执行，避免单次 batch 语句过多
        for (let i = 0; i < stmts.length; i += 100) {
          await DB.batch(stmts.slice(i, i + 100));
        }
        return jsonResponse({ success: true });
      }

      case 'releasePoolPhone': {
        const phone = url.searchParams.get('phone');
        if (!phone) return jsonResponse({ error: '缺少 phone 参数' }, 400);
        const entry = await DB.prepare('SELECT * FROM phone_pool WHERE phone = ?').bind(phone).first();
        if (!entry) return jsonResponse({ error: '号码不在池中' }, 404);
        if (entry.status !== 'in_use') return jsonResponse({ error: '该号码未被占用' }, 400);
        const stmts = [];
        if (entry.oid) {
          const order = await getOrder(entry.oid);
          if (order && order.status === 'active') {
            stmts.push(DB.prepare("UPDATE orders SET status = 'released', phone = NULL, expire = NULL WHERE oid = ?").bind(entry.oid));
            stmts.push(DB.prepare('DELETE FROM active_orders WHERE oid = ?').bind(entry.oid));
          }
        }
        stmts.push(DB.prepare("UPDATE phone_pool SET status = 'available', oid = NULL, expire = NULL WHERE phone = ?").bind(phone));
        await DB.batch(stmts);
        return jsonResponse({ success: true });
      }

      case 'logList': {
        const { results } = await DB.prepare(
          'SELECT phone, oid, action, time FROM phone_logs ORDER BY id DESC LIMIT 100'
        ).all();
        return jsonResponse({ logs: results });
      }

      // ===== 数据看板：今日订单/取号/成功率 + 近7日趋势 + 余额历史 =====
      case 'dashboardStats': {
        // 以北京时间计算「今日 0 点」，D1 里 created_at 存的是毫秒时间戳
        const nowMs = Date.now();
        const todayStartUtc = Date.UTC(
          new Date(nowMs + 8 * 3600 * 1000).getUTCFullYear(),
          new Date(nowMs + 8 * 3600 * 1000).getUTCMonth(),
          new Date(nowMs + 8 * 3600 * 1000).getUTCDate()
        ) - 8 * 3600 * 1000;
        const sevenDaysAgo = todayStartUtc - 6 * 24 * 3600 * 1000;

        // 今日指标：created_at 与 phone_assigned_at 分别统计
        const todayOrdersRow = await DB.prepare(
          'SELECT COUNT(*) AS c FROM orders WHERE created_at >= ?'
        ).bind(todayStartUtc).first();
        const todayAssignedRow = await DB.prepare(
          'SELECT COUNT(*) AS c FROM orders WHERE phone_assigned_at >= ?'
        ).bind(todayStartUtc).first();
        const todayDoneRow = await DB.prepare(
          'SELECT COUNT(*) AS c FROM orders WHERE done_time >= ?'
        ).bind(todayStartUtc).first();
        const activeRow = await DB.prepare(
          "SELECT COUNT(*) AS c FROM orders WHERE status = 'active'"
        ).first();
        const newRow = await DB.prepare(
          "SELECT COUNT(*) AS c FROM orders WHERE status = 'new'"
        ).first();
        const poolAvailableRow = await DB.prepare(
          "SELECT COUNT(*) AS c FROM phone_pool WHERE status = 'available'"
        ).first();
        const poolInUseRow = await DB.prepare(
          "SELECT COUNT(*) AS c FROM phone_pool WHERE status = 'in_use'"
        ).first();

        // 近7日订单趋势：按创建时间;done_time 为空时按 created_at 兜底
        const { results: trendRows } = await DB.prepare(`
          SELECT
            strftime('%Y-%m-%d', COALESCE(done_time, created_at) / 1000, 'unixepoch', '+8 hours') AS day,
            COUNT(*) AS orders
          FROM orders
          WHERE COALESCE(done_time, created_at) >= ?
          GROUP BY day ORDER BY day
        `).bind(sevenDaysAgo).all();
        const trendMap = {};
        for (let i = 6; i >= 0; i--) {
          const d = new Date(todayStartUtc - i * 24 * 3600 * 1000 + 8 * 3600 * 1000);
          const key = d.toISOString().slice(0, 10);
          trendMap[key] = 0;
        }
        for (const r of trendRows) {
          if (r.day && Object.prototype.hasOwnProperty.call(trendMap, r.day)) {
            trendMap[r.day] = r.orders;
          }
        }
        const trend = Object.keys(trendMap).sort().map(day => ({ day, orders: trendMap[day] }));

        // 余额历史（由 getBalance 成功时写入）
        let balanceHistory = [];
        try {
          const hist = await getConfig('__balance_history__');
          if (Array.isArray(hist)) balanceHistory = hist.slice(-30);
        } catch (e) {}

        const num = (row) => (row && Number(row.c)) || 0;
        const todayOrders = num(todayOrdersRow);
        const todayAssigned = num(todayAssignedRow);
        const todayDone = num(todayDoneRow);
        const successRate = todayAssigned > 0
          ? Math.min(100, Math.round((todayDone / todayAssigned) * 100))
          : 0;

        return jsonResponse({
          success: true,
          stats: {
            todayOrders,
            todayAssigned,
            todayDone,
            successRate,
            activeOrders: num(activeRow),
            newOrders: num(newRow),
            poolAvailable: num(poolAvailableRow),
            poolInUse: num(poolInUseRow)
          },
          trend,
          balanceHistory,
          serverTime: nowMs
        });
      }

      // ===== 订单诊断：按订单号/链接返回订单完整生命周期 =====
      case 'diagnoseOrder': {
        const input = String(url.searchParams.get('target') || oid || '').trim();
        // 支持输入完整链接：从任意位置抽出 HZ + 6~20 位字母数字
        const match = input.match(/HZ[A-Z0-9]{6,20}/i);
        const targetOid = match ? match[0].toUpperCase() : '';
        if (!targetOid) return jsonResponse({ error: '请输入有效的订单号或订单链接' }, 400);

        const order = await getOrder(targetOid);
        if (!order) {
          return jsonResponse({
            success: true,
            found: false,
            oid: targetOid,
            message: '未找到该订单，请确认订单号是否正确，或该订单已被清理。'
          });
        }

        const reuse = resolveReuse(order.filters);
        const sidInfo = resolveOrderSid(order);
        const cloudSid = String(apiCfg.sid || '').trim();
        const filters = order.filters || {};
        const ttlSec = resolveTtlSec(filters);

        // 号码操作日志（该订单相关）
        let logs = [];
        try {
          const r = await DB.prepare(
            'SELECT phone, action, time FROM phone_logs WHERE oid = ? ORDER BY id DESC LIMIT 50'
          ).bind(targetOid).all();
          logs = (r && r.results) || [];
        } catch (e) {}

        // 号池状态
        let poolEntry = null;
        if (order.phone) {
          try {
            const r = await DB.prepare('SELECT phone, status, oid, expire FROM phone_pool WHERE phone = ?')
              .bind(order.phone).first();
            poolEntry = r || null;
          } catch (e) {}
        }
        // 活跃索引
        let inActiveIndex = false;
        try {
          const r = await DB.prepare('SELECT oid FROM active_orders WHERE oid = ?').bind(targetOid).first();
          inActiveIndex = !!r;
        } catch (e) {}

        // 状态解读
        const now = Date.now();
        let statusText = '';
        let statusLevel = 'info';
        if (order.status === 'new') { statusText = '已创建，等待用户取号'; statusLevel = 'info'; }
        else if (order.status === 'active') {
          if (order.expire && now >= order.expire) { statusText = '号码已过期，等待用户下次访问自动重置'; statusLevel = 'warn'; }
          else { statusText = '用户已取号，号码有效中'; statusLevel = 'ok'; }
        }
        else if (order.status === 'done') {
          statusText = reuse.multi && reuse.canReuse ? '已成功接码，同号码仍可继续接码' : '已成功接码，流程完成';
          statusLevel = 'ok';
        }
        else if (order.status === 'expired') { statusText = '链接已过期'; statusLevel = 'warn'; }
        else if (order.status === 'released') { statusText = '已被管理员释放，用户无法继续取号'; statusLevel = 'warn'; }
        else { statusText = '状态：' + order.status; statusLevel = 'info'; }

        // 诊断问题列表
        const issues = [];
        if (!sidInfo.sid) issues.push({ level: 'error', text: '订单与云端均未配置项目ID，取号会失败' });
        if (sidInfo.source === 'cloud' && cloudSid) {
          issues.push({ level: 'warn', text: '历史订单未固化项目ID，当前按云端项目 ' + cloudSid + ' 取号' });
        }
        if (order.status === 'active' && order.expire && now >= order.expire) {
          issues.push({ level: 'warn', text: '号码已过有效期，用户下次访问时会自动重置并重新取号' });
        }
        if (reuse.multi && reuse.remaining <= 0 && order.status === 'done') {
          issues.push({ level: 'warn', text: '多次接码次数已用完（' + reuse.recvCount + '/' + reuse.maxRecv + '）' });
        }
        if (order.phone && !isValidPhoneNumber(order.phone)) {
          issues.push({ level: 'error', text: '订单记录的号码格式异常：' + order.phone });
        } else if (order.phone && isDemoPhone(order.phone)) {
          issues.push({ level: 'error', text: '订单号码是平台演示号 ' + order.phone + '，不是真实号码' });
        }
        if (order.status === 'active' && !order.phone) {
          issues.push({ level: 'error', text: '状态为进行中但没有号码，数据异常' });
        }
        if (issues.length === 0) issues.push({ level: 'ok', text: '未发现明显异常' });

        return jsonResponse({
          success: true,
          found: true,
          oid: targetOid,
          order: {
            status: order.status,
            statusText,
            statusLevel,
            sid: sidInfo.sid,
            sidSource: sidInfo.source,
            cloudSid,
            phone: order.phone || '',
            code: order.code || '',
            createdAt: order.createdAt,
            phoneAssignedAt: order.phoneAssignedAt,
            doneTime: order.doneTime,
            expire: order.expire,
            fromPool: order.fromPool,
            ttlSec,
            maxRecv: reuse.maxRecv,
            recvCount: reuse.recvCount,
            remaining: reuse.remaining,
            multi: reuse.multi,
            filters: {
              ascription: filters.ascription || '',
              paragraph: filters.paragraph || '',
              exclude: filters.exclude || '',
              uid: filters.uid || ''
            }
          },
          logs,
          pool: poolEntry,
          inActiveIndex,
          issues
        });
      }

      case 'status': {
        const order = await getOrder(oid);
        if (!order) return jsonResponse({ status: 'invalid', phone: null, expire: null, code: null });

        const reuseModeOverride = url.searchParams.get('reuseMode');
        const reuse = resolveReuse(order.filters, reuseModeOverride);

        if (order.expire && order.status === 'active' && Date.now() >= order.expire) {
          // 多次接码且已成功接过码：保留号码不释放，等待用户继续用同号接码
          if (reuse.canReuse) {
            await removeFromActiveIndex(oid);
            await DB.prepare(
              "UPDATE orders SET status = 'expired', expire = NULL, code = NULL WHERE oid = ?"
            ).bind(oid).run();
            const kept = await getOrder(oid);
            return jsonResponse({ ...publicOrder(kept), ttl: resolveTtlSec(kept.filters), ...reusePayload(kept, reuseModeOverride) });
          }
          await releaseOrderPhone(order, oid);
          await DB.prepare(
            "UPDATE orders SET status = 'expired', phone = NULL, expire = NULL WHERE oid = ?"
          ).bind(oid).run();
          return jsonResponse({ status: 'expired', phone: null, expire: null, code: null, ttl: resolveTtlSec(order.filters), ...reusePayload(order, reuseModeOverride) });
        }
        // 【改动】对外返回前过滤异常号码，避免把历史脏数据（如测试号）继续显示给用户
        const safePhone = (isValidPhoneNumber(order.phone) && !isDemoPhone(order.phone)) ? order.phone : null;
        return jsonResponse({ ...publicOrder(order), phone: safePhone, ttl: resolveTtlSec(order.filters), ...reusePayload(order, reuseModeOverride) });
      }

      case 'getPhone': {
        let order = await getOrder(oid);
        if (!order) return jsonResponse({ error: '订单不存在或已失效' }, 404);
        if (order.status === 'released') return jsonResponse({ error: '订单已被管理员释放' }, 403);

        // 买家可在用户端临时切换本次号码策略（same 沿用同号 / new 换新号）
        const reuseModeOverride = url.searchParams.get('reuseMode');
        const reuse = resolveReuse(order.filters, reuseModeOverride);

        // 已完成：只要还剩接码次数就允许继续（同号/换号两种模式都放行）
        if (order.status === 'done' && !reuse.canContinue) {
          return jsonResponse({
            error: reuse.multi ? '本链接接码次数已用完' : '订单已完成',
            ...reusePayload(order, reuseModeOverride)
          }, 403);
        }

        // 已过期：沿用同号模式保留号码等待复用；换号模式按原逻辑重置取新号
        if (order.status === 'expired') {
          if (!reuse.canReuse) {
            order.status = 'new'; order.phone = null; order.expire = null; order.code = null; order.fromPool = false;
            // 指定号码只在首轮生效；重新取号时不再绑定原指定号
            order.assignedPhone = '';
            order.filters = Object.assign({}, order.filters, { reusePhone: '' });
            await saveOrder(oid, order);
          }
        }

        // 【换号模式】已接过码且还有次数：先释放上一轮号码，再回到 new 重新取号
        // recvCount 不清零 —— 无论同号还是换号，接码成功都照常扣次数
        let swappedToNew = false;
        if (reuse.mode === 'new' && order.status === 'done' && reuse.canContinue) {
          swappedToNew = true;
          await releaseOrderPhone(order, oid);
          order.status = 'new';
          order.phone = null;
          order.expire = null;
          order.code = null;
          order.fromPool = false;
          // 换新号必须真正分配新号码：清掉创建订单时固化的指定号码
          order.assignedPhone = '';
          order.filters = Object.assign({}, order.filters, { reusePhone: '' });
          await saveOrder(oid, order);
        }

        // 进行中且未到期：直接返回当前号码，不重复占用
        // 【改动】历史订单里可能存着异常号码（非 11 位、或平台演示号 13800138000），这里先自检，异常则作废重取
        const storedPhoneOk = isValidPhoneNumber(order.phone) && !isDemoPhone(order.phone);
        if (order.status === 'active' && order.expire && Date.now() < order.expire && storedPhoneOk) {
          return jsonResponse({
            phone: order.phone, expire: order.expire, ttl: resolveTtlSec(order.filters),
            reused: reuse.canReuse, ...reusePayload(order, reuseModeOverride)
          });
        }
        if (order.status === 'active' && order.expire && Date.now() < order.expire && !storedPhoneOk) {
          await removeFromActiveIndex(oid);
          order.status = 'new';
          order.phone = null;
          order.expire = null;
          order.code = null;
          order.fromPool = false;
          order.assignedPhone = '';
          await saveOrder(oid, order);
        }

        // 进行中但已到期
        if (order.status === 'active' && order.expire && Date.now() >= order.expire) {
          if (reuse.multi && reuse.canReuse) {
            await removeFromActiveIndex(oid);
            await DB.prepare(
              "UPDATE orders SET status = 'expired', expire = NULL, code = NULL WHERE oid = ?"
            ).bind(oid).run();
            order.status = 'expired'; order.expire = null; order.code = null;
          } else {
            await releaseOrderPhone(order, oid);
            order.status = 'new'; order.phone = null; order.expire = null; order.code = null; order.fromPool = false;
            order.assignedPhone = '';
            await saveOrder(oid, order);
          }
        }

        if (order.phone && order.fromPool && !reuse.canReuse) {
          await DB.prepare(
            "UPDATE phone_pool SET status = 'available', oid = NULL, expire = NULL WHERE phone = ? AND status = 'in_use'"
          ).bind(order.phone).run();
        }

        const resolvedSid = resolveOrderSid(order);
        const orderSid = resolvedSid.sid;
        // 【改动】订单和云端都没有项目ID时，不再带着空 sid 去请求平台（那样必然拿到异常号）
        if (!orderSid) return sidMissingResponse();
        if (resolvedSid.source === 'cloud') {
          console.warn('[sid] 订单未记录项目ID，按当前云端配置取号：', orderSid);
          await addLog(order.phone || '', oid, 'sid_from_cloud');
        }
        const tokenStr = await getValidToken();
        const ttlMs = resolveTtlSec(order.filters) * 1000;

        // ===== 多次接码：沿用同一号码（指定号码接口重新占用）=====
        let reuseFailed = false;
        if (reuse.canReuse) {
          try {
            const reqUrl = `https://${HAOZHU.server}/sms/?api=getPhone&token=${tokenStr}&sid=${orderSid}&phone=${encodeURIComponent(reuse.reusePhone)}`;
            const phoneResp = await fetchWithTimeout(reqUrl);
            const phoneData = await phoneResp.json();
            if (phoneData.code == 0) {
              const realPhone = phoneData.phone || phoneData.Phone || phoneData.mobile || reuse.reusePhone;
              if (!isValidPhoneNumber(realPhone) || isDemoPhone(realPhone)) {
                throw new Error('平台返回的号码异常：' + realPhone);
              }
              order.phone = realPhone;
              order.expire = Date.now() + ttlMs;
              order.status = 'active';
              order.code = null;
              order.fromPool = false;
              order.phoneAssignedAt = Date.now();
              await saveOrder(oid, order);
              await updateActiveIndex(oid, realPhone, order.expire);
              return jsonResponse({
                phone: realPhone, expire: order.expire, ttl: resolveTtlSec(order.filters),
                reused: true, ...reusePayload(order, reuseModeOverride)
              });
            }
            console.warn('复用号码失败:', phoneData.msg || JSON.stringify(phoneData));
          } catch (e) {
            console.error('复用号码异常:', e);
          }
          // 原号码已不可用：清空复用状态，标记为新一轮取号（下次可直接取新号）
          reuseFailed = true;
          const deadPhone = order.phone;
          const wasPool = order.fromPool;
          order.status = 'new';
          order.phone = null;
          order.expire = null;
          order.code = null;
          order.fromPool = false;
          order.assignedPhone = '';
          order.filters = Object.assign({}, order.filters, { reusePhone: '' });
          await removeFromActiveIndex(oid);
          if (wasPool && deadPhone) {
            await DB.prepare(
              "UPDATE phone_pool SET status = 'available', oid = NULL, expire = NULL WHERE phone = ? AND oid = ?"
            ).bind(deadPhone, oid).run();
          }
          await saveOrder(oid, order);
        }

        const reuseExtra = reuseFailed
          ? { reuseFailed: true, reuseMsg: '原号码已无法继续接码，已为你分配新号码' }
          : (swappedToNew ? { swappedToNew: true } : {});

        if (order.assignedPhone) {
          const reqUrl = `https://${HAOZHU.server}/sms/?api=getPhone&token=${tokenStr}&sid=${orderSid}&phone=${encodeURIComponent(order.assignedPhone)}`;
          const phoneResp = await fetchWithTimeout(reqUrl);
          const phoneData = await phoneResp.json();
          if (phoneData.code == 0) {
            const realPhone = phoneData.phone || phoneData.Phone || phoneData.mobile || order.assignedPhone;
            // 【改动】指定号码分支同样拦截演示号
            if (isDemoPhone(realPhone)) {
              return demoPhoneResponse(phoneData, {
                action: 'getPhone(assigned)', httpStatus: phoneResp.status,
                url: maskToken(reqUrl), platformCode: phoneData.code, platformMsg: phoneData.msg || ''
              });
            }
            if (!isValidPhoneNumber(realPhone)) {
              return jsonResponse({
                error: '暂无可用账号，请联系商家',
                debug: platformDebug({ action: 'getPhone(assigned)', httpStatus: phoneResp.status, platformCode: phoneData.code, platformMsg: phoneData.msg || '', raw: phoneData })
              }, 502);
            }
            order.phone = realPhone;
            order.expire = Date.now() + ttlMs;
            order.status = 'active';
            order.code = null;
            order.fromPool = false;
            order.phoneAssignedAt = Date.now();
            await saveOrder(oid, order);
            await updateActiveIndex(oid, realPhone, order.expire);
            return jsonResponse({ phone: realPhone, expire: order.expire, ttl: resolveTtlSec(order.filters), reused: false, ...reusePayload(order, reuseModeOverride), ...reuseExtra });
          }
          return jsonResponse({
            error: '暂无可用账号，请联系商家',
            debug: platformDebug({ action: 'getPhone(assigned)', httpStatus: phoneResp.status, platformCode: phoneData.code, platformMsg: phoneData.msg || '', raw: phoneData })
          }, 400);
        }

        // 原子占用池中号码，避免并发下多个订单抢到同一号码
        // 【改动】池号必须先过平台校验：格式不合法或平台拒绝时标记 suspect 并继续取下一个，绝不把死号直接发给用户
        const expire = Date.now() + ttlMs;
        const POOL_MAX_TRY = 3;
        const poolRejected = [];

        for (let attempt = 0; attempt < POOL_MAX_TRY; attempt++) {
          const pickedRes = await DB.prepare(`
            UPDATE phone_pool SET status = 'in_use', oid = ?, expire = ?
            WHERE phone = (
              SELECT phone FROM phone_pool
              WHERE status = 'available' AND length(trim(phone)) = 11 AND phone LIKE '1%'
              ORDER BY RANDOM() LIMIT 1
            )
            RETURNING phone
          `).bind(oid, expire).all();

          const picked = pickedRes.results && pickedRes.results[0];
          if (!picked) break;

          const phone = picked.phone;
          let ok = false;
          let platformCode = null;
          let platformMsg = '';

          if (!isValidPhoneNumber(phone)) {
            platformMsg = '本地校验失败：不是 11 位手机号';
          } else {
            try {
              const activateUrl = `https://${HAOZHU.server}/sms/?api=getPhone&token=${tokenStr}&sid=${orderSid}&phone=${phone}`;
              const actResp = await fetchWithTimeout(activateUrl);
              const actData = await actResp.json();
              platformCode = actData && actData.code;
              platformMsg = (actData && actData.msg) || '';
              // 【改动】平台对池内号码激活时若返回演示号，说明该号不在项目内，必须判为不可用
              const actPhone = (actData && (actData.phone || actData.Phone || actData.mobile)) || '';
              ok = !!actData && actData.code == 0
                && !isDemoPhone(actPhone)
                && isValidPhoneNumber(actData.phone || actData.Phone || actData.mobile || phone);
              if (!ok && !platformMsg && isDemoPhone(actPhone)) platformMsg = '平台返回演示号，该号码不在当前项目内';
            } catch (e) {
              platformMsg = '请求平台异常：' + (e.message || e);
            }
          }

          if (ok) {
            order.phone = phone;
            order.expire = expire;
            order.status = 'active';
            order.code = null;
            order.fromPool = true;
            order.phoneAssignedAt = Date.now();
            await saveOrder(oid, order);
            await updateActiveIndex(oid, phone, expire);
            return jsonResponse({ phone, expire, ttl: resolveTtlSec(order.filters), reused: false, ...reusePayload(order, reuseModeOverride), ...reuseExtra });
          }

          // 池号不可用：标记 suspect，不再参与取号，同时记录日志方便管理员清理
          poolRejected.push({ phone, platformCode, platformMsg });
          await DB.prepare(
            "UPDATE phone_pool SET status = 'suspect', oid = NULL, expire = NULL WHERE phone = ?"
          ).bind(phone).run();
          await addLog(phone, oid, 'pool_rejected');
        }

        // 池中无可用号码，走平台取号
        const f = order.filters || {};
        let apiUrl = `https://${HAOZHU.server}/sms/?api=getPhone&token=${tokenStr}&sid=${orderSid}`;
        if (f.ascription) apiUrl += `&ascription=${encodeURIComponent(f.ascription)}`;
        if (f.paragraph)  apiUrl += `&paragraph=${encodeURIComponent(f.paragraph)}`;
        if (f.exclude)    apiUrl += `&exclude=${encodeURIComponent(f.exclude)}`;
        if (f.isp)        apiUrl += `&isp=${encodeURIComponent(f.isp)}`;
        if (f.province)   apiUrl += `&Province=${encodeURIComponent(f.province)}`;
        if (f.uid)        apiUrl += `&uid=${encodeURIComponent(f.uid)}`;

        const phoneResp = await fetchWithTimeout(apiUrl);
        let phoneData;
        try {
          phoneData = await phoneResp.json();
        } catch (e) {
          return jsonResponse({
            error: '接码服务暂时异常，请联系商家',
            debug: platformDebug({
              action: 'getPhone', httpStatus: phoneResp.status,
              url: maskToken(apiUrl), parseError: String(e.message || e), poolRejected
            })
          }, 502);
        }

        if (phoneData.code == 0) {
          const phone = phoneData.phone || phoneData.Phone || phoneData.mobile;
          // 【改动】平台返回演示号：说明项目ID无效/未开通/无权限，绝不落库、绝不发给用户
          if (isDemoPhone(phone)) {
            try {
              await fetchWithTimeout(`https://${HAOZHU.server}/sms/?api=cancelRecv&token=${tokenStr}&sid=${orderSid}&phone=${encodeURIComponent(phone)}`);
            } catch (e) {}
            await addLog(phone, oid, 'demo_phone_blocked');
            return demoPhoneResponse(phoneData, {
              action: 'getPhone', httpStatus: phoneResp.status,
              url: maskToken(apiUrl), platformCode: phoneData.code,
              platformMsg: phoneData.msg || '', poolRejected
            });
          }
          if (!isValidPhoneNumber(phone)) {
            return jsonResponse({
              error: '暂无可用账号，请联系商家',
              debug: platformDebug({
                action: 'getPhone', httpStatus: phoneResp.status, url: maskToken(apiUrl),
                platformCode: phoneData.code, platformMsg: phoneData.msg || '', raw: phoneData, poolRejected
              })
            }, 502);
          }
          order.phone = phone;
          order.expire = Date.now() + ttlMs;
          order.status = 'active';
          order.code = null;
          order.fromPool = false;
          order.phoneAssignedAt = Date.now();
          await saveOrder(oid, order);
          await updateActiveIndex(oid, phone, order.expire);
          return jsonResponse({ phone, expire: order.expire, ttl: resolveTtlSec(order.filters), reused: false, ...reusePayload(order, reuseModeOverride), ...reuseExtra });
        }
        return jsonResponse({
          error: '暂无可用账号，请联系商家',
          debug: platformDebug({
            action: 'getPhone', httpStatus: phoneResp.status, url: maskToken(apiUrl),
            platformCode: phoneData.code, platformMsg: phoneData.msg || '', raw: phoneData, poolRejected
          })
        }, 500);
      }

      case 'release': {
        const order = await getOrder(oid);
        if (!order) return jsonResponse({ error: '订单不存在' }, 404);
        if (order.status === 'done') return jsonResponse({ error: '订单已完成' }, 403);

        await releaseOrderPhone(order, oid);

        await DB.prepare(
          "UPDATE orders SET status = 'new', phone = NULL, expire = NULL, code = NULL, from_pool = 0, assigned_phone = NULL WHERE oid = ?"
        ).bind(oid).run();
        return jsonResponse({ success: true });
      }

      case 'getSMS': {
        const order = await getOrder(oid);
        if (!order) return jsonResponse({ error: '订单不存在' }, 404);

        const reuseModeOverride = url.searchParams.get('reuseMode');
        const reuse = resolveReuse(order.filters, reuseModeOverride);
        const ttlSec = resolveTtlSec(order.filters);

        if (order.status === 'active' && order.expire && Date.now() >= order.expire) {
          if (reuse.multi && reuse.canReuse) {
            // 多次接码：保留号码，等待用户继续用同号接码
            await removeFromActiveIndex(oid);
            await DB.prepare(
              "UPDATE orders SET status = 'expired', expire = NULL, code = NULL WHERE oid = ?"
            ).bind(oid).run();
            return jsonResponse({ status: 'expired', code: null, phone: order.phone, expire: null, ttl: ttlSec, ...reusePayload(order, reuseModeOverride) });
          }
          await releaseOrderPhone(order, oid);
          await DB.prepare(
            "UPDATE orders SET status = 'expired', phone = NULL, expire = NULL WHERE oid = ?"
          ).bind(oid).run();
          return jsonResponse({ status: 'expired', code: null, phone: null, expire: null, ttl: ttlSec, ...reusePayload(order, reuseModeOverride) });
        }

        // 【请求优化】非 active 状态直接返回完整订单信息（原来前端要再单独请求一次 status）
        if (order.status !== 'active') {
          const safePhone = (isValidPhoneNumber(order.phone) && !isDemoPhone(order.phone)) ? order.phone : null;
          return jsonResponse({ ...publicOrder(order), phone: safePhone, ttl: ttlSec, ...reusePayload(order, reuseModeOverride) });
        }

        if (!order.phone) return jsonResponse({ error: '订单不存在' }, 404);

        const orderSid = resolveOrderSid(order).sid;
        if (!orderSid) return sidMissingResponse();
        const tokenStr = await getValidToken();
        const smsResp = await fetchWithTimeout(`https://${HAOZHU.server}/sms/?api=getMessage&token=${tokenStr}&sid=${orderSid}&phone=${order.phone}`);
        let smsData;
        try {
          smsData = await smsResp.json();
        } catch (e) {
          return jsonResponse({
            code: null, status: 'active',
            phone: order.phone, expire: order.expire, ttl: ttlSec,
            smsError: '接码平台返回了非 JSON 内容（HTTP ' + smsResp.status + '）',
            debug: platformDebug({ action: 'getMessage', httpStatus: smsResp.status, parseError: String(e.message || e) }),
            ...reusePayload(order, reuseModeOverride)
          });
        }

        if (smsData.code == 0) {
          const raw = smsData.sms || smsData.Sms || smsData.message || smsData.code_text || '';
          if (raw) {
            const match = raw.match(/(?<!\d)(\d{4,6})(?!\d)/);
            if (match) {
              // 记录接码成功次数，并锁定该号码供后续复用
              const nextCount = reuse.recvCount + 1;
              const nextFilters = Object.assign({}, order.filters, {
                recvCount: nextCount,
                reusePhone: order.phone
              });
              await DB.batch([
                DB.prepare("UPDATE orders SET code = ?, status = 'done', done_time = ?, filters_json = ? WHERE oid = ?")
                  .bind(match[1], Date.now(), JSON.stringify(nextFilters), oid),
                DB.prepare('DELETE FROM active_orders WHERE oid = ?').bind(oid)
              ]);
              await addLog(order.phone, oid, 'sms_received');
              const maxReached = nextCount >= reuse.maxRecv;
              return jsonResponse({
                code: match[1], status: 'done',
                phone: order.phone, expire: null, ttl: ttlSec,
                maxRecv: reuse.maxRecv,
                recvCount: nextCount,
                remaining: Math.max(0, reuse.maxRecv - nextCount),
                multi: reuse.multi,
                mode: reuse.mode,
                canContinue: reuse.multi && nextCount < reuse.maxRecv,
                reusePhone: reuse.multi ? order.phone : '',
                allDone: maxReached
              });
            }
          }
        }
        // 【改动】平台没给验证码时，把平台原始返回一并带回，便于排查（仅在非成功码时携带）
        const smsDebugPayload = (smsData && smsData.code != 0)
          ? { smsDebug: platformDebug({ action: 'getMessage', platformCode: smsData.code, platformMsg: smsData.msg || '', raw: smsData }) }
          : {};
        return jsonResponse({ code: null, status: 'active', phone: order.phone, expire: order.expire, ttl: ttlSec, ...reusePayload(order, reuseModeOverride), ...smsDebugPayload });
      }

      case 'setPhone': {
        const phone = url.searchParams.get('phone');
        if (!phone) return jsonResponse({ error: '缺少 phone 参数' }, 400);
        const order = {
          phone,
          expire: 0,
          status: 'pending',
          code: null,
          fromPool: false,
          createdAt: Date.now()
        };
        await saveOrder(oid, order);
        return jsonResponse({ success: true });
      }

      default:
        return jsonResponse({ error: '未知操作' }, 400);
    }

  } catch (e) {
    return new Response(JSON.stringify({ error: 'Worker 内部异常: ' + e.message }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store'
      }
    });
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
    }
  });
}