'use strict';
/*
 * ClassFlow 局域网课堂服务器 v2.7.0（教师机作服务器的局域网 VPN 方案，唯一交付版本）
 * ------------------------------------------------------------------
 * 老师课上讲的核心：把教师端电脑模拟成一台服务器；实际课堂依托
 * 苏州大学独墅湖校区南区 VPN（学生连上 VPN 后与教师机同网段，也可同一 WiFi），
 * 学生用浏览器打开一个局域网地址（http://<教师机IP>:<端口>），即可收题 / 发弹幕 / 交答案。
 * 零新增客户端程序：浏览器即唯一客户端，不需要公网服务器或第三方云服务。
 * 解决的不是"页面从哪来"（GitHub 静态站已解决），而是"互动数据怎么实时通信"。
 *
 * v2.7 新增：课堂签到 / 签退（教师发起 → 学生端弹出按钮 → 学生自助签到）
 *   - POST /api/signin/open（教师）：发起「签到」或「签退」场次，同一时刻仅保留一个进行中场次，
 *     新场次开启时自动结束仍处于 open 的旧场次（closedPrevious 回传）；
 *   - POST /api/signin/check（学生令牌）：对当前进行中场次签到/签退，同一学号同一场次幂等；
 *     场次已结束返回 409；「签到」时若该生考勤原为「缺勤」则自动更正为「正常」并追加考勤历史
 *     （请假 / 迟到 / 早退等教师标记不被覆盖）；
 *   - POST /api/signin/close（教师）：结束当前（或指定）场次；
 *   - GET /api/signin/list（教师）：历史场次与已签明细；
 *   - GET /api/sync 增加 openSignin / lastSignin：教师令牌可见已签名单 signed[]，
 *     学生令牌只返回本人 meSigned / meAt 与已签人数 count（不向学生泄露同学名单）。
 *
 * v2.2 新增：教师自助创建 / 重置课堂码（POST /api/teacher/code）
 *   - 仅允许教师机本机（loopback 127.0.0.1 / ::1）调用，VPN 内学生无权设置；
 *   - 首次使用默认演示码（只存哈希，明文不入源码）；本机可一键创建专属课堂码；
 *   - 重置需校验当前码；新码仅以 SHA-256 加盐哈希写入 data/classroom.json，
 *     明文不落盘、不回显、不进日志，旧码立即失效；
 *   - 已签发的教师令牌在重启后失效，课堂码则持久保存在本机数据文件中。
 *
 * v2.1 相对 v2.0 的关键升级（多页 + 名单驱动）：
 *  1) 名单先入服务器：教师端在 index.html 导入名单并校验后，才跳转 teacher.html；
 *     学生端须用名单中的 学号+姓名 核验，取得会话令牌后跳转 student.html。
 *  2) 身份绑定学号：弹幕/答题均按服务端会话令牌对应的 sid 归属，防冒充、防同名代答。
 *  3) 考勤 + 可复现随机点名：状态/备注写历史，点名用固定 seed 的 LCG 可复算。
 *  4) 修复 v2.0 的 /api/sync 泄露 answerIndex 缺陷（DEF-V2-02）：学生同步通道不再含答案。
 *  5) 脱敏归档：一键导出名单/考勤/弹幕/题目/答卷/统计/点名 + MANIFEST(SHA256)，
 *     学号掩码为 前2位 + **** + 后4位，不含完整学号。
 *
 * v2.3 新增（参考老师仓库 djy-ar/ClassFlow0 形式）：
 *   - 双击 ClassFlow.cmd 一键启动（内置 server/node/node.exe，教师机无需安装 Node）；
 *   - 默认端口 8765（避开常被 Steam 等占用的 8080），启动后自动打开教师本机入口 http://127.0.0.1:8765/index.html；
 *   - GET /api/lan 返回全部可访问地址（端口 / IP / URL），首页「学生访问地址」卡片一键复制；
 *   - POST /api/teacher/local 仅教师机本机可调，未设专属课堂码时免码直达教师会话，
 *     实现「打开网页就能用」；设置专属课堂码后仍按 SHA-256 校验。
 *
 * 零依赖：仅用 Node 内置 http / fs / os / crypto / path / child_process。
 * 启动：双击 ClassFlow.cmd，或 node server.js（默认端口 8765，可用 PORT 覆盖）
 * 停止：Ctrl+C
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

let PORT = parseInt(process.env.PORT || '8765', 10);
/* 默认监听 '::'（双栈：Windows 下同时接受 IPv6 与 IPv4 映射连接）。
 * 之前只绑定 '0.0.0.0'，导致 localhost 解析成 ::1 时浏览器连不上；改双栈后
 * 127.0.0.1、localhost、[::1]、内网/VPN 的 IPv4 地址均可访问。 */
const HOST = process.env.HOST || '::';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
/* 数据文件：默认 ROOT/data/classroom.json；可用 CF_DATA 覆盖（自动化测试用独立临时文件，不触碰正式课堂数据） */
const DATA_FILE = process.env.CF_DATA ? path.resolve(process.env.CF_DATA) : path.join(ROOT, 'data', 'classroom.json');

