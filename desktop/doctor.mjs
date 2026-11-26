// 外置自愈 · 最小版 v0
// 用法: node doctor.mjs
// 流程: 扫描 → 判断到错误 → 找病源 → 修复建议 → 总结
// 只读检查，不乱动东西。有问题才给修法；没问题就报干净收工。

import { readFileSync, existsSync, statSync, appendFileSync, readdirSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve, basename, join, dirname } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';

const FIX = process.argv.includes('--fix');
const LOG = process.argv.includes('--log');
const PUSH = process.argv.includes('--push');
const RESCUE = process.argv.includes('--rescue');
const CURE = process.argv.includes('--cure');
const DRY = process.argv.includes('--dry-run');
const APPLY = process.argv.includes('--apply');
const QUIET = process.argv.includes('--brief'); // 夜巡：没病一句不吭
const logLines = [];
function say(s = '') { logLines.push(s); if (!QUIET) console.log(s); }

// 数据根按这个顺序找：环境变量 → 同目录 doctor-root.txt → 默认路径
const HERE = dirname(process.argv[1] || '.');
function rootFromFile() {
  try {
    const p = join(HERE, 'doctor-root.txt');
    if (!existsSync(p)) return '';
    return readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch { return ''; }
}
const ROOT = (process.env.DOCTOR_ROOT || rootFromFile() || 'D:\\deepseek\\dsh-data').replace(/[\\/]+$/, '');
const P = {
  qqConfig: `${ROOT}\\qq-moony\\config.json`,
  qqDebug: `${ROOT}\\qq-moony\\debug.log`,
  profilePkg: `${ROOT}\\profiles\\desktop\\package.json`,
  patch: `${ROOT}\\profiles\\desktop\\cordis.patch.yml`,
};

const results = []; // {name, ok, detail, cause, fix}

function probePort(port, timeout = 800) {
  return new Promise((done) => {
    const s = connect({ host: '127.0.0.1', port });
    const t = setTimeout(() => { s.destroy(); done(false); }, timeout);
    s.on('connect', () => { clearTimeout(t); s.destroy(); done(true); });
    s.on('error', () => { clearTimeout(t); done(false); });
  });
}

function readText(path, max = 300_000) {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  const fd = readFileSync(path);
  return fd.subarray(Math.max(0, fd.length - max)).toString('utf8');
}

function parseJson(path) {
  const txt = readText(path);
  if (txt === null) return { missing: true };
  try { return { ok: true, value: JSON.parse(txt.replace(/^\uFEFF/, '')) }; }
  catch (e) { return { ok: false, error: e.message }; }
}

// —— 扫描 ——
async function scan() {
  // 1. QQ 通道端口
  const p3000 = await probePort(3000);
  const p3001 = await probePort(3001);
  let autoBits = '';
  if (!p3000 && FIX) {
    try {
      spawn('powershell', ['-NoProfile', '-File', `${ROOT}\\napcat-watch.ps1`], { detached: true, stdio: 'ignore' }).unref();
      autoBits = '（已自动去拉 NapCat，约 20 秒后再扫一次看）';
    } catch (e) { autoBits = `（自动拉失败：${e.message}）`; }
  }
  results.push({
    name: 'QQ 通道（NapCat 3000/3001）',
    ok: p3000 && p3001,
    detail: `3000=${p3000 ? '通' : '不通'} 3001=${p3001 ? '通' : '不通'}${autoBits}`,
    cause: !p3000 ? 'NapCat 没起来（QQ 可能没登录，或 launcher 静默失败）'
      : !p3001 ? 'NapCat 起了但 WebSocket 端口没开' : '',
    fix: !p3000 ? '跑 D:\\deepseek\\dsh-data\\napcat-watch.ps1；还不行看 D:\\deepseek\\NapCat\\napcat-watch.log 和坑本第 20 条'
      : !p3001 ? 'NapCat 起一半，重开 D:\\deepseek\\NapCat\\launcher-user.bat（看坑本第 9 条）' : '',
  });

  // 2. QQ 插件配置能否解析
  const qc = parseJson(P.qqConfig);
  results.push({
    name: 'QQ 插件配置',
    ok: qc.ok === true,
    detail: qc.missing ? '文件不在' : qc.ok ? `sessionId=${String(qc.value?.sessionId).slice(0, 20)}…` : `解析失败: ${qc.error}`,
    cause: qc.missing ? 'qq-moony/config.json 不见了' : qc.ok ? '' : 'JSON 被写坏（常见于半截写入/编码问题）',
    fix: qc.ok ? '' : '从备份恢复，或删掉让插件重建；别用 PowerShell ConvertFrom-Json 判好坏（坑本第 2 条）',
  });

  // 3. 插件清单 + 每个 bundle 的 patch 是否存在
  const pkg = parseJson(P.profilePkg);
  if (!pkg.ok) {
    results.push({ name: '插件清单 package.json', ok: false, detail: pkg.missing ? '文件不在' : `解析失败: ${pkg.error}`, cause: '清单文件坏了，DSH 起不来', fix: '用 undo 快照退回：undo_restore 到最近一次好状态' });
  } else {
    const bundles = pkg.value?.dsh?.profile?.bundles || [];
    const broken = [];
    for (const b of bundles) {
      // 官方内置包不落在 node_modules，跳过（@deepseek-ai/dsh-base、dsh-web-app 等）
      if (b.startsWith('@deepseek-ai/')) continue;
      const nm = `${ROOT}\\profiles\\desktop\\node_modules\\${b}\\package.json`;
      if (!existsSync(nm)) { broken.push(`${b}（目录不在）`); continue; }
      try {
        const bp = JSON.parse(readFileSync(nm, 'utf8'));
        const patchRel = bp?.dsh?.bundle?.patch;
        if (patchRel) {
          const patchAbs = resolve(`${ROOT}\\profiles\\desktop\\node_modules\\${b}`, patchRel);
          if (!existsSync(patchAbs)) broken.push(`${b}（patch 文件缺）`);
        }
      } catch { broken.push(`${b}（package.json 坏）`); }
    }
    results.push({
      name: '插件完整性',
      ok: broken.length === 0,
      detail: `${bundles.length} 个，坏的 ${broken.length} 个`,
      cause: broken.length ? broken.join('；') : '',
      fix: broken.length ? '对应的用 undo_safe_mode 或快照退回；先别整体删（她说过都留着）' : '',
    });
  }

  // 4. 最近的调试日志有没有已知致命关键字
  const log = readText(P.qqDebug);
  const badKeys = [
    ['duplicated mapping key', 'cordis.patch.yml 有重复键（坑本第 24 条）', '删掉重复那段再起'],
    ['failed to parse overlay', '配置 overlay 解析失败（坑本第 28 条）', '用 undo 快照退回上次能用的配置'],
    ['EADDRINUSE', '端口被占（通常是残留实例）', '全关后再起（坑本第 23 条）'],
    ['fetch failed', 'QQ 插件连不上 NapCat', '看 3000/3001，跑 napcat-watch.ps1'],
  ];
  let hits = [];
  let tail = '';
  if (log) {
    tail = log.slice(-40_000);
    for (const [k, why, how] of badKeys) if (tail.includes(k)) hits.push(`${why}：「${k}」`);
  }
  // 病例字典（cases.json）：逐行匹配、每条命中都留证据行。
  // 只算「像故障」的行（日常 info/✅/开始/listening 这类跳过），一条病必须指得到具体一行，
  // 否则不算——上次整段 tail 一起跑正则，普通词一撞就报，复检查无实据。
  const caseHits = [];
  const PLAIN_LINE = /^\s*(\[?info\]?|ℹ|✅|✔|debug|trace|开始|启动|已连接|listening|ready)\b/i;
  const REAL_ERROR = /error|fail|exception|ERR_|✗|❌|崩|挂|拒/i;
  // 聊天记录、表情、长 JSON 这类行，是消息内容不是系统报错，别拿它当证据
  const NOISE_LINE = /收到\s*(群|group|私聊|好友)消息|\[动画表情\]|"type":"(image|face|mface)"|"file":"[0-9A-F]{20,}"/i;
  if (tail) {
    const dictPath = [join(HERE, 'cases.json'), `${ROOT}\\.dsh\\工作区\\selfheal\\cases.json`].find((p) => existsSync(p));
    let dict = null;
    if (dictPath) { try { dict = JSON.parse(readFileSync(dictPath, 'utf8')); } catch { dict = null; } }
    const lines = tail.split(/\r?\n/);
    for (const c of dict && Array.isArray(dict.cases) ? dict.cases : []) {
      let evidence = '';
      for (const pattern of c.patterns || []) {
        let rx;
        try { rx = new RegExp(pattern, 'i'); } catch { continue; }
        const hitLine = lines.find((line) => rx.test(line)
          && line.length < 4000
          && !NOISE_LINE.test(line)
          && REAL_ERROR.test(line)
          && (!PLAIN_LINE.test(line) || REAL_ERROR.test(line)));
        if (hitLine) { evidence = hitLine.trim().slice(0, 160); break; }
      }
      if (evidence) caseHits.push({ ...c, evidence });
    }
  }
  // 同一行证据只留第一条病历：几条相近病例同时命中同一行，堆出来反而看不清
  const seenEvidence = new Set();
  const mergedHits = [];
  for (const c of caseHits) {
    if (seenEvidence.has(c.evidence)) continue;
    seenEvidence.add(c.evidence);
    mergedHits.push(c);
  }
  const mergedAway = caseHits.length - mergedHits.length;
  caseHits.splice(0, caseHits.length, ...mergedHits);

  // 自记病例（learned.json）：真在这台机器上见过、带原文的错误行，自己攒下来；
  // 下次同一处再犯就认得，不用等我远程知道。只记「像故障」的行，且这一行要能指得到，
  // 签名先把日期/时间/UUID/路径/数字抹平，免得同一条错因为编号不同反复记。
  const learnedFiles = [join(HERE, 'learned.json'), `${ROOT}\\.dsh\\工作区\\selfheal\\learned.json`];
  const learnedPath = learnedFiles.find((p) => { try { return existsSync(dirname(p)) && existsSync(p); } catch { return false; } }) || learnedFiles[0];
  const sigOf = (line) => String(line)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}/g, '<date>')
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\b/g, '<time>')
    .replace(/[A-Za-z]:\\[^\s"'|]+/g, '<path>')
    .replace(/\b(?=[A-Za-z0-9_]{6,})(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[A-Za-z0-9_]+\b/g, '<x>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  const ERROR_LINE = /\b(errors?|exceptions?|failed|failure|fatal)\b|ERR_[A-Z_]+|Cannot find package|must declare output|failed to load|✗|❌/i;
  const BENIGN = /\b0\s*(errors?|failures?)\b|no errors?|errors?:\s*0/i;
  let learned = { version: 1, cases: [] };
  try { if (existsSync(learnedPath)) learned = JSON.parse(readFileSync(learnedPath, 'utf8')) || learned; } catch { /* 文件坏了就当空的，不拦体检 */ }
  if (!Array.isArray(learned.cases)) learned.cases = [];
  const learnedHits = [];
  const newlyLearned = [];
  let learnedSaved = 'skip';
  if (tail) {
    const lines = tail.split(/\r?\n/);
    const knownSigs = new Set(learned.cases.map((c) => c.sig));
    let dirty = false;
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      const sig = sigOf(text);
      if (sig.length < 20) continue;
      const looksError = ERROR_LINE.test(text) && !BENIGN.test(text) && (!PLAIN_LINE.test(text) || REAL_ERROR.test(text));
      const known = learned.cases.find((c) => c.sig === sig);
      if (known) {
        if (newlyLearned.some((n) => n.sig === sig)) continue;
        if (!learnedHits.some((h) => h.sig === sig)) {
          learnedHits.push({ sig, sample: text.slice(0, 160), count: (known.count || 1) + 1 });
          known.count = (known.count || 1) + 1;
          known.lastSeen = new Date().toISOString();
          dirty = true;
        }
        continue;
      }
      if (!looksError) continue;
      if (caseHits.some((c) => c.evidence === text.slice(0, 160))) continue;
      if (knownSigs.has(sig)) continue;
      knownSigs.add(sig);
      learned.cases.push({ sig, sample: text.slice(0, 160), count: 1, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString() });
      newlyLearned.push({ sig, sample: text.slice(0, 160) });
      dirty = true;
    }
    if (dirty) {
      if (learned.cases.length > 200) {
        learned.cases.sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
        learned.cases = learned.cases.slice(0, 200);
      }
      try { writeFileSync(learnedPath, JSON.stringify(learned, null, 2), 'utf8'); learnedSaved = 'ok'; }
      catch (err) { learnedSaved = `写不进（${err.message}）`; }
    }
  }
  const learnedText = [
    ...learnedHits.map((h) => `自记病例命中：「${h.sample}」（记下后第 ${h.count} 次撞见）`),
    ...newlyLearned.map((h) => `新症状：「${h.sample}」`),
  ].join('；');

  const caseText = caseHits
    .map((c) => `${c.symptom}｜病源：${c.cause}｜处方：${c.fix}｜证据：${c.evidence}${c.steps && c.steps.length ? `｜治疗过程：${c.steps.map((s, i) => `${i + 1}) ${s}`).join(' ')}` : ''}${c.human ? `｜人要做：${c.human}` : ''}`)
    .join('；');
  results.push({
    name: '最近日志',
    ok: hits.length === 0 && caseHits.length === 0 && learnedHits.length === 0 && newlyLearned.length === 0,
    detail: log
      ? (hits.length || caseHits.length || learnedHits.length || newlyLearned.length
          ? [...hits,
              caseHits.length ? `病例库命中 ${caseHits.length} 条（每条都带着原文那行${mergedAway ? `，另有 ${mergedAway} 条相近病历落在同一行已合并` : ''}）` : '',
              learnedHits.length ? `自记病例认出 ${learnedHits.length} 条` : '',
              newlyLearned.length ? `新记下 ${newlyLearned.length} 条（记在 ${learnedPath}）` : '',
            ].filter(Boolean).join('；')
          : '没扫到已知错误')
      : '日志不在',
    cause: [hits.join('；'), caseText, learnedText].filter(Boolean).join('；'),
    fix: hits.length || caseHits.length
      ? (caseText ? '按病例处方走；改配置前先存现场' : '按上面每条的出处修；修前先存现场')
      : (learnedHits.length || newlyLearned.length ? `照证据行去修那一处；修好下次它就不再报（记在 ${learnedPath}）` : ''),
  });

  // 5. 会话科：会话文件还在不在正常写
  try {
    const sessRoot = `${ROOT}\\sessions`;
    const dirs = readdirSync(sessRoot).filter((d) => d.includes('5DE5~4F5C~533A'));
    let newest = null;
    let total = 0;
    for (const d of dirs) {
      for (const sub of readdirSync(`${sessRoot}\\${d}`)) {
        if (!sub.startsWith('session-')) continue;
        const subDir = `${sessRoot}\\${d}\\${sub}`;
        const f = readdirSync(subDir).find((x) => x.endsWith('.jsonl.zstd'));
        if (!f) continue;
        const st = statSync(`${subDir}\\${f}`);
        total++;
        if (!newest || st.mtimeMs > newest.mtimeMs) newest = { size: st.size, mtimeMs: st.mtimeMs };
      }
    }
    const ageMin = newest ? Math.round((Date.now() - newest.mtimeMs) / 60000) : null;
    const stale = total > 0 && newest.size > 0 && ageMin >= 60 * 24 * 3;
    results.push({
      name: '会话文件',
      ok: total > 0 && newest.size > 0 && !stale,
      detail: total ? `${total} 个，最近写入 ${ageMin} 分钟前，${newest.size} 字节` : '一个都没找到',
      cause: total === 0 ? '工作区的会话目录空了或路径变了'
        : newest.size === 0 ? '最近的会话文件是 0 字节' : stale ? '三天没写过新东西' : '',
      fix: '先确认 sessions 目录还在；别手删，归档走 session-mover.py（运维手册）',
    });
  } catch (e) {
    results.push({ name: '会话文件', ok: false, detail: `查不下去：${e.message}`, cause: 'sessions 目录读不到', fix: '看数据根是不是搬过（运维手册的搬家那节）' });
  }

  // 6. 插件挂载：清单里有、目录也在，却没能挂起来——DSH 自己的日志里会留一行加载失败
  const loadErr = [];
  if (CRASH_DIR && existsSync(CRASH_DIR)) {
    try {
      const newest = readdirSync(CRASH_DIR)
        .filter((f) => f.endsWith('.log'))
        .map((f) => {
          try { return { f, mtimeMs: statSync(`${CRASH_DIR}\\${f}`).mtimeMs }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
      if (newest) {
        const text = readText(`${CRASH_DIR}\\${newest.f}`, 300_000) || '';
        const LOAD_FAIL = /failed to load|must declare output|did not finish starting|Cannot find package|ERR_MODULE_NOT_FOUND|failed to apply|did not boot/i;
        for (const line of text.split(/\r?\n/)) {
          if (!LOAD_FAIL.test(line)) continue;
          const clean = line.trim().slice(0, 180);
          if (clean && !loadErr.includes(clean)) loadErr.push(clean);
          if (loadErr.length >= 3) break;
        }
      }
    } catch { /* 日志读不了就不下结论，别乱报 */ }
  }
  results.push({
    name: '插件挂载',
    ok: loadErr.length === 0,
    detail: loadErr.length ? `最新日志里有 ${loadErr.length} 行加载失败` : '没看到加载失败',
    cause: loadErr.join('；'),
    fix: loadErr.length ? '这条插件先 remove_bundle 再 install_bundle（别手删目录），改完重启再看这项；插件工具必须写 output:{schema,render}' : '',
  });

  // 7. 配置编码科：workspace.json 带 BOM / 解析不了 → 工作区打不开（B站教程最常提这条）
  try {
    const ws = join(ROOT, '.dsh', 'storages', 'workspace.json');
    if (!existsSync(ws)) {
      results.push({ name: '工作区配置（workspace.json）', ok: false, detail: '文件不在', cause: 'storages 下的工作区索引丢了或路径变了', fix: '先别重装；去 .dsh\\storages 找有没有备份，没有再想恢复' });
    } else {
      const buf = readFileSync(ws);
      const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      let parseErr = '';
      try { JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { parseErr = e.message; }
      results.push({
        name: '工作区配置（workspace.json）',
        ok: !hasBom && !parseErr,
        detail: `${buf.length} 字节${hasBom ? '，带 BOM' : ''}${parseErr ? `，解析失败：${parseErr}` : ''}`,
        cause: hasBom ? '被存成了带 BOM 的 UTF-8，DSH 一读就懵' : parseErr ? 'JSON 被写坏了（改一半被写回，或两个进程同时写）' : '',
        fix: hasBom || parseErr ? '彻底退出 DSH → 备份 .dsh\\sessions → 把 workspace.json 另存为 UTF-8 无 BOM → 重启' : '',
      });
    }
  } catch (e) {
    results.push({ name: '工作区配置（workspace.json）', ok: false, detail: `读不了：${e.message}`, cause: '文件被占用或权限问题', fix: '关掉 DSH 再试；还不行看文件属性' });
  }

  // 7. 网络科：API 连不上 → Web authentication failed / 转圈打不开
  try {
    const t0 = Date.now();
    const r = await fetch('https://api.deepseek.com/', { method: 'GET', signal: AbortSignal.timeout(8000) });
    results.push({
      name: 'API 网络',
      ok: r.status < 500,
      detail: `HTTP ${r.status}，${Date.now() - t0}ms`,
      cause: r.status >= 500 ? 'DeepSeek 服务端或中间线路出问题' : '',
      fix: r.status >= 500 ? '换个网络/代理再试；看官方状态页' : '',
    });
  } catch (e) {
    results.push({ name: 'API 网络', ok: false, detail: `连不上：${e.message}`, cause: '本机网络或代理断了（Web authentication failed 多半是这个）', fix: '先用浏览器打开网页版试；再看代理/VPN 设置' });
  }
}

// —— 输出 ——
function report() {
  const bad = results.filter((r) => !r.ok);
  const stamp = new Date().toLocaleString('zh-CN');
  say(`\n═══ 自愈扫描 · ${stamp} ═══`);
  for (const r of results) say(`${r.ok ? '✅' : '❌'} ${r.name} — ${r.detail}`);

  // 病历：每次扫描记一笔，下次撞同一个能翻出来
  try {
    const hist = `${ROOT}\\.dsh\\工作区\\selfheal\\history.jsonl`;
    mkdirSync(dirname(hist), { recursive: true });
    appendFileSync(hist, JSON.stringify({
      at: new Date().toISOString(),
      ok: bad.length === 0,
      items: results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })),
      bad: bad.map((r) => ({ name: r.name, cause: r.cause, fix: r.fix })),
    }) + '\n');
  } catch (e) {
    say(`（病历写不进去：${e.message}）`);
  }

  if (bad.length === 0) {
    say('\n判断：没扫到错误。收工。\n');
    return 0;
  }
  say(`\n判断：发现 ${bad.length} 处问题`);
  for (const r of bad) {
    say(`\n▌ ${r.name}`);
    if (r.cause) say(`  病源：${r.cause}`);
    if (r.fix) say(`  修法：${r.fix}`);
  }
  say('\n总结：先修上面列出的那几处；修前把现场存一份，修坏了退得回来。\n');
  return 1;
}

// —— 急诊 ——
// 崩溃日志在 %APPDATA%\@deepseek-ai\dsh-desktop\logs；换台机器也能找对地方
const CRASH_DIR = process.env.DOCTOR_CRASH_DIR
  || (process.env.APPDATA ? `${process.env.APPDATA}\\@deepseek-ai\\dsh-desktop\\logs` : '');

function recentCrashes(hours = 24) {
  if (!existsSync(CRASH_DIR)) return [];
  const now = Date.now();
  return readdirSync(CRASH_DIR)
    .filter((f) => /^crash-.*\.log$/i.test(f))
    .map((f) => {
      const st = statSync(`${CRASH_DIR}\\${f}`);
      return { f, mtimeMs: st.mtimeMs, size: st.size };
    })
    // 0 字节的是退出时留的空占位（renderer 常见），不算真崩
    .filter((x) => now - x.mtimeMs < hours * 3600_000 && x.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function saveScene(paths) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const root = process.env.DOCTOR_BACKUP_ROOT || join(ROOT, '.dsh', '工作区', 'selfheal', 'backup');
  const dir = join(root, stamp);
  mkdirSync(dir, { recursive: true });
  const done = [];
  for (const p of paths) {
    if (!existsSync(p)) continue;
    copyFileSync(p, join(dir, basename(p)));
    done.push(p);
  }
  return { dir, done };
}

// —— 好配置快照：每次扫干净存一份，急诊真修从这里往回拿 ——
const GOOD_ROOT = process.env.DOCTOR_GOOD_ROOT || join(ROOT, '.dsh', '工作区', 'selfheal', 'good');
const CORE_FILES = [P.profilePkg, P.patch, P.qqConfig, join(ROOT, '.dsh', 'storages', 'workspace.json')];
const KEEP_GOOD = 5;

function saveGood() {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dir = join(GOOD_ROOT, stamp);
    mkdirSync(dir, { recursive: true });
    let n = 0;
    for (const p of CORE_FILES) {
      if (!existsSync(p)) continue;
      copyFileSync(p, join(dir, basename(p)));
      n++;
    }
    if (!n) return null;
    const dirs = readdirSync(GOOD_ROOT)
      .filter((d) => { try { return statSync(join(GOOD_ROOT, d)).isDirectory(); } catch { return false; } })
      .sort();
    for (const d of dirs.slice(0, Math.max(0, dirs.length - KEEP_GOOD))) {
      rmSync(join(GOOD_ROOT, d), { recursive: true, force: true });
    }
    return dir;
  } catch {
    return null;
  }
}

function isParseableJson(file) {
  try {
    JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return true;
  } catch {
    return false;
  }
}

// 先在 good 里找，再退到 backup；只要校验通过的（坏的当场不算数）
function recentGoodFile(fileName, validate) {
  for (const root of [GOOD_ROOT, BACKUP_ROOT]) {
    if (!existsSync(root)) continue;
    let dirs = [];
    try {
      dirs = readdirSync(root)
        .filter((d) => { try { return statSync(join(root, d)).isDirectory(); } catch { return false; } })
        .sort()
        .reverse();
    } catch { continue; }
    for (const d of dirs) {
      const p = join(root, d, fileName);
      if (!existsSync(p)) continue;
      try { if (!validate || validate(p)) return p; } catch { /* 这份不能用，跳 */ }
    }
  }
  return null;
}

function planConfigRepairs() {
  const plan = [];
  const envTargets = process.env.DOCTOR_RESCUE_TARGETS;
  const jsonFiles = envTargets
    ? envTargets.split(';').filter(Boolean).map((f) => [f, basename(f)])
    : [
        [P.profilePkg, '插件登记 package.json'],
        [P.qqConfig, 'QQ 插件配置 config.json'],
        [join(ROOT, '.dsh', 'storages', 'workspace.json'), '工作区索引 workspace.json'],
      ];
  for (const [file, label] of jsonFiles) {
    if (!existsSync(file)) continue;
    let why = null;
    try {
      JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      why = `JSON 解析不了：${String(e.message).split('\n')[0].slice(0, 90)}`;
    }
    if (why) plan.push({ file, label, why });
  }
  return plan;
}

// --rescue --apply：坏配置 → 坏的那份存现场 → 拿最近一份好备份还原 → 再校验
let lastApplyFixed = 0; // 这一趟真修好了几处，复诊只在这时候才排
function rescueApply() {
  lastApplyFixed = 0;
  say(`\n═══ 急诊·修 · ${new Date().toLocaleString('zh-CN')} ═══`);
  const plan = planConfigRepairs();
  if (!plan.length) {
    say('配置都能解析，没东西可修。');
    return 0;
  }
  say(`发现 ${plan.length} 处坏配置：`);
  const picks = plan.map((p) => ({ ...p, bk: recentGoodFile(basename(p.file), isParseableJson) }));
  for (const p of picks) {
    say(`  · ${p.label} — ${p.why}`);
    say(`    能回的那份：${p.bk || '没有好备份，我不敢猜'}`);
  }
  if (DRY) {
    say('\n（--dry-run）只打方案，不动。');
    return 1;
  }
  const { dir } = saveScene(picks.map((p) => p.file));
  say(`\n坏的那份先存现场 → ${dir}`);
  let fixed = 0;
  for (const p of picks) {
    if (!p.bk) {
      say(`  · ${p.label}：跳过（手动修，或者上安全模式）`);
      continue;
    }
    copyFileSync(p.bk, p.file);
    if (isParseableJson(p.file)) {
      fixed++;
      say(`  · ${p.label}：已还原，现在能解析了`);
    } else {
      say(`  · ${p.label}：还原后还是坏的——这份备份也不干净`);
    }
  }
  say(fixed ? `\n修好 ${fixed} 处。重启 DSH 看看。` : '\n一处也没修成，别硬试了。');
  lastApplyFixed = fixed;
  return fixed ? 0 : 1;
}

async function rescue() {
  const bad = results.filter((r) => !r.ok);
  const crashes = recentCrashes(24);
  say(`\n═══ 急诊 · ${new Date().toLocaleString('zh-CN')} ═══`);
  if (crashes.length) {
    const mins = Math.round((Date.now() - crashes[0].mtimeMs) / 60000);
    say(`近 24 小时崩溃日志 ${crashes.length} 个，最近 ${crashes[0].f}（${mins} 分钟前）`);
  } else {
    say('近 24 小时没有新的崩溃日志。');
  }
  if (bad.length === 0 && crashes.length === 0) {
    say('判断：没发现崩溃迹象，不动。');
    return 0;
  }
  const targets = [P.profilePkg, P.patch, P.qqConfig, join(ROOT, '.dsh', 'storages', 'workspace.json')];
  if (DRY) {
    say(`（--dry-run）会把 ${targets.length} 个文件存进 backup 再开处方；本次不动。`);
  } else {
    const { dir, done } = saveScene(targets);
    say(`已存现场 → ${dir}（${done.length} 个文件）`);
  }
  if (crashes.length) {
    const t = readText(`${CRASH_DIR}\\${crashes[0].f}`, 8000) || '';
    const key = t.split(/\r?\n/).filter((l) => /error|failed|cannot|exception/i.test(l)).slice(-5);
    if (key.length) say(`崩溃日志尾部关键行：\n  ${key.join('\n  ')}`);
  }
  for (const r of bad) {
    say(`\n▌ ${r.name}`);
    if (r.cause) say(`  病源：${r.cause}`);
    if (r.fix) say(`  处方：${r.fix}`);
  }
  say('\n急诊只做到「存现场 + 开处方」，动配置那步等人点头。\n');
  return 1;
}

// —— 药房：只做能安全自动做的，一律先存现场 ——
const BACKUP_ROOT = process.env.DOCTOR_BACKUP_ROOT || join(ROOT, '.dsh', '工作区', 'selfheal', 'backup');

function latestBackupOf(fileName) {
  if (!existsSync(BACKUP_ROOT)) return null;
  const dirs = readdirSync(BACKUP_ROOT)
    .filter((d) => { try { return statSync(join(BACKUP_ROOT, d)).isDirectory(); } catch { return false; } })
    .sort()
    .reverse();
  for (const d of dirs) {
    const p = join(BACKUP_ROOT, d, fileName);
    if (existsSync(p)) return p;
  }
  return null;
}

// 药：JSON 坏了 → 从最近的备份还原（先把坏的存现场，坏的那份也留着）
function cureBrokenJson() {
  const targets = process.env.DOCTOR_CURE_TARGETS
    ? JSON.parse(process.env.DOCTOR_CURE_TARGETS)
    : [
        [join(ROOT, '.dsh', 'storages', 'workspace.json'), 'workspace.json'],
        [P.profilePkg, 'profiles\\desktop\\package.json'],
        [P.qqConfig, 'qq-moony\\config.json'],
      ];
  const acts = [];
  for (const [file, label] of targets) {
    if (!existsSync(file)) continue;
    const txt = readFileSync(file).toString('utf8').replace(/^\uFEFF/, '');
    if (!txt.trim()) continue; // 空文件不碰，可能是别人正在写
    try { JSON.parse(txt); continue; } catch { /* 解析不了，往下面找药 */ }
    const name = basename(file);
    const bk = latestBackupOf(name);
    if (!bk) {
      acts.push({ what: `${label} 解析不了，但 backup 里没有它的旧版本——不敢猜着补，建议手动看一眼或上安全模式`, backup: null });
      continue;
    }
    const { dir } = saveScene([file]);
    copyFileSync(bk, file);
    acts.push({ what: `${label} 从备份还原（坏的那份留在 ${dir}）`, backup: dir });
  }
  return acts;
}

function cureWorkspaceBom() {
  const ws = join(ROOT, '.dsh', 'storages', 'workspace.json');
  if (!existsSync(ws)) return null;
  const buf = readFileSync(ws);
  if (!(buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF)) return null;
  const { dir } = saveScene([ws]);
  writeFileSync(ws, buf.slice(3));
  return { what: 'workspace.json 去掉 BOM（存成 UTF-8 无 BOM）', backup: dir };
}

// 端口上有监听、但服务不应答 → 只收拾名字像 node/NapCat 的那个
function listeningPids(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true });
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/.test(line)) continue;
      const cols = line.trim().split(/\s+/);
      if (cols.length < 5) continue;
      if (!cols[1].endsWith(`:${port}`)) continue;
      const pid = cols[cols.length - 1];
      if (/^\d+$/.test(pid)) pids.add(pid);
    }
    return [...pids];
  } catch { return []; }
}

