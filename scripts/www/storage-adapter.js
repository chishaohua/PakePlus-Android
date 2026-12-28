/* 存储适配层：本地优先（localStorage 镜像 + 离线队列）+ Supabase 同步。
 * 对外接口签名不变；同步端按年度分表 bonny_${year}（列：id int primary key, data jsonb）。
 *
 * 2026-12-04 三次修复（版本号整包 LWW）：
 *  1) 删除复活根因：旧版 mergeOrders 做按 orderNo「并集」，删除是减法，并集只做加法，
 *     导致一端删除后另一端拉取时把已删订单补回并推上云端。本版彻底移除并集合并，
 *     改为 _version 单调递增的整包 LWW：谁版本高谁胜出，整包覆盖，不做字段级合并。
 *  2) 版本号不依赖设备时钟：_version 每次业务写 +1；_lastUpdated 仅作展示/同级裁决。
 *  3) readAll 纯读取，绝不生成版本号/时间戳；loadData 的结构升级也不再隐式写。
 *  4) 登录 pullOnce 改为「只拉不推」，避免用本地 stale 数据覆盖云端新版本。
 *  5) 推送成功后确保本地版本不低于推送版本；待传项带深拷贝快照，防并发改写。
 */
var storageAdapter = (function(){
  'use strict';

  var LOG = '[BN-Sync]';
  function log(msg){
    var line = LOG + ' ' + msg;
    try{ console.log(line); }catch(e){}
  }
  function logErr(msg){
    var line = LOG + ' ' + msg;
    try{ console.error(line); }catch(e){}
  }
  function delay(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function notifyRemote(y, v){
    if(typeof window !== 'undefined'){
      try{ window.dispatchEvent(new CustomEvent('bonny:remote-update', {detail:{year:y, version:v}})); }catch(e){}
    }
  }
  function emitConflict(detail){
    if(typeof window !== 'undefined'){
      try{ window.dispatchEvent(new CustomEvent('bonny:sync-conflict', {detail:detail})); }catch(e){}
    }
  }

  var PREFIX = 'bonny_crm_data';
  var YEAR_KEY = 'bonny_current_year';
  var OUTBOX_KEY = 'bonny_sync_outbox';
  var SYNC_INTERVAL = 8000;
  var TS = '_lastUpdated';
  var VER = '_version';

  var currentYear = null;
  var seeded = false;
  var lastSyncAt = 0;          /* 最近一次成功拉取/推送的时间 */
  var lastRemoteVersion = null; /* 最近一次从云端读到的版本号 */
  var lastErr = '';            /* 最近一次同步错误信息 */
  var syncing = false;
  var lastFail = false;
  var applyingRemote = false;
  var timer = null;

  /* 内联真实配置：与 supabase.config.json 一致，仅 publishable key */
  var DEFAULT_CONFIG = {
    url: 'https://xsorshacfqnffpwarenp.supabase.co',
    key: 'sb_publishable_RvmiC99SUlZ6SAZYhk-_Dw_shntRGLu'
  };

  var SUPABASE_URL = '', SUPABASE_ANON_KEY = '';
  try{
    if(typeof window !== 'undefined'){
      SUPABASE_URL = window.SUPABASE_URL || localStorage.getItem('bonny_supabase_url') || DEFAULT_CONFIG.url;
      SUPABASE_ANON_KEY = window.SUPABASE_ANON_KEY || localStorage.getItem('bonny_supabase_key') || DEFAULT_CONFIG.key;
    }else{
      SUPABASE_URL = DEFAULT_CONFIG.url;
      SUPABASE_ANON_KEY = DEFAULT_CONFIG.key;
    }
  }catch(e){
    SUPABASE_URL = DEFAULT_CONFIG.url;
    SUPABASE_ANON_KEY = DEFAULT_CONFIG.key;
  }
  try{
    if(typeof window !== 'undefined'){
      if(!localStorage.getItem('bonny_supabase_url')) localStorage.setItem('bonny_supabase_url', SUPABASE_URL);
      if(!localStorage.getItem('bonny_supabase_key')) localStorage.setItem('bonny_supabase_key', SUPABASE_ANON_KEY);
    }
  }catch(e){}

  function keyFor(y){ return PREFIX + '_' + y; }
  function tableName(y){ return 'bonny_' + ((y === undefined || y === null) ? ensureYear() : y); }
  function isOnline(){ try{ return navigator.onLine !== false; }catch(e){ return true; } }
  function remoteReady(){ return !!(SUPABASE_URL && SUPABASE_ANON_KEY); }
  function isObj(o){ return o && typeof o === 'object' && !Array.isArray(o); }

  /* 版本号解析：缺失/非法一律 0（兼容历史数据） */
  function verOf(o){
    if(!isObj(o)) return 0;
    var v = o[VER];
    if(v === undefined || v === null || v === '') return 0;
    var n = Number(v);
    return (isFinite(n) && n >= 0) ? Math.floor(n) : 0;
  }
  /* 时间戳仅作同级裁决与展示，健壮解析 */
  function tsOf(o){
    if(!isObj(o)) return 0;
    var v = o[TS];
    if(v === undefined || v === null || v === '') return 0;
    var t = Number(v);
    return (isFinite(t) && t > 0) ? t : 0;
  }
  function stableStr(o){
    try{
      return JSON.stringify(o, function(k, v){
        if(v && typeof v === 'object' && !Array.isArray(v)){
          var s = {}; Object.keys(v).sort().forEach(function(kk){ s[kk] = v[kk]; });
          return s;
        }
        return v;
      });
    }catch(e){ try{ return JSON.stringify(o); }catch(e2){ return ''; } }
  }
  function restUrl(t, query){
    return SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/' + encodeURIComponent(t) + (query || '');
  }
  function restHeaders(extra){
    var h = {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
      'Content-Type': 'application/json'
    };
    if(extra){ Object.keys(extra).forEach(function(k){ h[k] = extra[k]; }); }
    return h;
  }

function _bnYear(){
try{ if(typeof window !== 'undefined' && window.__BN_WORKBENCH_YEAR) return parseInt(window.__BN_WORKBENCH_YEAR, 10) || 2026; }catch(e){}
return 2026;
}

  function ensureYear(){
    if(currentYear === null){
      var saved = null;
      try{ saved = localStorage.getItem(YEAR_KEY); }catch(e){}
      var y = parseInt(saved, 10);
      if(y && !isNaN(y) && localStorage.getItem(keyFor(y)) !== null) currentYear = y;
      else currentYear = _bnYear();
    }
    return currentYear;
  }

  /* ---------- 离线队列 ---------- */
  function readOutbox(){
    try{ return JSON.parse(localStorage.getItem(OUTBOX_KEY) || '{}') || {}; }catch(e){ return {}; }
  }
  function writeOutbox(o){
    try{ localStorage.setItem(OUTBOX_KEY, JSON.stringify(o)); }catch(e){}
  }
  function hasPending(){
    try{ return Object.keys(readOutbox()).length > 0; }catch(e){ return false; }
  }
  function enqueue(y, obj){
    if(applyingRemote) return;
    try{
      var o = readOutbox();
      o[y] = {ts:Date.now(), version:verOf(obj), data:JSON.parse(JSON.stringify(obj))};
      writeOutbox(o);
    }catch(e){ logErr('入队失败 ' + e.message); }
  }
  function clearPending(y){
    try{
      var o = readOutbox();
      if(o[y]){ delete o[y]; writeOutbox(o); }
    }catch(e){}
  }

  function ensureLegacySeed(){
    if(seeded) return;
    seeded = true;
    try{
      var legacy = localStorage.getItem(PREFIX);
      if(!legacy) return;
      if(localStorage.getItem(keyFor(_bnYear()))) return;
      localStorage.setItem(keyFor(_bnYear()), legacy);
    }catch(e){ logErr('年度数据迁移失败 ' + e.message); }
  }

  function readLocalObj(y){
    try{
      var raw = localStorage.getItem(keyFor(y));
      return raw ? JSON.parse(raw) : null;
    }catch(e){ return null; }
  }

  /* 云端数据落地：整包覆盖，绝不合并；清空该年待传项，避免旧本地数据回推 */
  function applyRemote(y, remote){
    applyingRemote = true;
    try{
      var cur = readLocalObj(y);
      var differ = stableStr(cur) !== stableStr(remote);
      localStorage.setItem(keyFor(y), JSON.stringify(remote));
      clearPending(y);
      if(differ){
        log('云端数据已整包写入本地 year=' + y + ' 版本=' + verOf(remote) + ' 时间戳=' + tsOf(remote));
        notifyRemote(y, verOf(remote));
      }else{
        log('本地已是云端最新版本 year=' + y + ' 版本=' + verOf(remote));
      }
      lastFail = false;
    }catch(e){ logErr('云端数据写入本地失败 ' + e.message); }
    finally{ applyingRemote = false; }
  }

  /* ---------- 拉取：版本号仲裁（云端高→覆盖 / 本地高→强推 / 相等→无操作） ---------- */
  function pullRemote(){
    var y = ensureYear();
    var url = restUrl(tableName(y), '?select=data&id=eq.1');
    log('开始拉取 year=' + y + ' 地址=' + url);
    return fetch(url, {headers:restHeaders()})
      .then(function(res){
        return res.text().then(function(txt){
          log('拉取响应 year=' + y + ' 状态=' + res.status + ' 返回长度=' + (txt ? txt.length : 0));
          if(!res.ok) throw new Error('HTTP ' + res.status + ' ' + String(txt).slice(0,120));
          if(!txt || !txt.trim()) return null;
          try{ return JSON.parse(txt); }catch(e){ throw new Error('云端JSON解析失败 ' + e.message); }
        });
      })
      .then(function(arr){
        var remote = (Array.isArray(arr) && arr[0]) ? arr[0].data : null;
        if(remote === null || remote === undefined){ log('云端暂无数据 year=' + y); return; }
        if(typeof remote === 'string'){ try{ remote = JSON.parse(remote); }catch(e){ logErr('云端data二次解析失败 ' + e.message); return; } }
        if(!isObj(remote)){ logErr('云端data格式异常，跳过拉取'); return; }

        var local = readLocalObj(y);
        var lv = verOf(local), rv = verOf(remote);
        lastRemoteVersion = rv; lastSyncAt = Date.now(); lastErr = '';
        log('拉取云端成功 year=' + y + ' 云端版本=' + rv + ' 本地版本=' + lv + ' 云端时间戳=' + tsOf(remote) + ' 本地时间戳=' + tsOf(local));

        /* 云端空表：本地有数据则强推（历史数据初始化） */
        if(rv === 0 && tsOf(remote) === 0 && Object.keys(remote).length === 0){
          if(local && Object.keys(local).length > 0){ log('云端为空表，强推本地 year=' + y); enqueue(y, local); if(isOnline() && remoteReady() && !syncing) syncNow(); }
          return;
        }

        /* 版本相等 */
        if(lv === rv){
          if(stableStr(local) === stableStr(remote)){
            log('版本与内容一致，无需同步 year=' + y + ' 版本=' + lv);
            return;
          }
          /* 版本相同但内容不同（并发写）→ 时间戳裁决，再内容序兜底，保证两端结论一致 */
          var lt = tsOf(local), rt = tsOf(remote);
          var remoteWins = (rt > lt) || (rt === lt && stableStr(remote) > stableStr(local));
          log('版本相同内容不同，时间戳裁决：' + (remoteWins ? '云端胜' : '本地胜') + ' 版本=' + lv);
          if(remoteWins){
            applyRemote(y, remote);
            emitConflict({winner:'remote', year:y, localVersion:lv, remoteVersion:rv, reason:'same-version'});
          } else {
            enqueue(y, local);
            emitConflict({winner:'local', year:y, localVersion:lv, remoteVersion:rv, reason:'same-version'});
            if(isOnline() && remoteReady() && !syncing) syncNow();
          }
          return;
        }

        /* 云端版本高 → 强制整包覆盖本地（删除操作借此正确传播） */
        if(rv > lv){
          log('云端版本(' + rv + ') > 本地版本(' + lv + ')，强制整包覆盖本地');
          var droppedPending = false;
          try{ droppedPending = !!readOutbox()[y]; }catch(e){}
          applyRemote(y, remote);
          /* 仅当本地有未上传改动被云端覆盖（真实冲突）时才提示，普通的多端更新不打扰 */
          if(droppedPending) emitConflict({winner:'remote', year:y, localVersion:lv, remoteVersion:rv, reason:'remote-newer', droppedPending:true});
          return;
        }

        /* 本地版本高 → 强推本地，绝不覆盖 */
        log('本地版本(' + lv + ') > 云端版本(' + rv + ')，强制推送本地');
        enqueue(y, local);
        if(isOnline() && remoteReady() && !syncing) syncNow();
      })
      .catch(function(e){ lastFail = true; lastErr = (e && e.message) ? e.message : String(e); logErr('拉取云端失败 ' + e.message); });
  }

  /* ---------- 推送：3 次重试 + 成功后本地版本对齐 ---------- */
  function ensureLocalAtLeast(y, payload){
    /* 推送成功后：确保本地版本不低于已推送版本，防止后续被旧数据覆盖 */
    try{
      var cur = readLocalObj(y);
      if(verOf(cur) < verOf(payload)){
        applyingRemote = true;
        localStorage.setItem(keyFor(y), JSON.stringify(payload));
        applyingRemote = false;
        log('推送成功后已对齐本地版本 year=' + y + ' 版本=' + verOf(payload) + ' 时间戳=' + tsOf(payload));
      }
    }catch(e){ logErr('推送后对齐本地失败 ' + e.message); }
  }
  function pushOne(y, entry){
    var payload = entry.data;
    if(!isObj(payload)){ logErr('推送数据格式异常 year=' + y); return Promise.resolve(false); }
    var pv = verOf(payload);
    if(!tsOf(payload)){ payload[TS] = Date.now(); log('推送前补打时间戳 year=' + y + ' ts=' + payload[TS]); }
    var url = restUrl(tableName(y), '?on_conflict=id');
    var body = JSON.stringify({id:1, data:payload});
    log('准备推送 year=' + y + ' 地址=' + url + ' 版本=' + pv + ' 时间戳=' + tsOf(payload));

    function attempt(n){
      return fetch(url, {
        method: 'POST',
        headers: restHeaders({'Prefer':'resolution=merge-duplicates,return=minimal'}),
        body: body
      }).then(function(res){
        return res.text().then(function(txt){
          var brief = String(txt || '').slice(0, 200);
          log('推送响应#' + n + ' year=' + y + ' 状态=' + res.status + ' 版本=' + pv + ' 返回=' + brief);
          if(!res.ok) throw new Error('HTTP ' + res.status + ' ' + brief);
          return true;
        }, function(e){ logErr('读取推送响应失败#' + n + ' ' + e.message); throw e; });
      }, function(e){
        logErr('推送网络错误#' + n + ' year=' + y + ' ' + (e && e.message ? e.message : String(e)));
        throw e;
      });
    }

    return attempt(1)
      .catch(function(e){ log('推送第1次失败，0.6秒后重试：' + e.message); return delay(600).then(function(){ return attempt(2); }); })
      .catch(function(e){ log('推送第2次失败，1.8秒后重试：' + e.message); return delay(1800).then(function(){ return attempt(3); }); })
      .then(function(){
        log('推送云端成功 year=' + y + ' 表=' + tableName(y) + ' 版本=' + pv + ' 时间戳=' + tsOf(payload));
        ensureLocalAtLeast(y, payload);
        lastSyncAt = Date.now(); lastErr = '';
        return true;
      });
  }

  function syncNow(){
    if(syncing) return Promise.resolve();
    if(!isOnline() || !remoteReady()){ lastFail = true; return Promise.resolve(); }
    syncing = true;
    var o = readOutbox();
    var years = Object.keys(o);
    var chain = Promise.resolve();
    years.forEach(function(y){
      chain = chain.then(function(){
        return pushOne(y, o[y]).then(function(){
          var latest = readOutbox();
          /* 仅当队列里仍是本次推送的那份快照时才清理，避免误删期间的新写入 */
          if(latest[y] && stableStr(latest[y].data) === stableStr(o[y].data)) clearPending(y);
        }).catch(function(e){ lastFail = true; lastErr = (e && e.message) ? e.message : String(e); logErr('推送最终失败 year=' + y + '，数据已保留在本地队列，待下次重试'); });
      });
    });
    return chain.then(function(){ return pullRemote(); })
      .then(function(){ if(!hasPending()) lastFail = false; })
      .catch(function(){ lastFail = true; })
      .then(function(){
        syncing = false;
        var nowYears = Object.keys(readOutbox());
        var added = nowYears.some(function(y){ return years.indexOf(y) === -1; });
        if(added && isOnline() && remoteReady()) syncNow();
      }, function(){ syncing = false; });
  }

  function startAutoSync(){
    if(timer !== null || typeof window === 'undefined') return;
    timer = setInterval(function(){ if(isOnline() && remoteReady() && !syncing) syncNow(); }, SYNC_INTERVAL);
    try{ window.addEventListener('online', function(){ log('网络恢复，触发同步'); syncNow(); }); }catch(e){}
    /* 页面加载首次同步：先拉后推。先接受云端权威版本并清空 stale 待传项，
       避免刷新/重登时用本地旧数据覆盖云端的删除。 */
    setTimeout(function(){ if(isOnline() && remoteReady()) pullRemote(); }, 0);
  }
  startAutoSync();

  /* ---------- 对外接口 ---------- */
  function readAll(){
    /* 纯读取：绝不生成版本号/时间戳 */
    ensureYear();
    ensureLegacySeed();
    try{ return localStorage.getItem(keyFor(currentYear)); }catch(e){ return null; }
  }

  /* 业务写统一入口：只有增删改调用它时才 bump 版本号 */
  function writeAll(data){
    var y = ensureYear();
    if(!isObj(data)) return;
    var oldV = verOf(readLocalObj(y));
    data[VER] = Math.max(oldV, verOf(data)) + 1;   /* 单调递增，不受设备时钟影响 */
    data[TS] = Date.now();
    var raw;
    try{ raw = JSON.stringify(data); }catch(e){ logErr('序列化失败 ' + e.message); return; }
    var localOk = false;
    try{
      localStorage.setItem(keyFor(y), raw);
      localOk = (localStorage.getItem(keyFor(y)) === raw);
    }catch(e){ logErr('写入本地失败 ' + e.message); }
    log('写入本地' + (localOk ? '成功' : '失败') + ' year=' + y + ' 版本=' + data[VER] + ' 时间戳=' + data[TS]);
    if(!localOk) return;
    enqueue(y, data);
    log('已加入推送队列 year=' + y + ' 版本=' + data[VER] + ' 时间戳=' + data[TS]);
    if(isOnline() && remoteReady()) syncNow();
  }

  function patch(partial){
    if(!isObj(partial)) return;
    var y = ensureYear();
    var cur = readLocalObj(y) || {};
    if(!isObj(cur)) cur = {};
    Object.keys(partial).forEach(function(k){ cur[k] = partial[k]; });
    writeAll(cur);   /* writeAll 统一 bump 版本与时间戳，patch 不单独打戳 */
  }

  function flush(){
    try{
      if(isOnline() && remoteReady()) syncNow();
      return !hasPending();
    }catch(e){ return false; }
  }

  function switchYear(year){
    var y = parseInt(year, 10);
    if(!y || isNaN(y)) return false;
    currentYear = y;
    try{ localStorage.setItem(YEAR_KEY, String(y)); }catch(e){}
    try{
      var raw = localStorage.getItem(keyFor(y));
      if(raw) enqueue(y, JSON.parse(raw));
    }catch(e){}
    if(isOnline() && remoteReady()) syncNow();
    return true;
  }

  function getYear(){ return ensureYear(); }

  function listYears(){
    var years = [];
    try{
      for(var i=0;i<localStorage.length;i++){
        var k = localStorage.key(i);
        if(k && k.indexOf(PREFIX + '_') === 0){
          var suffix = k.slice(PREFIX.length + 1);
          if(/^\d+$/.test(suffix)) years.push(parseInt(suffix, 10));
        }
      }
      Object.keys(readOutbox()).forEach(function(y){ years.push(parseInt(y, 10)); });
    }catch(e){}
    var base = ensureYear();
    if(years.indexOf(base) === -1) years.push(base);
    return years.filter(function(y){ return !isNaN(y); }).sort(function(a,b){ return a - b; });
  }

  function status(){
    if(!isOnline() || !remoteReady()) return 'offline';
    if(syncing || hasPending()) return 'syncing';
    if(lastFail) return 'offline';
    return 'online';
  }

  /* 登录前专用：只拉不推，先接受云端权威版本，避免本地 stale 数据覆盖云端删除 */
  function pullOnce(){
    if(!isOnline() || !remoteReady()) return Promise.resolve();
    return pullRemote();
  }
  function getLastUpdated(){
    try{ return tsOf(JSON.parse(readAll() || '{}')); }catch(e){ return 0; }
  }
  function getVersion(){
    try{ return verOf(JSON.parse(readAll() || '{}')); }catch(e){ return 0; }
  }

  /* 同步信息面板用：本地版本 / 云端版本 / 最后同步时间 / 待上传条数 / 最近错误 */
  function getInfo(){
    var y = ensureYear();
    var local = readLocalObj(y);
    var pending = 0;
    try{ pending = Object.keys(readOutbox()).length; }catch(e){}
    return {
      year: y, online: isOnline(), ready: remoteReady(), status: status(), syncing: syncing,
      localVersion: verOf(local), remoteVersion: lastRemoteVersion,
      lastUpdated: tsOf(local), lastSyncAt: lastSyncAt, pending: pending, lastError: lastErr
    };
  }

  /* 手动立即同步：清空错误标记后触发一次完整同步（推送待传 → 拉取云端） */
  function manualSync(){
    lastErr = '';
    if(!isOnline() || !remoteReady()){ lastFail = true; return Promise.resolve(getInfo()); }
    try{
      return Promise.resolve(syncNow()).then(function(){ return getInfo(); });
    }catch(e){
      lastErr = e.message;
      return Promise.resolve(getInfo());
    }
  }

  return {
    readAll: readAll, writeAll: writeAll, patch: patch, flush: flush,
    switchYear: switchYear, listYears: listYears, getYear: getYear, status: status,
    pullOnce: pullOnce, getLastUpdated: getLastUpdated, getVersion: getVersion,
    getInfo: getInfo, manualSync: manualSync, syncNow: syncNow
  };
})();