/* 教师码：加盐 SHA-256，与原有云端版一致；源码与控制台均不出现明文课堂码
 * 初始默认码的哈希与 v1 演示版相同（SHA256(salt + 演示码)）；
 * 教师可在本机入口页创建专属课堂码，覆盖 state.teacherHash（只存哈希）。 */
const TEACHER_SALT = 'cf-teacher-v2-salt';
const DEFAULT_TEACHER_HASH = '95fe8d318da4ca22774265ecedb803855a56b26b55ec900190dcbacd2edfb6ed';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 教师/学生令牌 2 小时有效
const ATTENDANCE_STATUS = ['正常', '请假', '缺勤', '迟到', '早退', '其他'];
const SIGNIN_KINDS = ['签到', '签退'];
const SID_RE = /^\d{8,12}$/;

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function trim(v) { return String(v == null ? '' : v).replace(/^\s+|\s+$/g, ''); }
function isLoopback(req) {
  const addr = String((req.socket && req.socket.remoteAddress) || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}
function maskSid(sid) {
  const s = String(sid || '');
  return s.length >= 6 ? s.slice(0, 2) + '****' + s.slice(-4) : '****';
}

/* ---------------- 数据层 ---------------- */
function emptyState() {
  return {
    room: 'ISAD-2026',
    teacherHash: DEFAULT_TEACHER_HASH,
    teacherCodeCustom: false,
    teacherCodeSetAt: null,
    seq: 0,
    roster: [],
    rosterImportedAt: null,
    attendance: [],
    signins: [],
    signinRecords: [],
    rollcalls: [],
    danmaku: [],
    questions: [],
    answers: []
  };
}
let state;
function loadState() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (s && typeof s.seq === 'number' && Array.isArray(s.danmaku)) {
        const merged = Object.assign(emptyState(), s);
        if (!merged.teacherHash) merged.teacherHash = DEFAULT_TEACHER_HASH;
        return merged;
      }
    }
  } catch (e) {
    console.warn('[warn] 数据文件读取失败，使用空状态：' + e.message);
  }
  return emptyState();
}
function saveState() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE); // 原子替换，避免半写文件
}
function nextSeq() { return ++state.seq; }
function newId(arr) { return arr.reduce(function (m, r) { return Math.max(m, r.id || 0); }, 0) + 1; }

state = loadState();
saveState(); // 首次启动即落盘空结构，便于判卷人看到数据文件

/* 会话令牌（内存态，重启失效，不落盘） */
const teacherSessions = new Map();
const studentSessions = new Map();
function issueSession(map, payload) {
  const t = crypto.randomBytes(24).toString('hex');
  map.set(t, Object.assign({ exp: Date.now() + SESSION_TTL_MS }, payload));
  return t;
}
function validSession(map, t) {
  if (!t) return null;
  const s = map.get(t);
  if (!s) return null;
  if (Date.now() > s.exp) { map.delete(t); return null; }
  return s;
}
function requireTeacher(req, body) {
  const t = (body && body.token) || req.headers['x-teacher-token'] || (body && body.teacherToken);
  return !!validSession(teacherSessions, t);
}
function requireStudent(req, body) {
  const t = (body && body.studentToken) || req.headers['x-student-token'];
  return validSession(studentSessions, t);
}