function procName(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    const m = out.match(/"([^"]+)"/);
    return m ? m[1] : '';
  } catch { return ''; }
}

async function cureStalePorts() {
  const acts = [];
  const ports = (process.env.DOCTOR_STALE_PORTS || '3000,3001')
    .split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  for (const port of ports) {
    if (await probePort(port)) continue; // 服务活着，不动
    for (const pid of listeningPids(port)) {
      if (Number(pid) === process.pid) continue;
      const name = procName(pid);
      if (!/node|napcat/i.test(name)) {
        acts.push({ what: `端口 ${port} 被 ${name || '未知进程'}（PID ${pid}）占着，不认得它，不敢杀`, backup: null });
        continue;
      }
      try {
        execFileSync('taskkill', ['/F', '/PID', pid], { stdio: 'ignore', windowsHide: true });
        acts.push({ what: `端口 ${port} 上挂着个不应答的 ${name}（PID ${pid}），已结束；下次扫会重拉 NapCat`, backup: null });
      } catch (e) {
        acts.push({ what: `端口 ${port} 上的 ${name}（PID ${pid}）没结束掉：${e.message}`, backup: null });
      }
    }
  }
  return acts;
}

// 插件清单里指向一个已经不存在的包（目录没了 / package.json 坏 / patch 缺）→ 从清单摘掉，让 DSH 能起来
function cureBrokenBundles() {
  const pkg = parseJson(P.profilePkg);
  if (pkg.ok !== true) return []; // 清单本身坏了，交给 cureBrokenJson
  const bundles = pkg.value?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.length) return [];
  const bad = [];
  for (const b of bundles) {
    if (String(b).startsWith('@deepseek-ai/')) continue;
    const dir = join(ROOT, 'profiles', 'desktop', 'node_modules', b);
    let why = '';
    if (!existsSync(dir)) why = '目录不在';
    else {
      try {
        const bp = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        const patchRel = bp?.dsh?.bundle?.patch;
        if (patchRel && !existsSync(resolve(dir, patchRel))) why = 'patch 文件缺';
      } catch { why = 'package.json 坏'; }
    }
    if (why) bad.push({ b, why });
  }
  if (!bad.length) return [];
  const { dir } = saveScene([P.profilePkg]);
  pkg.value.dsh.profile.bundles = bundles.filter((x) => !bad.some((y) => y.b === x));
  writeFileSync(P.profilePkg, JSON.stringify(pkg.value, null, 2) + '\n');
  return [{
    what: `插件清单里 ${bad.map((x) => `${x.b}（${x.why}）`).join('、')} 已经不在了，先从清单摘掉让 DSH 能起来；插件文件一个没删，重装就加回来`,
    backup: dir,
  }];
}

