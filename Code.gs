/**
 * 車城國小｜拒菸拒檳小劇場 — GAS 後端（智慧路由：GET=JSONP、POST=text/plain）
 * 版本：v1.3（2026-12-28）全班同時登入、存檔不再排隊等同一把鎖
 *   v1.0（2026-12-13）初版
 *
 * 安裝步驟：
 *  1. 建立 Google 試算表，命名「車城國小｜拒菸拒檳小劇場」
 *  2. 擴充功能 → Apps Script，專案也命名「車城國小｜拒菸拒檳小劇場」，貼上本檔全部內容
 *  3. 執行 setupDatabase()（第一次會要求授權）→ 建好 Students、Config 兩個工作表
 *  4. 到 Config 工作表修改：teacherPwd（教師密碼）、videoUrl（宣導影片網址）、eduName（專屬 e度名稱）、galleryFolder（作品畫廊資料夾）
 *  5. 部署 → 新增部署作業 → 網頁應用程式：執行身分「我」、存取權「所有人」
 *  6. 把 Web App 網址貼到 index.html 的 DEFAULT_GAS_URL
 *  ⚠️ 之後改了程式：管理部署作業 → 編輯 → 版本選「新版本」→ 部署（網址不變）
 */

const SYSTEM_NAME = '車城國小｜拒菸拒檳小劇場';
const BACKEND_VERSION = 'v1.3';
const TOTAL_STEPS = 5;
const XP_PER_STEP = 100;
const MAX_FIELD_LEN = 20000;
const TZ = 'Asia/Taipei';
const SAVE_DEADLINE_MS = 60000; // 一次存檔卡超過這個時間就放棄寫入，避免很久以前的內容蓋掉新的

const STUDENT_HEADERS = ['account', 'name', 'step', 'xp', 'completed',
  'quiz',
  'eduQuestion', 'eduAnswer', 'eduVerify', 'eduVerifyWhy',
  'tactics', 'myRefusal',
  'partnerName', 'role', 'scene', 'storyTitle', 'panels',
  'canvaTitle', 'canvaDone', 'familyCard', 'peerGroup', 'peerPraise',
  'reflect1', 'reflect2', 'reflect3',
  'createdAt', 'updatedAt'];

// 學生可以用 saveProgress 寫入的欄位
const EDITABLE_FIELDS = ['quiz', 'eduQuestion', 'eduAnswer', 'eduVerify', 'eduVerifyWhy',
  'tactics', 'myRefusal', 'partnerName', 'role', 'scene', 'storyTitle', 'panels',
  'canvaTitle', 'canvaDone', 'familyCard', 'peerGroup', 'peerPraise',
  'reflect1', 'reflect2', 'reflect3'];

const CONFIG_DEFAULTS = [
  ['teacherPwd', 'cc2026', '教師主控台密碼（請務必修改）'],
  ['minReflectChars', '20', '心得每題最少字數'],
  ['videoUrl', '', '第一關宣導影片的 YouTube 網址（空白時只顯示知識卡）'],
  ['videoStart', '0', '影片從第幾秒開始（例如 1 分 30 秒填 90）'],
  ['videoEnd', '0', '影片播到第幾秒停止（0 = 播到結束）'],
  ['videoTitle', '', '影片名稱（選填）'],
  ['eduName', '拒菸拒檳健康顧問 洋蔥寶寶（車城國小）', '因材網專屬 e度名稱（顯示給學生看）'],
  ['galleryUrl', 'https://st887105.github.io/20261129/', '第五關「學生作品畫廊」網址'],
  ['galleryFolder', '（請填作品畫廊的資料夾名稱）', '學生上傳時要選的資料夾名稱']
];
const PUBLIC_CONFIG_KEYS = ['minReflectChars', 'videoUrl', 'videoStart', 'videoEnd', 'videoTitle', 'eduName', 'galleryUrl', 'galleryFolder']; // teacherPwd 絕不回傳

