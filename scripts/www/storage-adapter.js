/* 存储适配层：本地优先（localStorage 镜像 + 离线队列）+ Supabase 同步。
 * 对外接口签名不变；同步端按年度分表 bonny_${year}（列：id int primary key, data jsonb）。
 *
 * 需人工确认：
 *  1) Supabase 项目 URL 与 anon key —— 通过 window.SUPABASE_URL / window.SUPABASE_ANON_KEY
 *     或 localStorage 键 bonny_supabase_url / bonny_supabase_key 配置；未配置则自动退化为纯本地模式。
 *  2) 数据库中需存在各年度表 bonny_${year}(id int primary key, data jsonb)，且允许 anon 角色的 select/insert/update。
 */
var storageAdapter = (function(){
  'use strict';

  var PREFIX = 'bonny_crm_data';
  var YEAR_KEY = 'bonny_current_year';
  var OUTBOX_KEY = 'bonny_sync_outbox';
  var SYNC_INTERVAL = 8000;

  var currentYear = null;
  var seeded = false;
  var syncing = false;
  var lastFail = false;
  var applyingRemote = false;
  var timer = null;

  /* 内联默认配置：纯本地 file:// 下无法 fetch 外部 JSON，故把 Project URL / Publishable key 固化在此。
   * 优先级：window.* > localStorage（用户手动改过的值）> DEFAULT_CONFIG。
   * 安全前提：key 为 Publishable key，安全边界由服务端 RLS 策略提供。 */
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
  /* 首次运行把内联默认配置回填到 localStorage：弹窗据此判定"已配置"不再打扰用户，
   * 用户日后在齿轮弹窗中修改过的值因 localStorage 已有值而自然优先。 */
  try{
    if(typeof window !== 'undefined'){
      if(!localStorage.getItem('bonny_supabase_url')) localStorage.setItem('bonny_supabase_url', SUPABASE_URL);
      if(!localStorage.getItem('bonny_supabase_key')) localStorage.setItem('bonny_supabase_key', SUPABASE_ANON_KEY);
    }
  }catch(e){}

  function keyFor(y){ return PREFIX + '_' + y; }
  /* 同步端命名空间随 currentYear 动态计算，switchYear 后自然指向新表 */
  function tableName(y){ return 'bonny_' + ((y === undefined || y === null) ? ensureYear() : y); }

  function isOnline(){
    try{ return navigator.onLine !== false; }catch(e){ return true; }
  }
  function remoteReady(){ return !!(SUPABASE_URL && SUPABASE_ANON_KEY); }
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

  function ensureYear(){
    if(currentYear === null){
      var saved = null;
      try{ saved = localStorage.getItem(YEAR_KEY); }catch(e){}
      var y = parseInt(saved, 10);
      if(y && !isNaN(y) && localStorage.getItem(keyFor(y)) !== null) currentYear = y;
      else currentYear = WORKBENCH_YEAR;
    }
    return currentYear;
  }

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
      o[y] = {ts:Date.now(), data:obj};  /* 整包写入：同年只保留最新快照，避免过期覆盖 */
      writeOutbox(o);
    }catch(e){}
  }

  function ensureLegacySeed(){
    if(seeded) return;
    seeded = true;
    try{
      var legacy = localStorage.getItem(PREFIX);
      if(!legacy) return;
      if(localStorage.getItem(keyFor(WORKBENCH_YEAR))) return;
      localStorage.setItem(keyFor(WORKBENCH_YEAR), legacy);
    }catch(e){ console.error('年度数据迁移失败', e); }
  }

  /* 远端下拉：仅当本地无待同步项时应用，避免覆盖未上传的本地修改 */
  function pullRemote(){
    var y = ensureYear();
    if(hasPending()) return Promise.resolve();
    return fetch(restUrl(tableName(y), '?select=data&id=eq.1'), {headers:restHeaders()})
      .then(function(res){
        if(!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function(arr){
        var remote = (Array.isArray(arr) && arr[0]) ? arr[0].data : null;
        if(remote === null || remote === undefined) return;
        var str = (typeof remote === 'string') ? remote : JSON.stringify(remote);
        var cur = null;
        try{ cur = localStorage.getItem(keyFor(y)); }catch(e){}
        if(str === cur) return;
        applyingRemote = true;
        try{
          localStorage.setItem(keyFor(y), str);
          if(typeof window !== 'undefined'){
            try{ window.dispatchEvent(new CustomEvent('bonny:remote-update', {detail:{year:y}})); }catch(e){}
          }
        }catch(e){}
        finally{ applyingRemote = false; }
      })
      .catch(function(e){ lastFail = true; });
  }

  function pushOne(y, entry){
    return fetch(restUrl(tableName(y), '?on_conflict=id'), {
      method: 'POST',
      headers: restHeaders({'Prefer':'resolution=merge-duplicates,return=minimal'}),
      body: JSON.stringify({id:1, data:entry.data})
    }).then(function(res){
      if(!res.ok) throw new Error('HTTP ' + res.status);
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
          delete latest[y];
          writeOutbox(latest);
        }).catch(function(){ lastFail = true; });
      });
    });
    return chain.then(function(){ return pullRemote(); })
      .then(function(){ if(!hasPending()) lastFail = false; })
      .catch(function(){ lastFail = true; })
      .then(function(){
        syncing = false;
        /* 同步期间产生的新写入立即补同步，避免等到下个轮询周期 */
        var nowYears = Object.keys(readOutbox());
        var added = nowYears.some(function(y){ return years.indexOf(y) === -1; });
        if(added && isOnline() && remoteReady()) syncNow();
      }, function(){ syncing = false; });
  }

  function startAutoSync(){
    if(timer !== null || typeof window === 'undefined') return;
    timer = setInterval(function(){ if(isOnline() && remoteReady() && !syncing) syncNow(); }, SYNC_INTERVAL);
    try{ window.addEventListener('online', function(){ syncNow(); }); }catch(e){}
  }
  startAutoSync();

  function readAll(){
    ensureYear();
    ensureLegacySeed();
    try{ return localStorage.getItem(keyFor(currentYear)); }catch(e){ return null; }
  }

  function writeAll(data){
    var y = ensureYear();
    var raw;
    try{ raw = JSON.stringify(data); }catch(e){ return; }
    try{ localStorage.setItem(keyFor(y), raw); }catch(e){}
    enqueue(y, data);                    /* 先入本地队列，保证断网不丢 */
    if(isOnline() && remoteReady()) syncNow();
  }

  function patch(partial){
    if(!partial || typeof partial !== 'object' || Array.isArray(partial)) return;
    var raw = readAll();
    var cur = {};
    if(raw){ try{ cur = JSON.parse(raw) || {}; }catch(e){ cur = {}; } }
    if(typeof cur !== 'object' || Array.isArray(cur)) cur = {};
    Object.keys(partial).forEach(function(k){ cur[k] = partial[k]; });
    writeAll(cur);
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
    /* 命名空间随 currentYear 切换；把新年本地镜像补入队列，确保落到 bonny_${y} */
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

  return {
    readAll: readAll, writeAll: writeAll, patch: patch, flush: flush,
    switchYear: switchYear, listYears: listYears, getYear: getYear, status: status
  };
})();
