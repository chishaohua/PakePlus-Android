/* Supabase 同步链路联通测试（Node.js 原生 fetch，无第三方依赖）
 * 模拟 storage-adapter.js 的 writeAll / readAll：
 *   writeAll -> POST  /rest/v1/bonny_2026?on_conflict=id  (Prefer: resolution=merge-duplicates)
 *   readAll  -> GET   /rest/v1/bonny_2026?select=data&id=eq.<TEST_ID>
 * 测试数据写在 id=999999，避开工作台真实数据所在的 id=1，不影响业务数据。
 * 配置从同目录 supabase.config.json 读取；该文件为占位符时需填入真实值再运行。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join(__dirname, 'supabase.config.json');
const TABLE = 'bonny_2026';
const TEST_ID = 999999;

function readConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!cfg.url || !cfg.publishableKey) throw new Error('配置项 url / publishableKey 不完整');
    return cfg;
  } catch (e) {
    console.error('[配置] 读取失败：' + e.message);
    process.exit(1);
  }
}

function isPlaceholder(cfg) {
  return /YOUR_PROJECT_REF|XXXXXXXX/.test(cfg.url) || /XXXXXXXX/.test(cfg.publishableKey);
}

function headers(cfg, extra) {
  const h = {
    'apikey': cfg.publishableKey,
    'Authorization': 'Bearer ' + cfg.publishableKey,
    'Content-Type': 'application/json'
  };
  if (extra) Object.keys(extra).forEach(k => { h[k] = extra[k]; });
  return h;
}

function restUrl(cfg, query) {
  return cfg.url.replace(/\/+$/, '') + '/rest/v1/' + TABLE + (query || '');
}

function analyzeError(err, res, bodyText) {
  console.log('\n[诊断]');
  if (res) {
    const code = res.status;
    if (code === 401 || code === 403) {
      console.log('  HTTP ' + code + '：认证未通过或 RLS 拦截。');
      console.log('  修复：确认使用 Publishable key（sb_publishable_...），且 bonny_2026 已按 supabase_setup.sql');
      console.log('        启用 RLS 并为 anon 角色建立 FOR ALL ... USING(true) WITH CHECK(true) 策略。');
    } else if (code === 404) {
      console.log('  HTTP 404：表不存在或项目 URL 错误。');
      console.log('  修复：确认 supabase_setup.sql 已在正确项目执行，且 url 为 https://<项目ref>.supabase.co。');
    } else if (code === 400) {
      console.log('  HTTP 400：请求格式或列名错误。');
      console.log('  服务端返回：' + String(bodyText).slice(0, 500));
      console.log('  修复：确认表结构为 id int primary key, data jsonb。');
    } else {
      console.log('  HTTP ' + code + '：' + String(bodyText).slice(0, 500));
    }
  } else if (err && /ENOTFOUND|EAI_AGAIN|fetch failed|ECONNREFUSED/.test(String(err.message || err))) {
    console.log('  网络层失败：域名无法解析或连接被拒。');
    console.log('  修复：若仍为占位符 URL，请把 supabase.config.json 的 url 换成真实 Project URL。');
  } else {
    console.log('  ' + (err && err.message ? err.message : String(err)));
  }
}

async function main() {
  const cfg = readConfig();
  console.log('=== Supabase 同步链路联通测试 ===');
  console.log('目标表   : ' + TABLE);
  console.log('Project  : ' + (cfg.url || '').replace(/^https?:\/\//, '').slice(0, 60));
  console.log('Key 前缀 : ' + String(cfg.publishableKey).slice(0, 16) + '...');
  console.log('测试 ID  : ' + TEST_ID + '（与业务 id=1 隔离）');
  if (isPlaceholder(cfg)) {
    console.log('\n[提示] 配置文件仍为占位符，请填入真实 Project URL 与 Publishable key 后重跑。');
    console.log('       本次仍会发起请求以展示真实错误链路。');
  }

  const payload = {
    _sync_test: true,
    ts: new Date().toISOString(),
    sample: { groups: ['测试小组'], note: 'storage-adapter 联通测试' }
  };

  // ---------- 步骤 1：模拟 writeAll ----------
  console.log('\n[1/3] 写入测试数据（模拟 writeAll / upsert）...');
  let res, bodyText = '';
  try {
    res = await fetch(restUrl(cfg, '?on_conflict=id'), {
      method: 'POST',
      headers: headers(cfg, { 'Prefer': 'resolution=merge-duplicates,return=representation' }),
      body: JSON.stringify({ id: TEST_ID, data: payload })
    });
    bodyText = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    console.log('  写入成功，HTTP ' + res.status);
    console.log('  返回摘要：' + bodyText.slice(0, 300));
  } catch (e) {
    console.log('  写入失败：' + e.message);
    analyzeError(e, res, bodyText);
    process.exit(1);
  }

  // ---------- 步骤 2：模拟 readAll ----------
  console.log('\n[2/3] 回读测试数据（模拟 readAll）...');
  let res2, body2 = '';
  let remote = null;
  try {
    res2 = await fetch(restUrl(cfg, '?select=data&id=eq.' + TEST_ID), {
      method: 'GET',
      headers: headers(cfg)
    });
    body2 = await res2.text();
    if (!res2.ok) throw new Error('HTTP ' + res2.status);
    const arr = JSON.parse(body2);
    remote = Array.isArray(arr) && arr[0] ? arr[0].data : null;
    console.log('  回读成功，HTTP ' + res2.status + '，记录数：' + (Array.isArray(arr) ? arr.length : '非数组'));
  } catch (e) {
    console.log('  回读失败：' + e.message);
    analyzeError(e, res2, body2);
    process.exit(1);
  }

  // ---------- 步骤 3：一致性校验 ----------
  console.log('\n[3/3] 校验写入与回读是否一致...');
  console.log('  写入值：' + JSON.stringify(payload));
  console.log('  回读值：' + JSON.stringify(remote));
  // jsonb 不保留键顺序，必须用语义深比较，不能用 JSON.stringify 直接比对
  function deepEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== typeof b) return false;
    if (typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      return a.every((v, i) => deepEqual(v, b[i]));
    }
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  const ok = remote !== null && deepEqual(payload, remote);
  if (ok) {
    console.log('\n✅ 联通测试通过：写入与回读内容一致（语义深比较，忽略 jsonb 键顺序），Supabase 同步链路可用。');
  } else {
    console.log('\n❌ 数据不一致：回读内容与写入内容不符（请检查 RLS 策略、触发器或 JSONB 转换）。');
    process.exit(1);
  }
}

main().catch(e => { console.error('未预期错误：', e); process.exit(1); });