/* ===================== 路由 ===================== */
function doGet(e) {
  const p = (e && e.parameter) || {};
  let result;
  try { result = route(p); } catch (err) { result = errorResult(err); }
  const json = JSON.stringify(result);
  const cb = p.callback;
  if (cb && /^[A-Za-z0-9_]+$/.test(cb)) {
    return ContentService.createTextOutput(cb + '(' + json + ')').setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  let result;
  try {
    const data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    result = route(data);
  } catch (err) { result = errorResult(err); }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

// 系統忙碌（鎖定逾時、試算表服務逾時）時回 busy，前端會自己等一下再試，不把原始錯誤丟給學生看
function errorResult(err) {
  const msg = String(err && err.message || err);
  if (/鎖定|逾時|lock|timed? ?out|timeout|server error|internal error|內部錯誤|伺服器錯誤|Service (Spreadsheets|error)|服務/i.test(msg)) {
    return { ok: false, busy: true, error: '系統現在比較忙，請稍等一下', detail: msg.slice(0, 200) };
  }
  return { ok: false, error: msg };
}

function route(p) {
  switch (p.action) {
    case 'ping': return { ok: true, version: BACKEND_VERSION };
    case 'getConfig': return { ok: true, config: publicConfig() };
    case 'login': return login(p.account, p.name);
    case 'saveProgress': return saveProgress(p);
    case 'getStudents':
      if (!checkPwd(p.pwd)) return { ok: false, error: '教師密碼錯誤' };
      return { ok: true, data: allStudents() };
    case 'resetStudent':
      if (!checkPwd(p.pwd)) return { ok: false, error: '教師密碼錯誤' };
      return resetStudent(p.account);
    default: return { ok: false, error: '未知的動作：' + p.action };
  }
}

/* ===================== 試算表工具 ===================== */
function getSS() {
  const id = PropertiesService.getScriptProperties().getProperty('SS_ID');
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) {} }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('找不到試算表，請先在試算表中執行 setupDatabase()');
  return ss;
}
function studentSheet() {
  const sh = getSS().getSheetByName('Students');
  if (!sh) throw new Error('找不到 Students 工作表，請先執行 setupDatabase()');
  return sh;
}
function headerMap(sh) {
  const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const m = {};
  h.forEach((k, i) => { if (k) m[String(k).trim()] = i; });
  return { list: h, map: m };
}
function fmtDate(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  return v === null || v === undefined ? '' : String(v);
}
function now() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }

function rowToStudent(row, hm) {
  const s = {};
  STUDENT_HEADERS.forEach(k => {
    const i = hm.map[k];
    s[k] = i === undefined ? '' : row[i];
  });
  s.account = String(s.account || '');
  s.name = String(s.name || '');
  s.step = Math.max(1, Number(s.step) || 1);
  s.xp = Number(s.xp) || 0;
  s.completed = s.completed === true || String(s.completed).toUpperCase() === 'TRUE';
  STUDENT_HEADERS.forEach(k => { if (['step', 'xp', 'completed'].indexOf(k) < 0 && typeof s[k] !== 'string') s[k] = fmtDate(s[k]); });
  return s;
}
function findRow(sh, hm, account) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const vals = sh.getRange(2, hm.map.account + 1, last - 1, 1).getValues();
  for (let i = 0; i < vals.length; i++) if (String(vals[i][0]).trim().toLowerCase() === account) return i + 2;
  return -1;
}
function readStudent(sh, hm, rowNo) {
  return rowToStudent(sh.getRange(rowNo, 1, 1, hm.list.length).getValues()[0], hm);
}
function writeStudent(sh, hm, rowNo, s) {
  const row = hm.list.map(k => {
    if (!k) return '';
    const v = s[k];
    return v === undefined || v === null ? '' : v;
  });
  sh.getRange(rowNo, 1, 1, row.length).setValues([row]);
}
function normAccount(a) { return String(a || '').trim().toLowerCase().replace(/@.*$/, ''); }
function withLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ===================== 設定 ===================== */
function readConfig() {
  const sh = getSS().getSheetByName('Config');
  const cfg = {};
  CONFIG_DEFAULTS.forEach(r => cfg[r[0]] = r[1]);
  if (!sh || sh.getLastRow() < 2) return cfg;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(r => { if (r[0]) cfg[String(r[0]).trim()] = String(r[1]); });
  return cfg;
}
function publicConfig() {
  const c = readConfig(), out = {};
  PUBLIC_CONFIG_KEYS.forEach(k => out[k] = c[k]);
  return out;
}
function checkPwd(pwd) { return !!pwd && String(pwd) === String(readConfig().teacherPwd); }