// —— 药房第五、六、七味：医院自身的长期健康 ——
const HEAL = join(ROOT, '.dsh', '工作区', 'selfheal');

// 值班计划任务丢了 → 照原样重建（医院自己不能停摆）。不算治病，不进复诊单。
function cureDutyTask() {
  const TASK = 'DSH-自愈值班-每日';
  try {
    execFileSync('schtasks', ['/query', '/tn', TASK], { stdio: 'ignore' });
    return; // 还在
  } catch { /* 查不到就是没了 */ }
  const tr = `"${process.execPath}" "${join(HEAL, 'doctor.mjs')}" --cure --fix --log --push --harvest`;
  try {
    execFileSync('schtasks', ['/create', '/tn', TASK, '/tr', tr, '/sc', 'DAILY', '/st', '09:00', '/f'], { stdio: 'ignore' });
    say(`药房：值班计划任务「${TASK}」不见了，照原样重建好了（每天 09:00，带 --cure --fix --log --push）。`);
  } catch (e) {
    say(`药房：值班计划任务不见了，重建也没成（${String(e.message || e).split('\n')[0]}）——这个得你手动建。`);
  }
}

// —— 病例室外勤：每天去 B站评论区、GitHub issue 捞新病（只捞原料，不自己编治法）——
const HARVEST_SEEN = join(HEAL, 'harvest-seen.json');
const HARVEST_MD = join(HEAL, '待补病例.md');
const BILI_CRED = join(ROOT, '.dsh', 'bili-duty', 'bili_credential.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 「这条像是有病」的信号词
const SIGNAL = /(error|exception|failed|failure|crash|EADDRINUSE|MODULE_NOT_FOUND|Cannot find|Cannot read|报错|失败|崩|打不开|连不上|空白|无响应|不生效|拒载|被拒|加载不出来|装不上)/i;
// 标题得真像病名；光一个 error 太泛（「include the path in discovery errors」这种是提交不是病）
const TITLE_SIGNAL = /(fail|bug|crash|broken|Cannot |无法|失败|报错|打不开|不生效|异常|卡住|崩溃|exception|EADDRINUSE|MODULE_NOT_FOUND)/i;
// B站评论区里多是夸、转述标题的，只收「我自己碰上了」那种
const META_COMMENT = /(推荐|这期|标题|视频|三连|在看|关注|讲得|学到了|收藏|点赞)/;

// 候选 → 最像哪条老病（先按题眼，再兜底）
const TOPIC = [
  [/EADDRINUSE|端口|占用|3000|3001/i, 'port-busy'],
  [/BOM/i, 'ws-bom'],
  [/duplicated mapping|parse error|JSON/i, 'json-half'],
  [/MODULE_NOT_FOUND|Cannot find package|Cannot find module/i, 'module-not-found'],
  [/export|is not a function|undefined/i, 'plugin-export-removed'],
  [/401|403|auth|登录|token/i, 'auth-failed'],
  [/recovery|损坏|profile/i, 'profile-recovery-quarantined'],
  [/crash|崩|重启|退出/i, 'host-exit-4294967295'],
  [/不生效|半截|重开|重启后才/i, 'half-loaded-after-install'],
];
function nearestCase(text) {
  for (const [re, id] of TOPIC) if (re.test(text)) return id;
  return '';
}

function biliHeaders() {
  try {
    const c = JSON.parse(readFileSync(BILI_CRED, 'utf8'));
    if (!c.sessdata) return null;
    return {
      cookie: `SESSDATA=${c.sessdata}; bili_jct=${c.bili_jct}; DedeUserID=${c.dedeuserid}`,
      'user-agent': UA,
      referer: 'https://www.bilibili.com/',
      accept: 'application/json',
    };
  } catch {
    return null;
  }
}

async function jget(url, headers) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(url, { headers, signal: ac.signal });
    return JSON.parse(await r.text());
  } finally {
    clearTimeout(t);
  }
}

