'use strict';
/*
 * ClassFlow v2.3 局域网服务器自动化冒烟测试（可重复运行）
 * 运行：node tests/smoke.js
 * 说明：独立端口启动 server.js，测试结束后恢复 data/classroom.json，不污染正式课堂数据。
 * 覆盖：三页静态资源、教师码哈希、教师本机自助创建/重置课堂码（哈希落盘、明文不落盘）、
 *       名单校验/导入、学生名单核验登录、服务端身份绑定、考勤、可复现随机点名、
 *       发题/同步去重、答案隔离、防重复作答、统计、脱敏归档、课堂签到/签退（v2.7）。
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
/* 测试使用独立临时数据文件（CF_DATA），不读取也不改写正式 data/classroom.json */
const DATA_FILE = path.join(os.tmpdir(), 'classflow-smoke-' + process.pid + '.json');
const PORT = parseInt(process.env.TEST_PORT || '18788', 10);
const BASE = 'http://127.0.0.1:' + PORT;

let pass = 0, fail = 0;
function ok(id, name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + id + ' ' + name + (detail ? '  [' + detail + ']' : '')); }
  else { fail++; console.log('  FAIL  ' + id + ' ' + name + (detail ? '  [' + detail + ']' : '')); }
}
function req(method, p, body, headers) {
  return new Promise(function (resolve, reject) {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + p, {
      method: method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': Buffer.byteLength(data) } : {}, headers || {})
    }, function (res) {
      let raw = '';
      res.on('data', function (c) { raw += c; });
      res.on('end', function () {
        let j = null;
        try { j = JSON.parse(raw); } catch (e) { j = { raw: raw }; }
        resolve({ status: res.statusCode, data: j });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function startServer() {
  return new Promise(function (resolve, reject) {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT, env: Object.assign({}, process.env, { PORT: String(PORT), CF_NO_OPEN: '1', CF_DATA: DATA_FILE })
    });
    let out = '';
    const timer = setTimeout(function () { reject(new Error('服务器启动超时：' + out)); }, 8000);
    child.stdout.on('data', function (c) {
      out += c.toString();
      if (out.indexOf('已启动') > -1) { clearTimeout(timer); resolve(child); }
    });
    child.stderr.on('data', function (c) { out += c.toString(); });
    child.on('exit', function (code) { clearTimeout(timer); reject(new Error('服务器提前退出 ' + code + '：' + out)); });
  });
}

const BAD_SAMPLE = [
  '学号,姓名,专业,班级,状态,备注',
  '9900000001,甲,信息资源管理,信管1班,正常,',
  '9900000001,乙,图书馆学,图情1班,正常,重复学号示例',
  'abc12,丙,档案学,档案1班,正常,非法学号示例',
  '9900000004,丁,,信管1班,正常,专业为空示例',
  '',
  '9900000005,戊,信息资源管理,信管1班,请假,'
].join('\n');

(async function () {
  try { if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE); } catch (e) {}
  console.log('=== ClassFlow v2.2 局域网服务器冒烟测试 ===');
  let child;
  try {
    child = await startServer();
    for (const pg of ['/', '/teacher.html', '/student.html', '/assets/common.js', '/assets/common.css']) {
      const r = await req('GET', pg);
      ok('TC-L1', '静态资源可访问 ' + pg, r.status === 200 && !r.data.error, 'HTTP ' + r.status);
      break; // 仅以 TC-L1 记静态资源组，其余逐条见下
    }
    let i = 2;
    for (const pg of ['/teacher.html', '/student.html', '/assets/common.js', '/assets/common.css']) {
      const r = await req('GET', pg);
      ok('TC-L' + (i++), '静态资源可访问 ' + pg, r.status === 200 && !r.data.error, 'HTTP ' + r.status);
    }
    let r = await req('GET', '/api/config');
    ok('TC-L6', '课堂配置可读且名单初始为空', r.status === 200 && r.data.ok && r.data.room === 'ISAD-2026' && r.data.rosterReady === false);
    r = await req('POST', '/api/teacher/verify', { code: 'wrong-code' });
    ok('TC-L7', '错误课堂码被拒绝', r.data.ok === false);
    r = await req('POST', '/api/teacher/verify', { code: 'ISAD-2026-CLASS' });
    ok('TC-L8', '正确课堂码通过（SHA-256 校验）并发令牌', r.data.ok === true && typeof r.data.token === 'string');
    const tt = r.data.token;

    r = await req('POST', '/api/roster/preview', { text: BAD_SAMPLE });
    ok('TC-L9', '无教师令牌预览名单被拒', r.status === 401);
    r = await req('POST', '/api/roster/preview', { text: BAD_SAMPLE }, { 'x-teacher-token': tt });
    ok('TC-L10', '名单预览成功/跳过汇总正确', r.data.ok && r.data.summary['成功'] === 3 && r.data.summary['跳过'] === 3, JSON.stringify(r.data.summary));
    const reasons = r.data.skipped.map(function (x) { return x.reason; }).join('|');
    ok('TC-L11', '异常行给出行号与原因', reasons.indexOf('学号重复') > -1 && reasons.indexOf('学号格式非法') > -1 && reasons.indexOf('空行') > -1);
    ok('TC-L12', '空专业自动填未填写', r.data.valid.some(function (x) { return x.major === '未填写' && x.majorDefaulted === true; }));
    r = await req('POST', '/api/roster/import', { text: '' }, { 'x-teacher-token': tt });
    ok('TC-L13', '空名单导入被拒（400）', r.status === 400);
    r = await req('POST', '/api/roster/import', { text: BAD_SAMPLE }, { 'x-teacher-token': tt });
    ok('TC-L14', '名单确认导入成功', r.data.ok && r.data.total === 3);
    r = await req('GET', '/api/config');
    ok('TC-L15', '导入后名单状态更新', r.data.rosterReady === true && r.data.rosterCount === 3);

    r = await req('POST', '/api/student/login', { sid: '9900000099', name: '甲' });
    ok('TC-L16', '不在名单的学号被拒绝进入', r.status === 401);
    r = await req('POST', '/api/student/login', { sid: '9900000001', name: '张三' });
    ok('TC-L17', '学号对但姓名不符被拒绝进入', r.status === 401);
    r = await req('POST', '/api/student/login', { sid: '9900000001', name: '甲' });
    ok('TC-L18', '名单内正确学号+姓名进入课堂并签发令牌', r.data.ok && typeof r.data.token === 'string' && r.data.me.sid === '9900000001');
    const st = r.data.token;
    r = await req('GET', '/api/student/me');
    ok('TC-L19', '无学生令牌查身份被拒', r.status === 401);
    r = await req('GET', '/api/student/me', null, { 'x-student-token': st });
    ok('TC-L20', '学生令牌可查本人名单身份', r.data.ok && r.data.me.name === '甲' && r.data.me.major === '信息资源管理');

    r = await req('POST', '/api/danmaku', { content: '匿名弹幕' });
    ok('TC-L21', '无学生令牌发弹幕被拒', r.status === 401);
    r = await req('POST', '/api/danmaku', { content: '老师好', name: '冒充者' }, { 'x-student-token': st });
    ok('TC-L22', '弹幕署名由服务端令牌绑定（忽略伪造 name）', r.data.ok);
    r = await req('POST', '/api/question', { stem: '需求分析的产出？', options: ['需求规格说明书', '代码', '测试用例', '部署包'], answerIndex: 0 }, { 'x-teacher-token': tt });
    ok('TC-L23', '教师发布题目成功', r.data.ok && typeof r.data.id === 'number');
    const qid = r.data.id;
    r = await req('GET', '/api/sync?since=0');
    ok('TC-L24', '增量同步返回题目与弹幕', r.data.ok && r.data.questions.length === 1 && r.data.danmaku.length === 1);
    ok('TC-L25', '同步接口不泄露正确答案（DEF-V2-02 回归）', r.data.questions[0].answerIndex === undefined);
    const maxSeq = r.data.maxSeq;
    r = await req('GET', '/api/sync?since=' + maxSeq);
    ok('TC-L26', '游标去重：同 seq 不再重复下发', r.data.danmaku.length === 0 && r.data.questions.length === 0);
    r = await req('POST', '/api/answer', { questionId: qid, choice: 0 });
    ok('TC-L27', '无学生令牌交答案被拒', r.status === 401);
    r = await req('POST', '/api/answer', { questionId: qid, choice: 0 }, { 'x-student-token': st });
    ok('TC-L28', '学生提交答案成功', r.data.ok);
    r = await req('POST', '/api/answer', { questionId: qid, choice: 1 }, { 'x-student-token': st });
    ok('TC-L29', '同一学号重复作答被拒（409）', r.status === 409);
    r = await req('GET', '/api/stats?questionId=' + qid, null, { 'x-teacher-token': tt });
    ok('TC-L30', '统计正确率与占比正确', r.data.ok && r.data.total === 1 && r.data.correctRate === 100 && r.data.pct[0] === 100);

    r = await req('POST', '/api/danmaku/hide', { id: 1 }, { 'x-teacher-token': tt });
    ok('TC-L31', '教师隐藏弹幕成功', r.data.ok);
    r = await req('GET', '/api/sync?since=0');
    ok('TC-L32', '隐藏弹幕不再上墙', r.data.danmaku.length === 0);
    r = await req('POST', '/api/attendance', { sid: '9900000001', status: '请假', remark: '病假' }, { 'x-teacher-token': tt });
    ok('TC-L33', '教师标记考勤成功', r.data.ok && r.data.status === '请假');
    r = await req('GET', '/api/student/me', null, { 'x-student-token': st });
    ok('TC-L34', '学生端可见本人考勤状态', r.data.me.status === '请假' && r.data.me.remark === '病假');
    r = await req('POST', '/api/rollcall', { seed: '20261225' }, { 'x-teacher-token': tt });
    const first = r.data.pick && r.data.pick.sid;
    ok('TC-L35', '随机点名按种子抽取成功', r.data.ok && !!first);
    r = await req('POST', '/api/rollcall', { seed: '20261225' }, { 'x-teacher-token': tt });
    ok('TC-L36', '相同种子点名结果可复现（公平性）', r.data.pick && r.data.pick.sid === first, 'seed=20261225');

    r = await req('GET', '/api/archive', null, { 'x-teacher-token': tt });
    const archiveText = JSON.stringify(r.data);
    ok('TC-L37', '归档含 MANIFEST 与全量数据', r.data.ok && r.data.manifest && r.data.manifest.rosterCount === 3 && r.data.manifest.payloadSha256.length === 64);
    ok('TC-L38', '归档不含完整学号（脱敏核验）', archiveText.indexOf('9900000001') < 0 && archiveText.indexOf('9900000004') < 0);
    ok('TC-L39', '归档含掩码学号', archiveText.indexOf('99****0001') > -1);
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    ok('TC-L40', '过程数据落盘本地 JSON 且隐藏记录留痕', saved.seq > 0 && saved.danmaku.some(function (d) { return d.visible === false; }) && saved.rollcalls.length >= 2);

    // v2.3 一键启动与本机直达（须在创建专属课堂码之前）
    r = await req('GET', '/api/lan');
    ok('TC-L56', '/api/lan 返回端口、IP 与 index.html 地址', r.data.ok === true && r.data.port === PORT && Array.isArray(r.data.urls) && r.data.localUrl === BASE + '/index.html');
    r = await req('POST', '/api/teacher/local', {});
    ok('TC-L57', '教师机本机免码直达签发教师令牌', r.data.ok === true && typeof r.data.token === 'string');
    const localTt = r.data.token;
    r = await req('GET', '/api/roster', null, { 'x-teacher-token': localTt });
    ok('TC-L58', '本机直达令牌可用于教师接口', r.status === 200 && r.data.ok === true);
    ok('TC-L60', '一键启动脚本与内置运行时存在', fs.existsSync(path.join(ROOT, 'ClassFlow.cmd')) && fs.existsSync(path.join(ROOT, 'server', 'node', 'node.exe')) && fs.existsSync(path.join(ROOT, 'assets', 'stop-classroom.ps1')));

    /* v2.5 入口按访问来源分流：教师视图与学生视图分离，不再混排 */
    const idxHtml = String(((await req('GET', '/index.html')).data || {}).raw || '');
    const stuHtml = String(((await req('GET', '/student.html')).data || {}).raw || '');
    const teaHtml = String(((await req('GET', '/teacher.html')).data || {}).raw || '');
    ok('TC-L61', '入口页按访问来源分流（本机→教师视图 / 内网→学生视图），学生页不再暴露教师入口',
      idxHtml.indexOf('id="teacherView"') > -1 && idxHtml.indexOf('id="studentView"') > -1 && idxHtml.indexOf('isLocalHost') > -1 &&
      stuHtml.indexOf('teacher.html') < 0 && stuHtml.indexOf('开课入口') < 0 && teaHtml.indexOf('href="student.html"') < 0);

    // v2.2 教师自助创建 / 重置课堂码
    r = await req('GET', '/api/config');
    ok('TC-L41', '初始课堂码状态为默认演示码', r.data.teacherCodeCustom === false);
    r = await req('POST', '/api/teacher/code', { code: 'short', confirmCode: 'short' });
    ok('TC-L42', '过短课堂码被拒绝（400）', r.status === 400);
    r = await req('POST', '/api/teacher/code', { code: 'MyClass2026AA', confirmCode: 'MyClass2026BB' });
    ok('TC-L43', '两次输入不一致被拒绝（400）', r.status === 400);
    r = await req('POST', '/api/teacher/code', { code: 'MyClass2026AA', confirmCode: 'MyClass2026AA' });
    ok('TC-L44', '教师本机创建专属课堂码并获令牌', r.data.ok === true && typeof r.data.token === 'string');
    const customToken = r.data.token;
    r = await req('GET', '/api/config');
    ok('TC-L45', '创建后配置标记为自定义课堂码', r.data.teacherCodeCustom === true && typeof r.data.teacherCodeSetAt === 'number');
    r = await req('POST', '/api/teacher/verify', { code: 'ISAD-2026-CLASS' });
    ok('TC-L46', '旧默认课堂码立即失效', r.data.ok === false);
    r = await req('POST', '/api/teacher/verify', { code: 'MyClass2026AA' });
    ok('TC-L47', '新课堂码验证通过', r.data.ok === true && typeof r.data.token === 'string');
    r = await req('POST', '/api/teacher/code', { code: 'MyClass2026BB', confirmCode: 'MyClass2026BB' });
    ok('TC-L48', '重置课堂码须验证当前码（缺省被拒 401）', r.status === 401);
    r = await req('POST', '/api/teacher/code', { currentCode: 'MyClass2026AA', code: 'MyClass2026BB', confirmCode: 'MyClass2026BB' });
    ok('TC-L49', '凭当前码重置成功', r.data.ok === true && typeof r.data.token === 'string');
    const saved2 = fs.readFileSync(DATA_FILE, 'utf8');
    ok('TC-L50', '数据文件仅存 SHA-256 哈希，不含课堂码明文', saved2.indexOf('MyClass2026AA') < 0 && saved2.indexOf('MyClass2026BB') < 0 && /"teacherHash":\s*"[0-9a-f]{64}"/.test(saved2));
    r = await req('GET', '/api/stats?questionId=' + qid, null, { 'x-teacher-token': customToken });
    ok('TC-L51', '创建课堂码签发的令牌可用于教师接口', r.data.ok === true && r.data.total === 1);
    r = await req('POST', '/api/teacher/local', {});
    ok('TC-L59', '设置专属课堂码后本机免码直达关闭（401）', r.status === 401);

    // v2.2 参考老师版形式：单学号单设备令牌 + 弹幕防刷屏
    r = await req('POST', '/api/student/login', { sid: '9900000001', name: '甲' });
    ok('TC-L52', '同学号再次核验签发新令牌并作废旧令牌', r.data.ok === true && typeof r.data.token === 'string');
    const st2 = r.data.token;
    r = await req('GET', '/api/student/me', null, { 'x-student-token': st });
    ok('TC-L53', '旧设备令牌立即失效（401）', r.status === 401);
    r = await req('POST', '/api/danmaku', { content: '连发第一条' }, { 'x-student-token': st2 });
    ok('TC-L54', '新设备可正常发弹幕', r.data.ok === true);
    r = await req('POST', '/api/danmaku', { content: '连发第二条' }, { 'x-student-token': st2 });
    ok('TC-L55', '5 秒内连续发弹幕被限流（429）', r.status === 429);

    /* v2.7 课堂签到 / 签退：教师发起 → 学生端弹出按钮 → 学生自助签到 → 教师端实时名单 */
    r = await req('POST', '/api/signin/open', { kind: '签到' });
    ok('TC-L62', '无教师令牌发起签到被拒（401）', r.status === 401);
    r = await req('POST', '/api/signin/open', { kind: '签到' }, { 'x-teacher-token': customToken });
    const sg1 = r.data.signin && r.data.signin.id;
    ok('TC-L63', '教师发起签到成功，生成进行中场次', r.data.ok === true && r.data.signin.kind === '签到' && r.data.signin.status === 'open' && typeof sg1 === 'number');
    r = await req('GET', '/api/sync?since=0', null, { 'x-student-token': st2 });
    ok('TC-L64', '学生端同步可见进行中场次且仅含本人签到状态（不含同学名单）',
      r.data.openSignin && r.data.openSignin.kind === '签到' && r.data.openSignin.meSigned === false && r.data.openSignin.signed === undefined && r.data.openSignin.count === 0);
    r = await req('POST', '/api/signin/check', { signinId: sg1 });
    ok('TC-L65', '无学生令牌签到被拒（401）', r.status === 401);
    r = await req('POST', '/api/signin/check', { signinId: sg1 }, { 'x-student-token': st2 });
    ok('TC-L66', '学生点击签到成功，记入本人场次', r.data.ok === true && r.data.already === false && r.data.kind === '签到');
    r = await req('GET', '/api/sync?since=0', null, { 'x-teacher-token': customToken });
    ok('TC-L67', '教师端同步实时可见已签名单', r.data.openSignin && r.data.openSignin.count === 1 && r.data.openSignin.signed && r.data.openSignin.signed.length === 1 && r.data.openSignin.signed[0].name === '甲');
    r = await req('POST', '/api/signin/check', { signinId: sg1 }, { 'x-student-token': st2 });
    ok('TC-L68', '同一场次重复签到幂等（already=true）', r.data.ok === true && r.data.already === true);
    r = await req('GET', '/api/student/me', null, { 'x-student-token': st2 });
    ok('TC-L69', '教师已标「请假」的考勤不被自助签到覆盖', r.data.me.status === '请假' && r.data.me.remark === '病假');
    r = await req('POST', '/api/signin/open', { kind: '签退' }, { 'x-teacher-token': customToken });
    const sg2 = r.data.signin && r.data.signin.id;
    ok('TC-L70', '再次发起签退时自动结束旧场次（同一时刻仅一个进行中）',
      r.data.ok === true && r.data.signin.kind === '签退' && Array.isArray(r.data.closedPrevious) && r.data.closedPrevious.indexOf(sg1) > -1);
    r = await req('POST', '/api/signin/check', { signinId: sg1 }, { 'x-student-token': st2 });
    ok('TC-L71', '已结束场次不可补签（409）', r.status === 409);
    r = await req('POST', '/api/signin/check', { signinId: sg2 }, { 'x-student-token': st2 });
    ok('TC-L72', '学生签退成功', r.data.ok === true && r.data.kind === '签退' && r.data.already === false);
    r = await req('POST', '/api/signin/close', { id: sg2 }, { 'x-teacher-token': customToken });
    ok('TC-L73', '教师结束签退场次', r.data.ok === true && r.data.signin.status === 'closed' && typeof r.data.signin.closedAt === 'number');
    r = await req('POST', '/api/signin/check', { signinId: sg2 }, { 'x-student-token': st2 });
    ok('TC-L74', '教师结束后学生再签被拒（409）', r.status === 409);
    r = await req('GET', '/api/signin/list', null, { 'x-teacher-token': customToken });
    ok('TC-L75', '教师历史场次列表含 2 场与已签明细', r.data.ok === true && r.data.signins.length === 2 && r.data.signins[0].count === 1 && r.data.signins[1].count === 1 && r.data.signins[0].signed[0].name === '甲');
    r = await req('POST', '/api/attendance', { sid: '9900000001', status: '缺勤', remark: '未到' }, { 'x-teacher-token': customToken });
    r = await req('POST', '/api/signin/open', { kind: '签到' }, { 'x-teacher-token': customToken });
    const sg3 = r.data.signin && r.data.signin.id;
    r = await req('POST', '/api/signin/check', { signinId: sg3 }, { 'x-student-token': st2 });
    ok('TC-L76', '考勤原为「缺勤」的学生自助签到后自动更正为「正常」', r.data.ok === true && r.data.statusChanged === true);
    r = await req('GET', '/api/student/me', null, { 'x-student-token': st2 });
    ok('TC-L77', '学生端「我的考勤」同步显示为正常', r.data.me.status === '正常');
    r = await req('GET', '/api/archive', null, { 'x-teacher-token': customToken });
    const arc = JSON.stringify(r.data);
    ok('TC-L78', '脱敏归档包含签到场次与签到记录且学号已掩码',
      r.data.ok === true && r.data.manifest.signinCount === 3 && r.data.manifest.signinRecordCount === 3 && arc.indexOf('9900000001') < 0 && JSON.stringify(r.data.data.signinRecords).indexOf('99****0001') > -1);

    console.log('\n=== 汇总：' + pass + ' PASS / ' + fail + ' FAIL ===');
    if (fail > 0) process.exitCode = 1;
  } catch (e) {
    console.error('测试异常：', e);
    process.exitCode = 1;
  } finally {
    if (child) child.kill();
    try { if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE); } catch (e) {}
    console.log('测试临时数据已清理（正式 data/classroom.json 未触碰）');
  }
})();