/* ===================== 學生 =====================
 * 登入與存檔都「不」使用整個系統共用的鎖。
 * 原因（2026-12-28 課堂）：所有人共用一把鎖時，只要其中一次執行卡住，全班都要等它，等超過 20 秒就全部失敗。
 * 為什麼不用鎖也安全：
 *  1. 每位學生一列，不同學生寫不同列，不會互相影響。
 *  2. 新學生用 appendRow（Google 保證不會兩個人寫到同一列）；同一帳號同時登入兩次時，以最上面那一列為準。
 *  3. 同一位學生的存檔帶有順序號碼（sid + seq），晚到的舊存檔不會蓋掉新的。
 */
function login(account, name) {
  account = normAccount(account);
  name = String(name || '').trim().slice(0, 20);
  if (!/^ptc[a-z0-9]+$/.test(account)) return { ok: false, error: '帳號必須是 ptc 開頭的學校帳號' };
  if (!name) return { ok: false, error: '請輸入姓名' };
  const sh = studentSheet(), hm = headerMap(sh);
  let rowNo = findRow(sh, hm, account);
  if (rowNo < 0) rowNo = createStudent(sh, hm, account, name);
  if (rowNo < 0) return { ok: false, busy: true, error: '系統現在比較忙，請稍等一下' };
  return { ok: true, student: readStudent(sh, hm, rowNo) };
}

function createStudent(sh, hm, account, name) {
  if (sh.getMaxRows() - sh.getLastRow() < 5) addSpareRows(sh);
  const t = now();
  const s = { account: account, name: name, step: 1, xp: 0, completed: false, createdAt: t, updatedAt: t };
  sh.appendRow(hm.list.map(k => (k && s[k] !== undefined) ? s[k] : ''));
  SpreadsheetApp.flush();
  // 同一帳號同時登入兩次：保留最上面那一列，把後面多出來的空白新列清掉（不刪列，避免其他人的列號跑掉）
  const rows = findRows(sh, hm, account);
  for (let i = 1; i < rows.length; i++) {
    const d = readStudent(sh, hm, rows[i]);
    if (d.account === account && d.step === 1 && d.xp === 0 && !EDITABLE_FIELDS.some(k => d[k])) {
      sh.getRange(rows[i], 1, 1, hm.list.length).clearContent();
    }
  }
  return rows.length ? rows[0] : -1;
}
function findRows(sh, hm, account) {
  const last = sh.getLastRow(), out = [];
  if (last < 2) return out;
  sh.getRange(2, hm.map.account + 1, last - 1, 1).getValues().forEach((r, i) => {
    if (String(r[0]).trim().toLowerCase() === account) out.push(i + 2);
  });
  return out;
}
function addSpareRows(sh) {
  withLock(() => {
    if (sh.getMaxRows() - sh.getLastRow() >= 5) return;
    const from = sh.getMaxRows();
    sh.insertRowsAfter(from, 100);
    sh.getRange(from + 1, 1, 100, sh.getMaxColumns()).setNumberFormat('@');
  });
}

/* 存檔順序：同一個分頁（sid）每次存檔號碼（seq）+1，記在快取。看過更新的號碼，就不寫舊的。 */
function seqKey(account, p) { return p.sid ? 'seq_' + account + '_' + String(p.sid).slice(0, 40) : ''; }
function newestSeq(key) { try { return Number(CacheService.getScriptCache().get(key)) || 0; } catch (e) { return 0; } }
function noteSeq(key, seq) {
  if (!key || !seq) return;
  try { if (newestSeq(key) < seq) CacheService.getScriptCache().put(key, String(seq), 21600); } catch (e) {}
}

