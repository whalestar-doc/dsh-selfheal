// 病例室·筛选器 v1
// 用法：D:\node.exe sieve.mjs            → 筛「待补病例.md」里最新一批候选，打印表 + 追加到 待补病例-筛过.md
//       D:\node.exe sieve.mjs --all      → 把整份候选池重新过一遍
//       D:\node.exe sieve.mjs --dry      → 只打印，不写文件
// 只出意见，绝不改 cases.json（她的规矩：不能治错，宁可不动）。

import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HEAL = dirname(fileURLToPath(import.meta.url));
const POOL = join(HEAL, "待补病例.md");
const OUT = join(HEAL, "待补病例-筛过.md");
const CASES = join(HEAL, "cases.json");
const ALL = process.argv.includes("--all");
const DRY = process.argv.includes("--dry");

// ---------- 病例库：拿来做查重 ----------
const db = JSON.parse(readFileSync(CASES, "utf8"));
const known = db.cases.map((c) => {
  const text = `${c.id} ${c.symptom || ""} ${(c.patterns || []).join(" ")} ${c.cause || ""}`;
  let re = null;
  try { re = new RegExp((c.patterns || []).join("|"), "i"); } catch { /* 坏正则跳过 */ }
  return { id: c.id, text, re, toks: toks(text) };
});

function toks(s) {
  const out = new Set();
  const low = String(s)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")        // URL 不算词
    .replace(/`[^`]*`/g, " ");              // 反引号里的代码片段不算词
  for (const w of low.match(/[a-z][a-z0-9_-]{3,}/g) || []) out.add(w);
  const cjk = low.replace(/[^\u4e00-\u9fa5]/g, "");
  for (let i = 0; i < cjk.length - 1; i++) out.add(cjk.slice(i, i + 2));
  return out;
}
function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const t of a) if (b.has(t)) hit++;
  return hit / Math.min(a.size, b.size);
}

// ---------- 规则 ----------
const NOISE = /(构建失败|build fail|release|bump|chore|no description|^v?\d+\.\d+\.\d+$|^\s*更新|^\s*升级到)/i;
const EVIDENCE = /(`[^`]+`|\berror\b|\bexception\b|failed to|cannot |E[A-Z]{4,}|HTTP \d{3}|code[ =:-]{0,2}-?\d+|ECONN|EPIPE|ENOENT|EACCES|TypeError|ReferenceError)/i;
const PLUGIN_BUG = /(插件(自己的|侧)?(bug|问题|检查过严)|作者(修|更|发)|等作者|插件版本|升级到(修复|新)版|该插件|plugin (author|side)|回退\s*\d+\.\d+)/i;
const NEED_REPRO = /(复现|没给|没写清|信息不够|不清楚|疑似)/i;

function judge(item) {
  const t = item.title;
  const body = item.body || "";
  const all = `${t}\n${body}`;
  const ev = (all.match(EVIDENCE) || []).length;
  const hasEv = EVIDENCE.test(all);

  // 1. 噪音：标题本身就是构建/发布类，正文再热闹也不是病
  if (NOISE.test(t)) return { verdict: "不收", why: "噪音：标题是构建/发布/版本类，不是能治的病" };

  // 2. 查重（先用老病例的正则，再算词重叠）
  const myToks = toks(all);
  let best = null;
  for (const k of known) {
    const pat = k.re && k.re.test(all);
    const ov = overlap(myToks, k.toks);
    const score = (pat ? 0.6 : 0) + ov;
    if (!best || score > best.score) best = { ...k, score, pat, ov };
  }
  if (best && best.score >= 0.34) {
    return { verdict: "并入", why: `与已有病例 ${best.id} 重叠（${best.pat ? "正则命中" : "词重叠 " + best.ov.toFixed(2)}）` , near: item.near };
  }

  // 3. 信息不足
  if (!hasEv) return { verdict: "待复现", why: "没有可抠的报错原文，先留着等复现或被别人补上" };
  if (NEED_REPRO.test(all) && ev < 2) return { verdict: "待复现", why: "提了但没说清，先等复现" };

  // 4. 插件自己的 bug（我们侧修不了）
  if (PLUGIN_BUG.test(all)) return { verdict: "不收", why: "插件作者侧的问题，DSH 这边修不了，升版本会过时" };

  // 5. 收录
  const why = ev >= 2 ? `有 ${ev} 处报错原文，且跟 50 条都不重复` : "有报错原文、不重复";
  return { verdict: "收录", why };
}

// ---------- 解析候选池 ----------
const raw = readFileSync(POOL, "utf8");
const lines = raw.split(/\r?\n/);
const batches = [];
let cur = null;
for (const line of lines) {
  if (/^##\s+/.test(line)) {
    cur = { head: line.replace(/^##\s+/, "").trim(), items: [] };
    batches.push(cur);
    continue;
  }
  const m = line.match(/^(\d+)\.\s+\[(.+?)\]\s+(.+)$/);
  if (m && cur) {
    cur.items.push({ no: Number(m[1]), src: m[2], title: m[3].replace(/^#+\s*/, "").trim(), body: "" });
    continue;
  }
  if (cur && cur.items.length) {
    const last = cur.items[cur.items.length - 1];
    // 链接 / 「最像这条老病」是外勤自己加的元数据，不进判据（里面有反引号和 URL，会把报错计数灌水）
    if (/^\s*(链接|最像)/.test(line.trim())) continue;
    if (/^\s{2,}/.test(line)) last.body += line.trim() + "\n";
  }
}
const todo = (ALL ? batches : batches.filter((b) => /候选/.test(b.head) && !/筛|已办/.test(b.head)).slice(-1))
  .filter((b) => b.items.length);

if (!todo.length) {
  console.log("候选池里没有待筛的批次（用 --all 可以整份重过）。");
  process.exit(0);
}

// ---------- 出结果 ----------
const out = [];
let nOk = 0, nMerge = 0, nWait = 0, nNo = 0;
for (const b of todo) {
  out.push(`\n## ${new Date().toLocaleString("zh-CN")} 筛「${b.head}」（${b.items.length} 条）\n`);
  for (const it of b.items) {
    const r = judge(it);
    if (r.verdict === "收录") nOk++;
    else if (r.verdict === "并入") nMerge++;
    else if (r.verdict === "待复现") nWait++;
    else nNo++;
    out.push(`${it.no}. 【${r.verdict}】${it.title}`);
    out.push(`   ${r.why}`);
    if (r.near) out.push(`   （外勤原判：最像 ${r.near}）`);
    out.push("");
  }
  out.push(`小计：收录 ${nOk} / 并入 ${nMerge} / 待复现 ${nWait} / 不收 ${nNo}\n`);
}

const text = out.join("\n");
console.log(text);
if (!DRY) {
  const head = existsSync(OUT) ? "" : "# 病例候选 · 筛过的（筛子只出意见，进不进 cases.json 还要人点头）\n";
  appendFileSync(OUT, head + text, "utf8");
  console.log(`\n已追加到 ${OUT}`);
}
console.log(`合计：收纳 ${nOk} / 并入 ${nMerge} / 待复现 ${nWait} / 不收 ${nNo}`);