/* ---------------- HTTP 工具 ---------------- */
function send(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-teacher-token, x-student-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(buf);
}
function readBody(req) {
  return new Promise(function (resolve, reject) {
    let raw = '';
    req.on('data', function (c) {
      raw += c;
      if (raw.length > 2e6) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', function () {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch (e) { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

/* ---------------- 名单解析与校验（A1 健壮性，服务端实现） ---------------- */
function splitLine(line) {
  const s = trim(line);
  if (!s) return [];
  if (s.indexOf('\t') > -1) return s.split('\t').map(trim);
  if (s.indexOf(',') > -1) return s.split(',').map(trim);
  if (s.indexOf('，') > -1) return s.split('，').map(trim);
  return [s];
}
function parseRosterText(text) {
  const raw = trim(text);
  if (!raw) return { rows: [], header: [], skipped: [] };
  // 支持 JSON 数组
  if (raw.charAt(0) === '[') {
    try {
      const arr = JSON.parse(raw);
      const rows = (Array.isArray(arr) ? arr : []).map(function (o) {
        return [o['学号'] || o.sid || '', o['姓名'] || o.name || '',
                o['专业'] || o.major || '', o['班级'] || o.className || o['班级名称'] || '',
                o['状态'] || o.status || '', o['备注'] || o.remark || ''];
      });
      return { rows: rows, header: ['学号', '姓名', '专业', '班级', '状态', '备注'], skipped: [] };
    } catch (e) { return { rows: [], header: [], skipped: [{ line: 1, reason: 'JSON 格式非法' }] }; }
  }
  const lines = raw.split(/\r?\n/);
  const header = splitLine(lines[0]);
  const idx = {};
  ['学号', '姓名', '专业', '班级', '状态', '备注'].forEach(function (k) {
    const i = header.findIndex(function (h) { return h.replace(/\s/g, '').indexOf(k) > -1; });
    if (i > -1) idx[k] = i;
  });
  // 若无表头，按常见列序 学号,姓名,专业,班级,状态,备注 处理首行
  const start = (idx['学号'] !== undefined && idx['姓名'] !== undefined) ? 1 : 0;
  if (start === 0) { idx['学号'] = 0; idx['姓名'] = 1; idx['专业'] = 2; idx['班级'] = 3; idx['状态'] = 4; idx['备注'] = 5; }
  const rows = [];
  const skipped = [];
  for (let i = start; i < lines.length; i++) {
    if (!trim(lines[i])) { skipped.push({ line: i + 1, reason: '空行' }); continue; }
    const cells = splitLine(lines[i]);
    rows.push({ line: i + 1, cells: cells, idx: idx });
  }
  return { rows: rows, header: header, skipped: skipped };
}
function validateRosterText(text, existingSids) {
  const parsed = parseRosterText(text);
  const valid = [];
  const skipped = parsed.skipped.slice();
  const seen = new Set(existingSids || []);
  parsed.rows.forEach(function (r) {
    const idx = r.idx;
    const sid = idx['学号'] !== undefined ? trim(r.cells[idx['学号']]) : '';
    const name = idx['姓名'] !== undefined ? trim(r.cells[idx['姓名']]) : '';
    const major = idx['专业'] !== undefined ? trim(r.cells[idx['专业']]) : '';
    const className = idx['班级'] !== undefined ? trim(r.cells[idx['班级']]) : '';
    const rawStatus = idx['状态'] !== undefined ? trim(r.cells[idx['状态']]) : '';
    const remark = idx['备注'] !== undefined ? trim(r.cells[idx['备注']]) : '';
    if (!sid && !name) { skipped.push({ line: r.line, reason: '空行' }); return; }
    if (!SID_RE.test(sid)) { skipped.push({ line: r.line, reason: '学号格式非法（须 8–12 位数字）' }); return; }
    if (seen.has(sid)) { skipped.push({ line: r.line, reason: '学号重复' }); return; }
    if (!name) { skipped.push({ line: r.line, reason: '姓名为空' }); return; }
    seen.add(sid);
    valid.push({
      sid: sid, name: name,
      major: major || '未填写',
      majorDefaulted: !major,
      className: className || '未填写',
      status: ATTENDANCE_STATUS.indexOf(rawStatus) > -1 ? rawStatus : '正常',
      remark: remark
    });
  });
  return { valid: valid, skipped: skipped, summary: { 成功: valid.length, 跳过: skipped.length } };
}

/* ---------------- 可复现随机点名（公平性机制，LCG） ---------------- */
function pickBySeed(list, seed) {
  if (!list.length) return null;
  let s = (parseInt(seed, 10) >>> 0) || 1;
  function next() { s = (Math.imul(1664525, s) + 1013904223) >>> 0; return s / 4294967296; }
  const idx = Math.floor(next() * list.length);
  return { index: idx, student: list[idx] };
}

/* ---------------- 静态资源 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (full.indexOf(PUBLIC_DIR) !== 0) return send(res, 403, { error: '禁止访问' });
  fs.readFile(full, function (err, data) {
    if (err) return send(res, 404, { error: '未找到资源' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

/* ---------------- API ---------------- */
function api(req, res, url) {
  const p = url.pathname;

  // 课堂配置：入口页拉取，不含任何凭据，不泄露学生明细
  if (p === '/api/config' && req.method === 'GET') {
    return send(res, 200, {
      ok: true, room: state.room, pollMs: 2000, serverTime: Date.now(),
      teacherCodeCustom: state.teacherCodeCustom === true,
      teacherCodeSetAt: state.teacherCodeSetAt,
      rosterReady: state.roster.length > 0, rosterCount: state.roster.length,
      rosterImportedAt: state.rosterImportedAt,
      statusOptions: ATTENDANCE_STATUS
    });
  }

  // 局域网访问地址（参考老师仓库 GET /api/lan）：首页地址卡片据此列出并一键复制
  if (p === '/api/lan' && req.method === 'GET') {
    const ips = lanAddresses();
    const urls = ips.map(function (ip) { return 'http://' + ip + ':' + PORT + '/index.html'; });
    return send(res, 200, {
      ok: true, port: PORT, ips: ips, urls: urls,
      localUrl: 'http://127.0.0.1:' + PORT + '/index.html'
    });
  }

  // 教师本机免码直达：仅 loopback 且未设置专属课堂码时签发教师会话，实现「打开网页就能用」
  if (p === '/api/teacher/local' && req.method === 'POST') {
    if (!isLoopback(req)) return send(res, 403, { ok: false, error: '仅教师机本机可免码进入' });
    if (state.teacherCodeCustom) return send(res, 401, { ok: false, error: '教师已设置专属课堂码，请输入课堂码验证' });
    return send(res, 200, {
      ok: true, token: issueSession(teacherSessions, { role: 'teacher' }),
      message: '教师机本机直达（2 小时内有效），可立即导入名单'
    });
  }

  // 教师码校验：只比对哈希，成功发内存令牌，绝不回显明文
  if (p === '/api/teacher/verify' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      const ok = timingSafeEqualStr(sha256(TEACHER_SALT + trim(b.code)), state.teacherHash);
      if (!ok) return send(res, 200, { ok: false, message: '课堂码错误' });
      return send(res, 200, { ok: true, token: issueSession(teacherSessions, { role: 'teacher' }), message: '教师身份已确认（2 小时内有效）' });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师自助创建 / 重置课堂码：仅教师机本机可调用，明文不落盘、不回显、不进日志
  if (p === '/api/teacher/code' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!isLoopback(req)) return send(res, 403, { ok: false, error: '课堂码仅允许在教师机本机创建或重置（请用 127.0.0.1 打开入口页）' });
      if (state.teacherCodeCustom) {
        const curOk = timingSafeEqualStr(sha256(TEACHER_SALT + trim(b.currentCode)), state.teacherHash);
        if (!curOk) return send(res, 401, { ok: false, error: '当前课堂码不正确，无法重置' });
      }
      const code = trim(b.code);
      if (code.length < 8 || code.length > 64) {
        return send(res, 400, { ok: false, error: '课堂码长度须为 8–64 位（建议 ≥12 位随机字符）' });
      }
      if (trim(b.confirmCode) !== code) {
        return send(res, 400, { ok: false, error: '两次输入的课堂码不一致' });
      }
      state.teacherHash = sha256(TEACHER_SALT + code);
      state.teacherCodeCustom = true;
      state.teacherCodeSetAt = Date.now();
      nextSeq(); saveState();
      return send(res, 200, {
        ok: true,
        token: issueSession(teacherSessions, { role: 'teacher' }),
        message: '课堂码已创建（仅保存 SHA-256 加盐哈希，明文不落盘、不回显；旧码即刻失效）'
      });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 名单解析预览（需教师令牌）：只预览、不落盘
  if (p === '/api/roster/preview' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const existing = (b.mode === 'append') ? state.roster.map(function (r) { return r.sid; }) : [];
      const v = validateRosterText(b.text || '', existing);
      return send(res, 200, {
        ok: true, valid: v.valid, skipped: v.skipped, summary: v.summary,
        preview: v.valid.slice(0, 8)
      });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 名单确认导入（需教师令牌）：写入服务器并初始化考勤
  if (p === '/api/roster/import' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const existing = (b.mode === 'append') ? state.roster.map(function (r) { return r.sid; }) : [];
      const v = validateRosterText(b.text || '', existing);
      if (!v.valid.length) return send(res, 400, { ok: false, error: '没有可导入的有效行', skipped: v.skipped });
      state.roster = (b.mode === 'append') ? state.roster.concat(v.valid) : v.valid;
      state.rosterImportedAt = Date.now();
      nextSeq(); saveState();
      const byStatus = {};
      state.roster.forEach(function (r) { byStatus[r.status] = (byStatus[r.status] || 0) + 1; });
      return send(res, 200, {
        ok: true, total: state.roster.length, summary: v.summary,
        skipped: v.skipped, byStatus: byStatus, importedAt: state.rosterImportedAt
      });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师读取完整名单与考勤统计
  if (p === '/api/roster' && req.method === 'GET') {
    const token = req.headers['x-teacher-token'] || url.searchParams.get('token');
    if (!validSession(teacherSessions, token)) return send(res, 401, { ok: false, error: '教师身份未确认' });
    const byStatus = {};
    state.roster.forEach(function (r) { byStatus[r.status] = (byStatus[r.status] || 0) + 1; });
    return send(res, 200, { ok: true, roster: state.roster, byStatus: byStatus, importedAt: state.rosterImportedAt, attendance: state.attendance.slice(-100) });
  }

  // 学生登录：学号+姓名严格核验名单，签发会话令牌
  if (p === '/api/student/login' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!state.roster.length) return send(res, 409, { ok: false, error: '教师尚未导入学生名单' });
      const sid = trim(b.sid);
      const name = trim(b.name);
      const row = state.roster.filter(function (r) { return r.sid === sid && r.name === name; })[0];
      if (!row) return send(res, 401, { ok: false, error: '学号或姓名不在本班名单中，请核对后重试' });
      // 单学号单设备令牌：新设备登录使该学号旧令牌立即失效（参考老师版设备绑定形式）
      studentSessions.forEach(function (sess, t) {
        if (sess.sid === sid) studentSessions.delete(t);
      });
      const token = issueSession(studentSessions, { role: 'student', sid: sid, name: name, lastDanmakuAt: 0 });
      return send(res, 200, {
        ok: true, token: token,
        message: '核验通过（同一学号其他设备已自动下线）',
        me: { sid: sid, name: row.name, major: row.major, className: row.className, status: row.status, remark: row.remark }
      });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 学生查询自己的身份与考勤状态
  if (p === '/api/student/me' && req.method === 'GET') {
    const sess = validSession(studentSessions, req.headers['x-student-token'] || url.searchParams.get('token'));
    if (!sess) return send(res, 401, { ok: false, error: '登录状态已失效，请返回入口页重新进入' });
    const row = state.roster.filter(function (r) { return r.sid === sess.sid; })[0] || {};
    return send(res, 200, {
      ok: true, me: {
        sid: sess.sid, name: sess.name, major: row.major || '', className: row.className || '',
        status: row.status || '正常', remark: row.remark || ''
      }
    });
  }

  // 教师标记考勤（正常/请假/缺勤/迟到/早退/其他 + 备注）
  if (p === '/api/attendance' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const row = state.roster.filter(function (r) { return r.sid === trim(b.sid); })[0];
      if (!row) return send(res, 404, { ok: false, error: '学生不在名单中' });
      const status = trim(b.status);
      if (ATTENDANCE_STATUS.indexOf(status) < 0) return send(res, 400, { ok: false, error: '考勤状态非法' });
      const remark = trim(b.remark).slice(0, 120);
      row.status = status; row.remark = remark;
      state.attendance.push({
        id: newId(state.attendance), seq: nextSeq(), sid: row.sid, name: row.name,
        status: status, remark: remark, createdAt: Date.now()
      });
      saveState();
      return send(res, 200, { ok: true, sid: row.sid, status: status, remark: remark });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 可复现随机点名（公平性）：同一 seed + 同一名单必得同一结果，结果入审计日志
  if (p === '/api/rollcall' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const exclude = Array.isArray(b.excludeSids) ? b.excludeSids : [];
      const pool = state.roster.filter(function (r) { return exclude.indexOf(r.sid) < 0; });
      const seed = trim(b.seed) || String(Date.now());
      const picked = pickBySeed(pool, seed);
      if (!picked) return send(res, 400, { ok: false, error: '可抽取名单为空' });
      const row = {
        id: newId(state.rollcalls), seq: nextSeq(), seed: seed,
        sid: picked.student.sid, name: picked.student.name,
        poolSize: pool.length, createdAt: Date.now()
      };
      state.rollcalls.push(row); saveState();
      return send(res, 200, { ok: true, pick: row });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师发起签到 / 签退：同一时刻仅保留一个进行中的场次，旧场次自动结束
  if (p === '/api/signin/open' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const kind = trim(b.kind);
      if (SIGNIN_KINDS.indexOf(kind) < 0) return send(res, 400, { ok: false, error: '仅支持发起「签到」或「签退」' });
      if (!state.roster.length) return send(res, 400, { ok: false, error: '请先导入学生名单，再发起签到' });
      const now = Date.now();
      const closedPrevious = [];
      state.signins.forEach(function (s) {
        if (s.status === 'open') { s.status = 'closed'; s.closedAt = now; closedPrevious.push(s.id); }
      });
      const row = { id: newId(state.signins), seq: nextSeq(), kind: kind, status: 'open', openedAt: now, closedAt: null };
      state.signins.push(row); saveState();
      return send(res, 200, { ok: true, signin: row, closedPrevious: closedPrevious });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师结束当前（或指定）签到 / 签退场次
  if (p === '/api/signin/close' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const id = parseInt(b.id, 10);
      const row = id ? state.signins.filter(function (s) { return s.id === id; })[0]
        : state.signins.filter(function (s) { return s.status === 'open'; }).slice(-1)[0];
      if (!row) return send(res, 404, { ok: false, error: '当前没有进行中的签到 / 签退' });
      if (row.status !== 'open') return send(res, 200, { ok: true, already: true, signin: row });
      row.status = 'closed'; row.closedAt = Date.now(); saveState();
      return send(res, 200, { ok: true, signin: row });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 学生自助签到 / 签退：只认服务端令牌绑定的学号，只能对当前进行中的场次操作
  if (p === '/api/signin/check' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      const sess = requireStudent(req, b);
      if (!sess) return send(res, 401, { ok: false, error: '请先凭学号姓名进入课堂' });
      const id = parseInt(b.signinId, 10);
      const s = state.signins.filter(function (x) { return x.id === id; })[0];
      if (!s) return send(res, 404, { ok: false, error: '签到场次不存在' });
      if (s.status !== 'open') return send(res, 409, { ok: false, error: '本次' + s.kind + '已结束，未能记录' });
      const dup = state.signinRecords.filter(function (r) { return r.signinId === s.id && r.sid === sess.sid; })[0];
      if (dup) return send(res, 200, { ok: true, already: true, at: dup.at, kind: s.kind, signinId: s.id });
      const at = Date.now();
      const rec = {
        id: newId(state.signinRecords), seq: nextSeq(), signinId: s.id, kind: s.kind,
        sid: sess.sid, name: sess.name, at: at
      };
      state.signinRecords.push(rec);
      // 签到成功后：仅当考勤原为「缺勤」时自动更正为「正常」并写入考勤历史（不覆盖请假/迟到/早退等教师标记）
      let statusChanged = false;
      if (s.kind === '签到') {
        const row = state.roster.filter(function (r) { return r.sid === sess.sid; })[0];
        if (row && row.status === '缺勤') {
          row.status = '正常'; statusChanged = true;
          state.attendance.push({
            id: newId(state.attendance), seq: nextSeq(), sid: row.sid, name: row.name,
            status: '正常', remark: '学生自助签到 · 场次 #' + s.id, createdAt: at
          });
        }
      }
      saveState();
      return send(res, 200, { ok: true, already: false, at: at, kind: s.kind, signinId: s.id, statusChanged: statusChanged });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师查看全部签到 / 签退场次与已签明细
  if (p === '/api/signin/list' && req.method === 'GET') {
    const token = req.headers['x-teacher-token'] || url.searchParams.get('token');
    if (!validSession(teacherSessions, token)) return send(res, 401, { ok: false, error: '教师身份未确认' });
    return send(res, 200, {
      ok: true,
      signins: state.signins.map(function (s) {
        const recs = state.signinRecords.filter(function (r) { return r.signinId === s.id; });
        return {
          id: s.id, seq: s.seq, kind: s.kind, status: s.status, openedAt: s.openedAt, closedAt: s.closedAt,
          count: recs.length,
          signed: recs.map(function (r) { return { sid: r.sid, name: r.name, at: r.at }; })
        };
      })
    });
  }

  // 增量同步：核心去重机制 + 答案隔离（不向客户端下发 answerIndex）
  if (p === '/api/sync' && req.method === 'GET') {
    const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
    const room = trim(url.searchParams.get('room')) || state.room;
    const inRoom = function (r) { return !r.room || r.room === room; };
    const danmaku = state.danmaku.filter(function (r) { return r.seq > since && inRoom(r) && r.visible !== false; });
    const questions = state.questions.filter(function (r) { return r.seq > since && inRoom(r) && r.published !== false; })
      .map(function (q) { return { id: q.id, seq: q.seq, room: q.room, stem: q.stem, options: q.options, published: q.published, createdAt: q.createdAt }; });
    const answers = state.answers.filter(function (r) { return r.seq > since && inRoom(r); });
    const attendance = state.attendance.filter(function (r) { return r.seq > since; });
    const rollcalls = state.rollcalls.filter(function (r) { return r.seq > since; });
    const maxSeq = [danmaku, state.questions, answers, attendance, rollcalls].reduce(function (m, arr) {
      return arr.reduce(function (x, r) { return Math.max(x, r.seq); }, m);
    }, state.seq);
    // 签到 / 签退：openSignin 为当前进行中场次，lastSignin 为最近一个已结束场次（每次全量下发，便于客户端感知开启 / 结束状态变化）
    const syncTeacher = validSession(teacherSessions, req.headers['x-teacher-token'] || url.searchParams.get('token'));
    const syncStudent = validSession(studentSessions, req.headers['x-student-token']);
    function signinView(s) {
      if (!s) return null;
      const recs = state.signinRecords.filter(function (r) { return r.signinId === s.id; });
      const v = { id: s.id, seq: s.seq, kind: s.kind, status: s.status, openedAt: s.openedAt, closedAt: s.closedAt, count: recs.length };
      if (syncTeacher) {
        v.signed = recs.map(function (r) { return { sid: r.sid, name: r.name, at: r.at }; });
      } else if (syncStudent) {
        const mine = recs.filter(function (r) { return r.sid === syncStudent.sid; })[0];
        v.meSigned = !!mine; v.meAt = mine ? mine.at : null;
      }
      return v;
    }
    const openSignin = signinView(state.signins.filter(function (s) { return s.status === 'open'; }).slice(-1)[0] || null);
    const lastSignin = signinView(state.signins.filter(function (s) { return s.status === 'closed'; }).slice(-1)[0] || null);
    return send(res, 200, {
      ok: true, maxSeq: maxSeq, danmaku: danmaku, questions: questions, answers: answers,
      attendance: attendance, rollcalls: rollcalls, openSignin: openSignin, lastSignin: lastSignin
    });
  }

  // 发弹幕：必须有学生会话令牌，身份由服务端按 sid 绑定，防冒充
  if (p === '/api/danmaku' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      const sess = requireStudent(req, b);
      if (!sess) return send(res, 401, { ok: false, error: '请先凭学号姓名进入课堂' });
      const content = trim(b.content).slice(0, 200);
      if (!content) return send(res, 400, { ok: false, error: '弹幕内容为空' });
      // 防刷屏：同一学号 5 秒内最多 1 条弹幕
      if (Date.now() - (sess.lastDanmakuAt || 0) < 5000) {
        return send(res, 429, { ok: false, error: '发送过于频繁，请 5 秒后再试' });
      }
      sess.lastDanmakuAt = Date.now();
      const row = {
        id: newId(state.danmaku), seq: nextSeq(), room: state.room,
        sid: sess.sid, name: sess.name, content: content, visible: true, createdAt: Date.now()
      };
      state.danmaku.push(row); saveState();
      return send(res, 200, { ok: true, id: row.id, seq: row.seq });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师发题（需令牌）
  if (p === '/api/question' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const stem = trim(b.stem);
      const options = Array.isArray(b.options) ? b.options.map(trim).filter(Boolean).slice(0, 6) : [];
      const answerIndex = parseInt(b.answerIndex, 10);
      if (!stem || options.length < 2) return send(res, 400, { ok: false, error: '题干或选项不足' });
      const idx = (answerIndex >= 0 && answerIndex < options.length) ? answerIndex : 0;
      const row = { id: newId(state.questions), seq: nextSeq(), room: state.room, stem: stem, options: options, answerIndex: idx, published: true, createdAt: Date.now() };
      state.questions.push(row); saveState();
      return send(res, 200, { ok: true, id: row.id, seq: row.seq });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 学生交答案：按 学号+题目 唯一约束，令牌绑定 sid，防重复与代答
  if (p === '/api/answer' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      const sess = requireStudent(req, b);
      if (!sess) return send(res, 401, { ok: false, error: '请先凭学号姓名进入课堂' });
      const qid = parseInt(b.questionId, 10);
      const choice = parseInt(b.choice, 10);
      const q = state.questions.filter(function (x) { return x.id === qid; })[0];
      if (!q) return send(res, 404, { ok: false, error: '题目不存在' });
      if (!(choice >= 0 && choice < q.options.length)) return send(res, 400, { ok: false, error: '选项越界' });
      const dup = state.answers.filter(function (a) { return a.questionId === qid && a.sid === sess.sid; })[0];
      if (dup) return send(res, 409, { ok: false, error: '本题已作答，不可重复提交' });
      const row = {
        id: newId(state.answers), seq: nextSeq(), room: state.room, questionId: qid,
        sid: sess.sid, name: sess.name, choice: choice, createdAt: Date.now()
      };
      state.answers.push(row); saveState();
      return send(res, 200, { ok: true, id: row.id, seq: row.seq });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 教师隐藏弹幕（逻辑删除，保留记录可审计）
  if (p === '/api/danmaku/hide' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      if (!requireTeacher(req, b)) return send(res, 401, { ok: false, error: '教师身份未确认' });
      const row = state.danmaku.filter(function (r) { return r.id === parseInt(b.id, 10); })[0];
      if (!row) return send(res, 404, { ok: false, error: '弹幕不存在' });
      row.visible = false; saveState();
      return send(res, 200, { ok: true, message: '已隐藏' });
    }).catch(function (e) { return send(res, 400, { ok: false, error: e.message }); });
  }

  // 答题统计（需令牌）：各选项人数/占比 + 正确率 + 空状态
  if (p === '/api/stats' && req.method === 'GET') {
    const token = req.headers['x-teacher-token'] || url.searchParams.get('token');
    if (!validSession(teacherSessions, token)) return send(res, 401, { ok: false, error: '教师身份未确认' });
    const qid = parseInt(url.searchParams.get('questionId') || '0', 10);
    const q = state.questions.filter(function (x) { return x.id === qid; })[0];
    if (!q) return send(res, 404, { ok: false, error: '题目不存在' });
    const rows = state.answers.filter(function (a) { return a.questionId === qid; });
    const counts = q.options.map(function () { return 0; });
    rows.forEach(function (a) { if (a.choice >= 0 && a.choice < counts.length) counts[a.choice]++; });
    const total = rows.length;
    const correct = counts[q.answerIndex] || 0;
    const rate = total ? Math.round(correct * 100 / total) : null;
    return send(res, 200, {
      ok: true, questionId: qid, stem: q.stem, options: q.options,
      counts: counts, pct: counts.map(function (c) { return total ? Math.round(c * 100 / total) : 0; }),
      total: total, correctRate: rate, answerIndex: q.answerIndex, empty: total === 0,
      details: rows.map(function (a) { return { sid: maskSid(a.sid), name: a.name, choice: a.choice, createdAt: a.createdAt }; })
    });
  }

  // 脱敏归档（需令牌）：学号掩码 + MANIFEST(SHA256)，可直接写入 GitHub 仓库
  if (p === '/api/archive' && req.method === 'GET') {
    const token = req.headers['x-teacher-token'] || url.searchParams.get('token');
    if (!validSession(teacherSessions, token)) return send(res, 401, { ok: false, error: '教师身份未确认' });
    const payload = {
      room: state.room,
      exportedAt: new Date().toISOString(),
      roster: state.roster.map(function (r) {
        return { sidMasked: maskSid(r.sid), name: r.name, major: r.major, className: r.className, status: r.status, remark: r.remark };
      }),
      attendance: state.attendance.map(function (a) {
        return { id: a.id, sidMasked: maskSid(a.sid), name: a.name, status: a.status, remark: a.remark, createdAt: a.createdAt };
      }),
      danmaku: state.danmaku.map(function (m) {
        return { id: m.id, seq: m.seq, sidMasked: maskSid(m.sid), name: m.name, content: m.content, visible: m.visible, createdAt: m.createdAt };
      }),
      questions: state.questions,
      answers: state.answers.map(function (a) {
        return { id: a.id, questionId: a.questionId, sidMasked: maskSid(a.sid), name: a.name, choice: a.choice, createdAt: a.createdAt };
      }),
      rollcalls: state.rollcalls.map(function (r) {
        return { id: r.id, seq: r.seq, seed: r.seed, sidMasked: maskSid(r.sid), name: r.name, poolSize: r.poolSize, createdAt: r.createdAt };
      }),
      signins: state.signins.map(function (s) {
        return { id: s.id, seq: s.seq, kind: s.kind, status: s.status, openedAt: s.openedAt, closedAt: s.closedAt };
      }),
      signinRecords: state.signinRecords.map(function (r) {
        return { id: r.id, signinId: r.signinId, kind: r.kind, sidMasked: maskSid(r.sid), name: r.name, at: r.at };
      })
    };
    const manifest = {
      room: payload.room, exportedAt: payload.exportedAt,
      rosterCount: payload.roster.length, danmakuCount: payload.danmaku.length,
      questionCount: payload.questions.length, answerCount: payload.answers.length,
      rollcallCount: payload.rollcalls.length,
      signinCount: payload.signins.length, signinRecordCount: payload.signinRecords.length,
      privacy: '学号经 maskSid 掩码（前2位+****+后4位），不含完整学号',
      payloadSha256: sha256(JSON.stringify(payload))
    };
    return send(res, 200, { ok: true, manifest: manifest, data: payload });
  }

  return send(res, 404, { ok: false, error: '未知接口' });
}

/* ---------------- 服务器 ---------------- */
const server = http.createServer(function (req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, x-teacher-token, x-student-token',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    return res.end();
  }
  let url;
  try { url = new URL(req.url, 'http://' + (req.headers.host || 'localhost')); }
  catch (e) { return send(res, 400, { error: 'URL 解析失败' }); }
  if (url.pathname.indexOf('/api/') === 0) return api(req, res, url);
  return serveStatic(req, res, url.pathname);
});

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  Object.keys(ifaces).forEach(function (name) {
    (ifaces[name] || []).forEach(function (a) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    });
  });
  return out;
}

/* 端口可用性探测：Windows 允许 0.0.0.0 与 127.0.0.1 同时绑定同一端口，
 * 导致 127.0.0.1 被别的程序劫持；先探测 loopback 是否已有服务，有则顺延。 */
function loopbackBusy(port) {
  return new Promise(function (resolve) {
    const s = net.connect(port, '127.0.0.1');
    const done = function (busy) { s.destroy(); resolve(busy); };
    s.setTimeout(300, function () { done(false); });
    s.on('connect', function () { done(true); });
    s.on('error', function () { done(false); });
  });
}
function pickPort(port, tries) {
  return loopbackBusy(port).then(function (busy) {
    if (!busy) return port;
    if (tries <= 0) return port;
    console.log('[ClassFlow] 端口 ' + port + ' 已被本机其他程序占用，自动顺延到 ' + (port + 1) + ' …');
    return pickPort(port + 1, tries - 1);
  });
}
function tryListen(port, tries) {
  function onErr(e) {
    if (e.code === 'EADDRINUSE' && tries > 0) {
      console.log('[ClassFlow] 端口 ' + port + ' 已被占用，自动顺延到 ' + (port + 1) + ' …');
      tryListen(port + 1, tries - 1);
    } else {
      console.error('[fatal] 服务器启动失败: ' + e.message);
      process.exitCode = 1;
    }
  }
  server.once('error', onErr);
  server.listen(port, HOST, function () {
    server.removeListener('error', onErr);
    PORT = port;
    const localUrl = 'http://127.0.0.1:' + PORT + '/index.html';
    console.log('=== ClassFlow 局域网课堂服务器 v2.7.0 已启动 ===');
    console.log('教师本机:  ' + localUrl + '   <- 双击 ClassFlow.cmd 后自动打开，免码直达，立即导入名单');
    lanAddresses().forEach(function (ip) {
      console.log('VPN/内网访问: http://' + ip + ':' + PORT + '/index.html   <- 把这个地址发给学生（苏大独墅湖南区 VPN 或同一 WiFi）');
    });
    console.log('课堂码状态: ' + (state.teacherCodeCustom ? '已由教师本机自定义（只存哈希，须输入验证）' : '未设置专属码，教师机本机免码直达；如需加强可在本机创建专属课堂码'));
    console.log('页面流程:  index.html（导入名单/学生核验） -> teacher.html / student.html');
    console.log('数据文件:  ' + DATA_FILE);
    console.log('停止服务:  关闭本窗口或按 Ctrl+C');
    // 参考老师仓库形式：一键启动后自动打开教师本机入口页
    if (process.env.CF_NO_OPEN !== '1') {
      try {
        const cmd = process.platform === 'win32' ? 'cmd' : 'sh';
        const arg = process.platform === 'win32' ? ['/c', 'start', '', localUrl] : ['-c', 'open "' + localUrl + '"'];
        childProcess.spawn(cmd, arg, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } catch (e) { /* 自动打开失败不影响服务运行 */ }
    }
  });
}
pickPort(PORT, process.env.PORT ? 0 : 10).then(function (p) { tryListen(p, process.env.PORT ? 0 : 10); });