function saveProgress(p) {
  const started = Date.now();
  const account = normAccount(p.account);
  const key = seqKey(account, p), seq = Number(p.seq) || 0;
  noteSeq(key, seq);
  const sh = studentSheet(), hm = headerMap(sh);
  const rowNo = findRow(sh, hm, account);
  if (rowNo < 0) return { ok: false, noRow: true, error: '找不到這個帳號，請重新登入' };
  const s = readStudent(sh, hm, rowNo);
  if (s.account.trim().toLowerCase() !== account) return { ok: false, busy: true, error: '系統現在比較忙，請稍等一下' };
  if (key && seq && newestSeq(key) > seq) return { ok: true, stale: true, student: s }; // 已經有更新的存檔
  if (Date.now() - started > SAVE_DEADLINE_MS) return { ok: false, busy: true, error: '系統現在比較忙，請稍等一下' };
  const step = Math.min(TOTAL_STEPS + 1, Math.max(s.step, Number(p.step) || 1));
  s.step = step;
  s.xp = Math.min(TOTAL_STEPS * XP_PER_STEP, Math.max(s.xp, Number(p.xp) || 0)); // 只升不降，保護既有分數
  s.completed = step > TOTAL_STEPS;
  const f = p.fields || {};
  EDITABLE_FIELDS.forEach(k => {
    if (f[k] === undefined || f[k] === null) return;
    s[k] = String(f[k]).slice(0, MAX_FIELD_LEN);
  });
  s.updatedAt = now();
  writeStudent(sh, hm, rowNo, s);
  SpreadsheetApp.flush(); // 確定寫進試算表才回報成功
  return { ok: true, student: s };
}

function allStudents() {
  const sh = studentSheet(), hm = headerMap(sh);
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, hm.list.length).getValues()
    .filter(r => r[hm.map.account])
    .map(r => rowToStudent(r, hm))
    .filter((s, i, a) => a.findIndex(x => x.account.trim().toLowerCase() === s.account.trim().toLowerCase()) === i);
}

function resetStudent(account) {
  account = normAccount(account);
  return withLock(() => {
    const sh = studentSheet(), hm = headerMap(sh);
    const rowNo = findRow(sh, hm, account);
    if (rowNo < 0) return { ok: false, error: '找不到這個帳號' };
    const old = readStudent(sh, hm, rowNo);
    writeStudent(sh, hm, rowNo, { account: old.account, name: old.name, step: 1, xp: 0, completed: false, createdAt: old.createdAt, updatedAt: now() });
    return { ok: true, student: readStudent(sh, hm, rowNo) };
  });
}

/* ===================== 一鍵建表 ===================== */
function setupDatabase() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  PropertiesService.getScriptProperties().setProperty('SS_ID', ss.getId());

  let st = ss.getSheetByName('Students');
  if (!st) st = ss.insertSheet('Students');
  if (st.getLastColumn() === 0) {
    st.getRange(1, 1, 1, STUDENT_HEADERS.length).setValues([STUDENT_HEADERS]);
  } else {
    const have = st.getRange(1, 1, 1, st.getLastColumn()).getValues()[0].map(String);
    const missing = STUDENT_HEADERS.filter(h => have.indexOf(h) < 0);
    if (missing.length) st.getRange(1, have.length + 1, 1, missing.length).setValues([missing]);
  }
  st.setFrozenRows(1);
  // 全部設為純文字，避免學生輸入的「3/4」被試算表自動轉成日期
  st.getRange(1, 1, st.getMaxRows(), st.getMaxColumns()).setNumberFormat('@');

  let cf = ss.getSheetByName('Config');
  if (!cf) cf = ss.insertSheet('Config');
  cf.getRange(1, 1, 1, 3).setValues([['key', 'value', 'note']]);
  const keys = cf.getLastRow() > 1 ? cf.getRange(2, 1, cf.getLastRow() - 1, 1).getValues().map(r => String(r[0])) : [];
  const add = CONFIG_DEFAULTS.filter(r => keys.indexOf(r[0]) < 0);
  if (add.length) cf.getRange(cf.getLastRow() + 1, 1, add.length, 3).setValues(add);
  cf.setFrozenRows(1);

  const def = ss.getSheetByName('工作表1') || ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 2) ss.deleteSheet(def);

  const msg = '✅ 資料庫建置完成！\n\n1. 到 Config 工作表修改 teacherPwd、videoUrl、eduName、galleryFolder\n2. 接著部署為網頁應用程式（執行身分：我／存取權：所有人）';
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
}
