# CHANGELOG · ClassFlow DataVault & FairAssess

> 本项目以 `DSDH-ar/ISAD` v1.0 为基线，所有改动在学生自建仓库 `isad-classflow-<学号>` 中完成，
> 未修改线上生产分支、未写入线上生产数据。

## [1.0.0] - 2026-12-11（Week 15 实施）

### 改动文件 | 改动原因 | 验证命令与结果

| 改动文件 | 改动原因 | 验证命令 | 结果 |
| --- | --- | --- | --- |
| `05-实施成果/classflow.js` | A1 名单健壮性：新增 `validateRoster()`，重复学号/非法格式/空行给出行号提示，专业缺省"未填写"，导入汇总成功/跳过数 | `node --check classflow.js` | ✅ 通过 |
| `05-实施成果/classflow.js` | A3 教师身份：`enterLive()` 改为异步哈希校验，明文不回显/不入控制台 | 同上 + `grep` 明文口令 | ✅ 通过；无明文残留 |
| `05-实施成果/classflow.js` | A2 可靠性：poll 增加 onState 回调、去重游标比较、同步状态提示 | 同上 | ✅ 通过 |
| `05-实施成果/classflow.js` | A4 统计增强：正确率、空状态、CSV 导出；学生端改用 `submitAnswerGuarded` | 同上 | ✅ 通过 |
| `05-实施成果/classflow-cloud.js` | A3：移除 `teacherCode` 明文，改为 `SHA256(salt+一次性课堂码)` 异步校验 | `node --check classflow-cloud.js` | ✅ 通过 |
| `05-实施成果/classflow-cloud.js` | A2：`poll()` 增加连续失败计数、退避探测、可见性补拉、幂等 stop | 同上 | ✅ 通过 |
| `05-实施成果/classflow-cloud.js` | FR-10 公平性：新增 `submitAnswerGuarded()`；`fetchQuestions` 补 `answer_index` | 同上 | ✅ 通过 |
| `05-实施成果/scripts/archive_class.py` | A5 数据入仓：过程化课堂数据脱敏归档 + MANIFEST(SHA256) | `python archive_class.py --room ... --out ...` | ✅ 7 文件生成 |
| `05-实施成果/docs/评分规则.md` | FR-11 评分口径透明可查 | 文档比对 | ✅ 与 showStats 一致 |

### 关键实现说明

- **A1**：`validateRoster(parsed, mapping, existingSids)` 为纯函数，返回 `{valid, skipped, success, skippedCount}`；append 模式把已有学号纳入去重集合。预览表对问题学号行标红并标注原因，确认后汇总显示"成功 N / 跳过 M"。
- **A3**：`teacherCode` 明文常量已删除；前端保存的是 `teacherHash`（SHA-256 摘要）与 `teacherHashSalt`，校验用 Web Crypto `crypto.subtle.digest`。课堂码绑定课堂号、一次一换、课后失效；UI 明示"仅角色区分、非账户口令"。**注意**：这是静态站约束下的折中（见 04-详细设计.md §4.1 残余风险），强鉴权需服务端会话。
- **A2**：`poll(task, ms, onState)` 连续失败 ≥3 次进入 5 秒退避并停止常规定时器，`visibilitychange` 时补拉一次，`stop()` 幂等避免定时器叠加；`fetchDanmaku/fetchQuestions` 的游标只随更大 id 推进（去重）。
- **A4**：`showStats()` 并行拉取答卷与题目，按 `answer_index` 算正确率；0 作答显示空状态；CSV 含题号/选项/人数/占比/正确答案/正确率。
- **A5**：入仓脚本仅依赖标准库；学号脱敏（后 4 位遮盖或加盐哈希），全文检索确认完整学号 0 落盘；MANIFEST 记录 SHA256 与脱敏规则版本，便于复核与回滚。

### 过程化课堂数据入仓说明（题干任务 C）

- **路径**：`data/classes/<课堂号>/<日期>/`（文件名 `01-roster.json` … `06-stats.csv` + `MANIFEST.json`）。
- **格式**：名单/题目 JSON，弹幕 JSONL，考勤/答卷/统计 CSV（UTF-8 with BOM）。
- **字段口径**：见 04-详细设计.md §1.3 字段规范表。
- **提交频率**：每堂课下课触发一次（延迟 ≤1 分钟，NFR-02）；用 GitHub Contents API 带 SHA 乐观锁提交。
- **隐私处理**：学号全程脱敏，完整学号不落盘；考试期间仅用 mock/测试课堂号，不写线上生产数据。

### 建议的 Git 提交信息（在自建仓库中执行）

```
feat(classflow): 名单导入健壮性校验（重复学号/格式/专业缺省/汇总）
fix(classflow): 教师身份改为SHA256哈希校验并移除明文口令
feat(classflow): 互动同步可靠性增强（去重/退避/可见补拉）
feat(classflow): 答题统计正确率/空状态/CSV导出与防重复作答
feat(archive): 过程化课堂数据脱敏入仓脚本与MANIFEST
docs: 补充详细设计/测试/交付/AI交互过程证明
```

## [1.1.0] - 2026-12-11（Week 16 测试与交付）

| 改动文件 | 改动原因 | 验证命令 | 结果 |
| --- | --- | --- | --- |
| `06-测试报告.md` | 阶段六：20 用例 / 16 执行记录 / 3 缺陷 / 8 回归 | 人工核对 RTM 编号 | ✅ 通过 |
| `07-部署交付.md` | 阶段七：交付 / 回滚 / 监控 / 工时 / 现场演示模板 | 文档自检 | ✅ 通过 |
| `08-AI交互过程证明.md` | 补全 Week 16 交互、H8~H11、RAW-05 | 逐条索引核对 | ✅ 通过 |
| `05-实施成果/tests/run_tests.js` | 自动化测试脚本（加分项）：沙箱直测真实函数 | `node tests/run_tests.js` | ✅ 11/11 PASS |
| `05-实施成果/evidence/test-output.txt` | 自动化运行输出存档 | 连续两次运行比对 | ✅ 结果一致 |
| `02-需求分析.md` / `03-总体设计.md` / `04-详细设计.md` | 统一接口名 `checkTeacherCode` / `submitAnswerGuarded` / `mask_sid` 与返回类型 | grep 旧名残留 | ✅ 仅 D8 历史记录保留旧名 |
| `ClassFlow-完整演示版.html` | 提供免配置的完整可运行成果：内嵌 CSS/JS/mock 数据，双击演示 A1–A5 | 提取 `<script>` 做 `node --check`；Node 跑 `sha256()` | ✅ 语法 OK；哈希 `95fe8d…6ed` 与源码一致 |
| `Issue提交模板.md` | 规范化 Issue 标题/正文与提交前自查清单 | 对照题干 1.2 | ✅ 通过 |
