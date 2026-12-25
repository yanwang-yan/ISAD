(function(){
  'use strict';
  var CF = {};
  CF.esc = function(s){ return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); };
  CF.$ = function(id){ return document.getElementById(id); };
  CF.token = function(kind){ return sessionStorage.getItem('cf_' + kind + '_token') || ''; };
  CF.setToken = function(kind, t){ sessionStorage.setItem('cf_' + kind + '_token', t); };
  CF.clearTokens = function(){ sessionStorage.removeItem('cf_teacher_token'); sessionStorage.removeItem('cf_student_token'); };
  CF.api = function(path, opts){
    opts = opts || {};
    var headers = {'Content-Type':'application/json'};
    if(opts.teacher !== false && CF.token('teacher')) headers['x-teacher-token'] = CF.token('teacher');
    if(opts.student !== false && CF.token('student')) headers['x-student-token'] = CF.token('student');
    if(opts.token) headers['x-teacher-token'] = opts.token;
    return fetch(path, {method:opts.method||'GET', headers:headers, body:opts.body?JSON.stringify(opts.body):undefined})
      .then(function(r){ return r.json().then(function(j){ return {status:r.status, data:j}; }); });
  };
  CF.toast = function(msg){
    var t = document.createElement('div'); t.className='toast'; t.textContent=msg;
    document.body.appendChild(t);
    setTimeout(function(){ t.remove(); }, 3200);
  };
  CF.setConn = function(ok, text){
    var el = CF.$('connPill'); if(!el) return;
    el.className = 'pill ' + (ok?'ok':'bad');
    el.textContent = text || (ok?'已连接局域网服务器':'连接异常');
  };
  CF.guardTeacher = function(){
    if(!CF.token('teacher')){ location.replace('index.html?need=teacher'); return false; }
    return true;
  };
  CF.guardStudent = function(){
    if(!CF.token('student')){ location.replace('index.html?need=student'); return false; }
    return true;
  };
  CF.download = function(filename, content, mime){
    var blob = new Blob([content], {type: mime || 'text/plain;charset=utf-8'});
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1000);
  };
  /* 2 秒轮询 + 全局 seq 游标去重 + 连续失败降级 + 窗口重新可见补拉
   * opts.teacher / opts.student：同步请求是否携带对应令牌（用于签到/签退视图：教师看已签名单，学生看本人是否已签） */
  CF.startPoll = function(onTick, opts){
    opts = opts || {};
    var lastSeq = 0, failCount = 0, timer = null;
    function tick(){
      return CF.api('/api/sync?since=' + lastSeq, {teacher: !!opts.teacher, student: !!opts.student}).then(function(res){
        var d = res.data;
        if(!d.ok) throw new Error('sync failed');
        failCount = 0;
        CF.setConn(true, '已连接 · seq ' + lastSeq + '→' + d.maxSeq);
        if(typeof d.maxSeq === 'number') lastSeq = Math.max(lastSeq, d.maxSeq);
        onTick(d, lastSeq);
      }).catch(function(){
        failCount++;
        if(failCount >= 3) CF.setConn(false, '连续失败 ' + failCount + ' 次，已降频；恢复后自动补拉');
      });
    }
    timer = setInterval(tick, 2000);
    document.addEventListener('visibilitychange', function(){
      if(!document.hidden){ lastSeq = 0; tick(); } // 可见时补拉一次
    });
    tick();
    return { refresh: function(){ lastSeq = 0; return tick(); }, stop: function(){ clearInterval(timer); } };
  };
  window.CF = CF;
})();