async function harvest() {
  let db;
  try {
    db = JSON.parse(readFileSync(join(HEAL, 'cases.json'), 'utf8'));
  } catch {
    say('病例室外勤：病例库读不出来，跳过。');
    return 0;
  }
  let seen = {};
  try { seen = JSON.parse(readFileSync(HARVEST_SEEN, 'utf8')); } catch { /* 第一次跑 */ }
  const knownRe = db.cases
    .map((c) => { try { return new RegExp(c.patterns.join('|'), 'i'); } catch { return null; } })
    .filter(Boolean);
  const isKnown = (t) => knownRe.some((re) => re.test(t));
  const found = [];

  // 一、GitHub issue：最近 30 天，只收 issue（PR 多半是提交不是病），标题得带病信号
  const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  for (const q of ['dsh plugin error', 'deepseek harness error', 'cordis plugin error', 'dsh 插件 报错']) {
    try {
      const r = await jget(
        `https://api.github.com/search/issues?q=${encodeURIComponent(`${q} is:issue in:title,body created:>${since}`)}&sort=created&order=desc&per_page=8`,
        { accept: 'application/vnd.github+json', 'user-agent': 'dsh-selfheal' },
      );
      for (const it of r.items || []) {
        const key = `gh:${it.id}`;
        if (seen[key]) continue;
        const title = String(it.title || '');
        if (!TITLE_SIGNAL.test(title)) continue; // 标题不像病名的，正文再像也不收
        if (/^(test|docs|chore|feat|refactor|style|build|ci)[(:]/i.test(title)) continue; // 提交类不收
        const text = `${title}\n${it.body || ''}`.slice(0, 1200);
        if (isKnown(text)) continue;
        seen[key] = 1;
        found.push({
          src: `GitHub #${it.number} ${String(it.repository_url || '').split('/').slice(-2).join('/')}`,
          url: it.html_url,
          text: title,
          near: nearestCase(text),
        });
      }
    } catch { /* 网断了就跳过，不影响值班 */ }
  }

  // 一点五、Stack Overflow：公开 API、不用登录，英文那边先撞上的问题多半有答案
  for (const q of ['dsh plugin', 'deepseek harness', 'cordis plugin']) {
    try {
      const r = await jget(
        `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=creation&q=${encodeURIComponent(q)}&site=stackoverflow&pagesize=8`,
        { 'user-agent': 'dsh-selfheal' },
      );
      for (const it of r.items || []) {
        const key = `so:${it.question_id}`;
        if (seen[key]) continue;
        const title = String(it.title || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
        if (!TITLE_SIGNAL.test(title) || isKnown(title)) continue;
        seen[key] = 1;
        found.push({ src: `Stack Overflow #${it.question_id}`, url: it.link, text: title, near: nearestCase(title) });
      }
    } catch { /* 网断了就跳过 */ }
  }

  // 二、B站评论：病例库里出现过的 BV 号（新视频靠 DSH 里的刷B站补进来）
  const hd = biliHeaders();
  if (hd) {
    const bvs = new Set(['BV1abWt68E8P', 'BV1MmWR6AE5u']);
    for (const c of db.cases) {
      for (const m of String(c.source || '').matchAll(/BV[0-9A-Za-z]{10}/g)) bvs.add(m[0]);
    }
    for (const bv of bvs) {
      try {
        const v = await jget(`https://api.bilibili.com/x/web-interface/view?bvid=${bv}`, hd);
        const aid = v && v.data && v.data.aid;
        if (!aid) continue;
        const rp = await jget(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=1&ps=20&pn=1`, hd);
        for (const r of (rp && rp.data && rp.data.replies) || []) {
          const key = `bv:${r.rpid}`;
          const msg = String((r.content && r.content.message) || '').replace(/\s+/g, ' ').slice(0, 300);
          if (seen[key] || !msg || msg.length < 12) continue;
          if (!SIGNAL.test(msg) || isKnown(msg)) continue;
          if (META_COMMENT.test(msg)) continue; // 夸视频/复述标题的不算病例素材
          if (!/(我|咱|这边|本人)/.test(msg)) continue; // 只收「我自己碰上了」的
          seen[key] = 1;
          found.push({ src: `B站 ${bv} 评论`, url: `https://www.bilibili.com/video/${bv}`, text: msg, near: nearestCase(msg) });
        }
      } catch { /* 单条视频挂了不影响别的 */ }
    }
  } else {
    say('病例室外勤：没有 B站 凭据，这一趟只查了 GitHub。');
  }

  try { writeFileSync(HARVEST_SEEN, JSON.stringify(seen), 'utf8'); } catch {}

  const picked = found.slice(0, 8); // 一天最多报 8 条，多了看不过来
  if (!picked.length) {
    say('病例室外勤：没捞到新病。');
    return 0;
  }

  const lines = [`\n## ${new Date().toLocaleString('zh-CN')}（${picked.length} 条候选）\n`];
  picked.forEach((f, i) => {
    lines.push(`${i + 1}. [${f.src}] ${f.text}`);
    lines.push(`   链接：${f.url}`);
    if (f.near) lines.push(`   最像这条老病：${f.near}（\`--case ${f.near}\` 看它的治法）`);
    lines.push('');
  });
  try {
    if (!existsSync(HARVEST_MD)) {
      writeFileSync(HARVEST_MD, '# 待补病例（外勤捞回来的候选，回头补进 cases.json）\n', 'utf8');
    }
    appendFileSync(HARVEST_MD, lines.join('\n'), 'utf8');
  } catch (e) {
    say(`病例室外勤：捞到了 ${picked.length} 条，但写文件没成（${e.message}）。`);
    return picked.length;
  }
  say(`病例室外勤：捞到 ${picked.length} 条新候选，写进 ${basename(HARVEST_MD)} 了。`);
  // 捞完顺手过一遍筛子（只出意见，不改 cases.json）——筛子崩了不影响这一趟
  try {
    execFileSync(process.execPath, [join(HEAL, 'sieve.mjs')], { cwd: HEAL, stdio: 'ignore' });
  } catch { /* 筛子挂了就算了，下一趟再说 */ }
  return picked.length;
}

// 夜巡任务（每 2 小时静默扫一遍）丢了 → 照原样重建
function cureNightWatch() {
  const TASK = 'DSH-自愈夜巡';
  try {
    execFileSync('schtasks', ['/query', '/tn', TASK], { stdio: 'ignore' });
    return; // 还在
  } catch { /* 查不到就是没了 */ }
  const tr = `"${process.execPath}" "${join(HEAL, 'doctor.mjs')}" --brief --push`;
  try {
    execFileSync('schtasks', ['/create', '/tn', TASK, '/tr', tr, '/sc', 'MINUTE', '/mo', '120', '/f', '/it'], { stdio: 'ignore' });
    say(`药房：夜巡任务「${TASK}」不见了，重建好了（每 2 小时，没病不吭声）。`);
  } catch (e) {
    say(`药房：夜巡任务不见了，重建也没成（${String(e.message || e).split('\n')[0]}）——这个得你手动建。`);
  }
}

// 值班日志只增不减 → 过 1MB 就截到最近几百条，旧的整份存 backup
function rotateLogs() {
  const LIMIT = 1024 * 1024;
  const acts = [];
  for (const [file, keep] of [[join(HEAL, 'watch.log'), 400], [join(HEAL, 'history.jsonl'), 300]]) {
    if (!existsSync(file)) continue;
    const size = statSync(file).size;
    if (size < LIMIT) continue;
    const txt = readText(file, 50_000_000) ?? '';
    const lines = txt.split(/\r?\n/).filter((l) => l.trim());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dst = join(BACKUP_ROOT, stamp, basename(file));
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(file, dst);
    writeFileSync(file, lines.slice(-keep).join('\n') + '\n', 'utf8');
    acts.push({ what: `${basename(file)} 胀到 ${(size / 1048576).toFixed(1)}MB，截到最近 ${keep} 行，旧的整份存着`, backup: dst });
  }
  return acts;
}

// QQ 插件的 sessionId 指向一个不存在的会话 → 消息会投丢。只报，不猜着改。
function checkQqSession() {
  const cfg = parseJson(P.qqConfig);
  if (cfg.ok !== true) return [];
  const sid = cfg.value?.sessionId;
  if (!sid) return [{ what: 'QQ 插件没配 sessionId，消息投不出去——得你进去选一个会话', backup: null }];
  const bare = String(sid).replace(/^session-/, '');
  const base = join(ROOT, 'sessions');
  if (!existsSync(base)) return [];
  for (const ws of readdirSync(base, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    let subs = [];
    try { subs = readdirSync(join(base, ws.name), { withFileTypes: true }); } catch { continue; }
    if (subs.some((d) => d.isDirectory() && (d.name === sid || d.name === bare))) return []; // 找到了
  }
  return [{
    what: `QQ 插件的 sessionId（${String(sid).slice(0, 22)}…）在 sessions 里找不到对应会话，消息会投丢；这条我不猜着改，得你看一眼该指向哪个`,
    backup: null,
  }];
}

// —— 门诊：问一句，指个方向 ——
const CASES = {
  '1': { name: '界面 / 面板加载不出来', cause: '工作区索引坏了，或前端资源缺失', run: '--cure（去 BOM）→ 不行再看 storages\\workspace.json 还能不能解析' },
  '2': { name: '终端连不上、命令发不出去', cause: '端口没起、进程挂了', run: '--fix（拉 NapCat）；终端那条看日志里的 EADDRINUSE' },
  '3': { name: '启动就崩 / 反复重启', cause: '配置写坏、插件冲突', run: '--rescue（看崩溃日志尾部，给病源）' },
  '4': { name: '能跑，但某处怪怪的', cause: '多半是某个插件', run: '--scan 看哪项红，再翻坑本' },
  '5': { name: '说不上来', cause: '—', run: '直接扫一遍就行' },
};

// —— 体检中心（--checkup）：环境 / 插件版本门槛 / Git 卫生，只读 ——
const DEP = 'D:\\deepseek\\resources\\runtime\\primary-runtime\\dependencies';
const BIN = {
  node: `${DEP}\\node\\bin\\node.exe`,
  pnpmJs: `${DEP}\\pnpm\\bin\\pnpm.cjs`,
  python: `${DEP}\\python\\python.exe`,
};

function sh(cmd, args, timeout = 20_000) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function checkup() {
  say(`\n═══ 体检 · ${new Date().toLocaleString('zh-CN')} ═══`);

  say('\n▌ 环境（用 DSH 自带的那套，不看 PATH）');
  say(`  Node：${process.version}`);
  const pnpm = existsSync(BIN.pnpmJs) ? sh(BIN.node, [BIN.pnpmJs, '--version']) : null;
  say(`  pnpm：${pnpm ? `v${pnpm}（${BIN.pnpmJs}）` : '没找到内置的'}`);
  const py = existsSync(BIN.python) ? sh(BIN.python, ['-V']) : null;
  say(`  Python：${py || '没找到内置的'}`);

  say('\n▌ 插件声明的版本门槛');
  const pkg = parseJson(P.profilePkg);
  const bundles = pkg.ok ? (pkg.value?.dsh?.profile?.bundles || []) : [];
  let declared = 0;
  for (const b of bundles) {
    if (b.startsWith('@deepseek-ai/')) continue;
    const nm = `${ROOT}\\profiles\\desktop\\node_modules\\${b}\\package.json`;
    if (!existsSync(nm)) continue;
    let bp;
    try { bp = JSON.parse(readFileSync(nm, 'utf8')); } catch { continue; }
    const eng = bp?.engines?.dsh;
    const peer = bp?.peerDependencies?.['@deepseek-ai/dsh'] || bp?.peerDependencies?.dsh;
    if (!eng && !peer) continue;
    declared++;
    const pinned = /^[~^]?\d/.test(String(eng || peer));
    say(`  ${b}：engines=${eng || '-'} peer=${peer || '-'}${pinned ? ' ← 写死版本，宿主升级可能拒载' : ''}`);
  }
  if (!declared) say('  没有插件声明版本门槛（都不挑版本，就不在这卡）。');

  say('\n▌ Git 卫生');
  for (const dir of [`${ROOT}\\profiles\\desktop`, `${ROOT}\\.dsh\\工作区`, `${ROOT}\\.dsh\\工作区2`]) {
    const tag = dir.split('\\').pop();
    if (!existsSync(`${dir}\\.git`)) { say(`  ${tag}：不是 git 仓库，跳过`); continue; }
    const st = sh('git', ['-C', dir, 'status', '--porcelain']);
    if (st === null) { say(`  ${tag}：git 跑不动`); continue; }
    const lines = st ? st.split(/\r?\n/).filter(Boolean) : [];
    say(`  ${tag}：${lines.length ? `${lines.length} 个未提交改动` : '干净'}`);
    if (lines.length) say(`    ${lines.slice(0, 5).join('；')}`);
  }

  say('\n体检只读，不动任何东西。');
  return 0;
}

async function clinic() {
  say('\n═══ 门诊 · 问诊 ═══');
  say('哪里不舒服？');
  for (const [k, v] of Object.entries(CASES)) say(`  ${k}. ${v.name}`);
  const rl = createInterface({ input: stdin, output: stdout });
  const ans = (await new Promise((res) => rl.question('\n选一个（1-5）：', res))).trim();
  rl.close();
  const c = CASES[ans] || CASES['5'];
  say(`\n挂号：${c.name}`);
  say(`可能病源：${c.cause}`);
  say(`处方：${c.run}`);
  say('\n看完就去跑对应的命令；不动手也行，先把现场留着。\n');
  return 0;
}

// —— 病例室：把一条病的治疗过程整篇打出来 ——
function showCase(id) {
  let db;
  try {
    db = JSON.parse(readFileSync(join(ROOT, '.dsh', '工作区', 'selfheal', 'cases.json'), 'utf8'));
  } catch (e) {
    say('病例库读不出来：' + e.message);
    return 1;
  }
  if (!id) {
    say('用法：doctor.mjs --case <编号>；手上有这些病：');
    for (const c of db.cases) say(`  ${c.id}  ${c.symptom}`);
    return 0;
  }
  const q = String(id).toLowerCase();
  const c = db.cases.find((x) => x.id === q) || db.cases.find((x) => x.id.includes(q) || x.symptom.includes(String(id)));
  if (!c) {
    say(`没这条：${id}`);
    say('现有：' + db.cases.map((x) => x.id).join('、'));
    return 1;
  }
  say(`【${c.id}】${c.symptom}`);
  say(`病源：${c.cause}`);
  say(`能不能自动治：${c.auto || '不能，得人动手'}`);
  if (c.steps && c.steps.length) {
    say('治疗过程：');
    c.steps.forEach((s, i) => say(`  ${i + 1}. ${s}`));
  } else if (c.fix) {
    say(`修法：${c.fix}`);
  }
  if (c.human) say(`人要做：${c.human}`);
  if (c.source) say(`出处：${c.source}`);
  return 0;
}

async function main() {
  if (process.argv.includes('--case')) {
    const i = process.argv.indexOf('--case');
    process.exit(showCase(process.argv[i + 1]));
  }
  if (process.argv.includes('--clinic')) {
    const code = await clinic();
    process.exit(code);
  }
  if (process.argv.includes('--checkup')) {
    const code = checkup();
    process.exit(code);
  }
  if (process.argv.includes('--harvest')) {
    const n = await harvest();
    if (n && PUSH) await pushQQ(`病例室：今天从 B站/GitHub 捞到 ${n} 条新候选，写进 待补病例.md 了，回头补成病例。`);
    process.exit(0);
  }
  if (QUIET) { // 夜巡：每两小时扫一遍，没病不吭声，同一个病不重复报
    await scan();
    const bad = results.filter((r) => !r.ok);
    const stamp = new Date().toLocaleString('zh-CN');
    try { appendFileSync(join(HEAL, '夜巡.log'), `${stamp} ${bad.length ? '病：' + bad.map((r) => r.name).join('、') : '干净'}\n`, 'utf8'); } catch {}
    if (!bad.length) process.exit(0);
    const stFile = join(HEAL, '夜巡状态.json');
    let st = {};
    try { st = JSON.parse(readFileSync(stFile, 'utf8')); } catch {}
    const now = bad.map((r) => r.name).sort().join(',');
    if (st.last === now) process.exit(0); // 这病已经报过，没变就不吵
    try { writeFileSync(stFile, JSON.stringify({ last: now, at: new Date().toISOString() }, null, 2), 'utf8'); } catch {}
    if (PUSH) {
      await pushQQ(`夜巡：${bad.map((r) => r.name).join('、')} 不对了。\n${bad.map((r) => `· ${r.name}：${r.fix || r.cause || '看 watch.log'}`).join('\n')}`);
    } else {
      console.log(`夜巡：${bad.map((r) => r.name).join('、')} 不对了。`);
    }
    process.exit(0);
  }
  await scan();
  const firstBad = results.filter((r) => !r.ok).map((r) => r.name);
  const actions = []; // 这次值班动过的手，复诊单子上要写清楚

  if (CURE && !DRY) {
    const acts = [];
    const c = cureWorkspaceBom();
    if (c) acts.push(c);
    acts.push(...cureBrokenJson());
    acts.push(...cureBrokenBundles());
    acts.push(...(await cureStalePorts()));
    acts.push(...rotateLogs());
    acts.push(...checkQqSession());
    cureDutyTask(); // 任务丢了会自己 say 一句，不算治病
    cureNightWatch(); // 夜巡任务也一样
    if (acts.length) {
      for (const a of acts) say(`药房：${a.what}${a.backup ? `（备份在 ${a.backup}）` : ''}`);
      actions.push(...acts.map((a) => a.what));
      if (acts.some((a) => a.backup)) {
        results.length = 0;
        await scan();
      }
    } else {
      say('药房：没有能自动下手的地方，不硬动。');
    }
  }
  let code;
  if (RESCUE) {
    if (APPLY) {
      code = rescueApply();
      if (lastApplyFixed > 0) actions.push(`从好快照还原坏配置（${lastApplyFixed} 处）`);
    } else {
      code = await rescue();
    }
  } else {
    code = report();
    if (code === 0) saveGood();
    if (FIX && logLines.some((l) => l.includes('已自动去拉'))) actions.push('拉起 NapCat');
  }

  // —— 复诊：这次动过手，就等一会儿再看一遍。治好了才算出院 ——
  let recheck = null;
  if (actions.length && LOG && !DRY) {
    const wait = Math.max(0, Number(process.env.DOCTOR_RECHECK_SEC ?? 30));
    say(`\n复诊：动过手了，等 ${wait} 秒再扫一遍…`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    results.length = 0;
    await scan();
    code = report();
    if (code === 0) saveGood();
    const after = results.filter((r) => !r.ok).map((r) => r.name);
    recheck = { at: new Date().toLocaleString('zh-CN'), before: firstBad, actions, after, wait };
    say(after.length
      ? `复诊：还剩 ${after.length} 处没好——${after.join('、')}`
      : '复诊：好了，这次是真出院。');
  }

  if (LOG) {
    const healDir = `${ROOT}\\.dsh\\工作区\\selfheal`;
    try { mkdirSync(healDir, { recursive: true }); } catch { /* 建不出目录就交给下面各自报错 */ }
    const bad = results.filter((r) => !r.ok);
    const at = new Date().toLocaleString('zh-CN');
    try {
      const f = `${healDir}\\watch.log`;
      let prev = existsSync(f) ? readFileSync(f, 'utf8') : '';
      let all = prev + logLines.join('\n') + '\n';
      if (all.length > 400_000) all = all.slice(-300_000);
      writeFileSync(f, all);
    } catch { /* 日志写不进去也不影响结论 */ }

    // 急件：有错就留一张人看得懂的单子，扫干净就撤掉——值班的意义是让主人一眼看见
    try {
      const urgent = `${healDir}\\急件.txt`;
      if (bad.length) {
        const lines = [
          `自愈值班 · ${at} 扫到 ${bad.length} 处问题`,
          '',
          ...bad.map((r) => `· ${r.name}\n  病源：${r.cause || '未知'}\n  修法：${r.fix || '看 watch.log'}`),
          '',
          '怎么办：双击桌面「DSH体检.bat」看全文；或者把这张单子直接发给鱼丸。',
          '',
        ];
        writeFileSync(urgent, lines.join('\n'));
      } else if (existsSync(urgent)) {
        writeFileSync(urgent, `自愈值班 · ${at} 复查：已经没有问题了。\n`);
      }
    } catch { /* 急件写不进去也不影响结论 */ }

    // 复诊单：这次动过手才重写；没动手就留上一份，方便回看
    if (recheck) {
      try {
        const rp = `${healDir}\\复诊.txt`;
        writeFileSync(rp, [
          `自愈复诊 · ${recheck.at}`,
          '',
          `第一次扫到：${recheck.before.length ? recheck.before.join('、') : '没病'}`,
          `手动了这些：`,
          ...recheck.actions.map((a) => `  · ${a}`),
          '',
          `等 ${recheck.wait} 秒再看：${recheck.after.length ? `还剩 ${recheck.after.join('、')}` : '好了，都干净了'}`,
          '',
        ].join('\n'));
      } catch { /* 复诊单写不进去不影响结论 */ }
    }

    // 报告：一份不依赖 DSH 的静态页，双击就能看。
    // 优先写在工具自己所在的目录（发行版用户一打开就是它）；写不进去才退回数据根。
    try {
      const html = buildReportHtml(bad, at, recheck);
      let wrote = null;
      for (const dir of [`${HERE}`, healDir]) {
        try { writeFileSync(`${dir}\\自愈报告.html`, html); wrote = `${dir}\\自愈报告.html`; break; } catch { /* 换下一个位置 */ }
      }
      if (wrote) say(`报告：${wrote}`);
      else say('（报告没写出来：两个位置都写不进）');
    } catch (e) {
      say(`（报告没写出来：${e.message}）`);
    }

    // 推送：每天一条，干净就说干净，有病就点名；动过手的把复诊结果也带上
    if (PUSH) {
      const touched = recheck ? `；动了 ${recheck.actions.length} 下手，复诊${recheck.after.length ? `还剩 ${recheck.after.length} 处` : '已经好了'}` : '';
      const msg = bad.length
        ? `自愈值班 ${at.slice(0, 12)}：扫到 ${bad.length} 处——${bad.map((r) => r.name).join('、')}${touched}。报告在 DSH自愈医院文件夹里`
        : `自愈值班 ${at.slice(0, 12)}：七项全绿，没事${touched}。`;
      await pushQQ(msg);
    }
  }
  process.exit(code);
}

async function pushQQ(text) {
  const url = process.env.DOCTOR_QQ_API || 'http://127.0.0.1:3000/send_private_msg';
  const uid = Number(process.env.DOCTOR_QQ_UID || 3539426436);
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: uid, message: text }),
      signal: ac.signal,
    });
    clearTimeout(timer);
    const j = await r.json().catch(() => ({}));
    say(`通知：${j.status === 'ok' ? '已推送给主人' : `推送被拒（${j.wording || j.message || r.status}）`}`);
  } catch (e) {
    say(`通知：没推成（${e.message}）——NapCat 不在或端口变了，不影响扫描结论`);
  }
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildReportHtml(bad, at, recheck = null) {
  let history = [];
  try {
    const hf = `${ROOT}\\.dsh\\工作区\\selfheal\\history.jsonl`;
    if (existsSync(hf)) {
      const txt = readFileSync(hf, 'utf8');
      history = txt.slice(-20_000).trim().split('\n').slice(-8).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
    }
  } catch { /* 没病史也照出报告 */ }

  let cases = [];
  try {
    cases = JSON.parse(readFileSync(`${ROOT}\\.dsh\\工作区\\selfheal\\cases.json`, 'utf8').replace(/^\uFEFF/, '')).cases || [];
  } catch { /* 病例库读不到就不列 */ }

  const verdict = results.length === 0
    ? { cls: 'warn', text: '这次没扫成，看日志' }
    : bad.length
      ? { cls: 'bad', text: `扫到 ${bad.length} 处问题` }
      : { cls: 'good', text: '七项全绿，没事' };

  const rows = results.map((r) => `<tr><td class="${r.ok ? 'ok' : 'no'}">${r.ok ? '✅' : '❌'}</td><td>${esc(r.name)}</td><td>${esc(r.detail)}</td></tr>`).join('');

  const badBlock = bad.length ? `<section class="card badbox"><h2>要修的</h2>${bad.map((r) => `<div class="item"><div class="who">${esc(r.name)}</div><div class="k">病源</div><div>${esc(r.cause || '未知')}</div><div class="k">修法</div><div>${esc(r.fix || '看 watch.log')}</div></div>`).join('')}</section>` : '';

  const recheckBlock = recheck ? `<section class="card"><h2>复诊</h2>
<div class="k">第一次扫到</div><div>${esc(recheck.before.join('、') || '没病')}</div>
<div class="k">手动了这些</div><ul class="acts">${recheck.actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
<div class="k">等 ${recheck.wait} 秒再看</div><div class="${recheck.after.length ? 'no' : 'ok'}"><b>${recheck.after.length ? `还剩 ${esc(recheck.after.join('、'))}` : '好了，都干净了'}</b></div>
</section>` : '';

  const histRows = history.map((h) => `<tr><td>${esc(new Date(h.at).toLocaleString('zh-CN'))}</td><td class="${h.ok ? 'ok' : 'no'}">${h.ok ? '干净' : '有问题'}</td><td>${esc((h.bad || []).map((b) => b.name).join('、') || '—')}</td></tr>`).join('');

  const caseItems = cases.map((c) => `<details><summary>${esc(c.symptom)}</summary><p><b>病源</b>：${esc(c.cause)}</p><p><b>修法</b>：${esc(c.fix || c.run)}</p>${c.steps && c.steps.length ? `<ol class="steps">${c.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}${c.human ? `<p><b>人要做</b>：${esc(c.human)}</p>` : ''}${c.source ? `<p class="src">出自：${esc(c.source)}</p>` : ''}</details>`).join('');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>自愈医院 · 报告</title>
<style>
:root{color-scheme:light dark}
body{font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif;margin:0;padding:24px;background:#f6f7f9;color:#1b1f24}
.wrap{max-width:820px;margin:0 auto}
h1{font-size:20px;margin:0 0 4px}
.sub{color:#6b7280;font-size:13px;margin-bottom:18px}
.card{background:#fff;border-radius:12px;padding:18px 20px;margin:14px 0;box-shadow:0 1px 3px rgba(0,0,0,.07)}
h2{font-size:15px;margin:0 0 10px}
.verdict{font-size:17px;font-weight:600;padding:14px 18px;border-radius:12px;margin-bottom:16px}
.good{background:#e7f7ec;color:#12703a}
.badbox{background:#fff5f5}
.warn{background:#fff8e1;color:#8a6d00}
.ok{color:#12703a}.no{color:#c0392b}
table{width:100%;border-collapse:collapse}
td,th{padding:7px 8px;border-bottom:1px solid #eceff3;vertical-align:top;text-align:left;font-size:14px}
th{color:#6b7280;font-weight:500;font-size:12px;text-transform:none}
.item{margin:12px 0;padding-bottom:10px;border-bottom:1px dashed #e5e7eb}
.who{font-weight:600;color:#c0392b;margin-bottom:4px}
.k{color:#6b7280;font-size:12px;margin-top:6px}
.acts{margin:4px 0 0;padding-left:22px}
details{padding:8px 0;border-bottom:1px solid #eceff3}
.steps{margin:4px 0 8px;padding-left:22px}.steps li{margin:2px 0}
summary{cursor:pointer;font-size:14px}
.src{color:#9ca3af;font-size:12px}
footer{color:#9ca3af;font-size:12px;text-align:center;margin:22px 0 8px}
</style></head><body><div class="wrap">
<h1>🏥 自愈医院 · 体检报告</h1>
<div class="sub">${esc(at)} · 不依赖 DSH，什么时候都能打开</div>
<div class="verdict ${verdict.cls}">${esc(verdict.text)}</div>
<section class="card"><h2>这次的七项</h2><table><tr><th></th><th>项</th><th>结果</th></tr>${rows || '<tr><td colspan="3">没扫到东西</td></tr>'}</table></section>
${badBlock}
${recheckBlock}
${taskTableHtml()}
<section class="card"><h2>最近几次</h2><table><tr><th>时间</th><th>结果</th><th>错在哪</th></tr>${histRows || '<tr><td colspan="3">还没有记录</td></tr>'}</table></section>
<section class="card"><h2>病例库（${cases.length} 条）</h2>${caseItems || '<p>没读到病例库</p>'}</section>
${harvestBlockHtml()}
<footer>鱼丸的自愈医院 · 每次值班都会刷新这一页</footer>
</div></body></html>`;
}

// 报告里挂一块「值班表」：三个计划任务在不在、下次几点跑
function taskTableHtml() {
  const names = ['DSH-自愈值班-每日', 'DSH-自愈夜巡', 'DSH-病例外勤'];
  const rows = names.map((n) => {
    try {
      const out = execFileSync('schtasks', ['/query', '/tn', n, '/fo', 'list', '/v'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString('utf8');
      const next = (/Next Run Time:\s*(.+)/.exec(out) || [])[1] || '—';
      const st = (/Status:\s*(.+)/.exec(out) || [])[1] || '—';
      const ok = /Ready|Running/i.test(st);
      return `<tr><td>${esc(n)}</td><td class="${ok ? 'ok' : 'no'}">${esc(st.trim())}</td><td>${esc(next.trim())}</td></tr>`;
    } catch {
      return `<tr><td>${esc(n)}</td><td class="no">不见了</td><td>—</td></tr>`;
    }
  }).join('');
  return `<section class="card"><h2>值班表</h2><table><tr><th>任务</th><th>状态</th><th>下次跑</th></tr>${rows}</table></section>`;
}

// 报告里挂一块「外勤今天捞到啥」，省得她翻文件
function harvestBlockHtml() {
  try {
    const t = readFileSync(join(HEAL, '待补病例.md'), 'utf8');
    const idx = t.lastIndexOf('\n## ');
    if (idx < 0) return '';
    const sec = t.slice(idx + 1);
    const hits = sec.split('\n').filter((l) => /^\d+\. \[/.test(l));
    if (!hits.length) return '';
    const head = sec.split('\n')[0].replace(/^## /, '');
    return `<section class="card"><h2>外勤候选（${hits.length} 条）</h2><div class="sub">${esc(head)} · 全文在 selfheal\\待补病例.md</div>${hits.map((l) => `<div class="item" style="border:none">${esc(l.replace(/^\d+\. /, ''))}</div>`).join('')}</section>${sieveBlockHtml()}`;
  } catch { return ''; }
}

// 报告里再挂一块「筛子怎么说」：哪条能进库、哪条先放着，都是一眼能看的
function sieveBlockHtml() {
  try {
    const t = readFileSync(join(HEAL, '待补病例-筛过.md'), 'utf8');
    const idx = t.lastIndexOf('\n## ');
    if (idx < 0) return '';
    const sec = t.slice(idx + 1);
    const lines = sec.split('\n');
    const head = lines[0].replace(/^## /, '');
    const rows = lines
      .filter((l) => /^\d+\. 【/.test(l))
      .map((l) => {
        const m = l.match(/^\d+\. 【(.+?)】(.+)$/);
        if (!m) return '';
        const tone = m[1] === '收录' ? 'ok' : m[1] === '不收' ? 'no' : '';
        return `<tr><td class="${tone}">${esc(m[1])}</td><td>${esc(m[2].trim())}</td></tr>`;
      })
      .filter(Boolean)
      .join('');
    if (!rows) return '';
    const sum = lines.find((l) => l.startsWith('小计：')) || '';
    return `<section class="card"><h2>筛子怎么看</h2><div class="sub">${esc(head)}${sum ? ' · ' + esc(sum) : ''}</div><table><tr><th>判</th><th>候选</th></tr>${rows}</table></section>`;
  } catch { return ''; }
}

main().catch((e) => {
  console.error('扫描自己崩了：', e.message);
  process.exit(2);
});
