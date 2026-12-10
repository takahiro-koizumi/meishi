// 名刺台帳の「保存・読み取り」の部品（GitHub Pages 版）
// 画面のコード（index.html）は、もともと claude.ai の中で動く作りだったので、そこで使っていた
//   db（名刺の一覧）・user（だれが操作したか）・sample（写真の読み取り）・downloads（ファイル保存）・assets（画像）
// と同じ形の窓口を、ここで Dropbox と Claude API を使って用意する。
//
// 保存のしくみ
// - 名刺はすべて Dropbox の1つのファイル（meishi.json）に入れる。画像は「画像」フォルダに1枚ずつ。
// - 画面での変更は、まずこの端末の「送信待ち」（localStorage）に積み、画面にはすぐ出す。
//   そのあと最新の meishi.json を取り、送信待ちの変更を上に重ねて、版（rev）を指定して保存する。
//   ほかの端末が先に保存していたら Dropbox が断るので、取り直して重ね直す（名刺ごと・項目ごとに合わさる）。
// - 他の端末の変更は 10 秒ごとに版を見て取り込む。
// - 送信待ちは端末に残るので、電波のない所で登録しても、次に開いた時に送られる。
(() => {
  "use strict";
  const T = window.MEISHI_TEST || {};   // 試験用（手元の確認でだけ使う）
  const APP_KEY = "w0akss3w157oa53";     // 配置ボード・工程表・勤怠と同じ Dropbox アプリ（Full Dropbox 型）
  const DIR = T.dir || "/★大田原工業　工事部/事務/名刺台帳";
  const DATA_PATH = DIR + "/meishi.json";
  const IMG_DIR = DIR + "/画像";
  const KEY_PATH = DIR + "/設定/claude-api-key.json";
  const POLL_MS = T.pollMs || 10000;
  const RETRY_MS = [5000, 15000, 60000];
  // Claude API（写真の読み取り・業種の推定）
  const MODEL = "claude-opus-5-5";
  const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.19.0/+esm";

  // 端末に覚えるもの。トークン（dbx_token・dbx_refresh）は同じ住所の配置ボード・工程表と共通、ほかは meishi_ で始める
  const LS = {
    token: "dbx_token", refresh: "dbx_refresh", appKey: "dbx_app_key",
    verifier: "meishi_dbx_verifier", cache: "meishi_cache", me: "meishi_me",
    // 送信待ちはタブごとに別の箱（meishi_outbox:タブ番号）。同じブラウザの別タブと同じ箱を書き換え合うと、片方の変更が消えることがある
    outboxPrefix: "meishi_outbox:", hbPrefix: "meishi_hb:", oldOutbox: "meishi_outbox",
  };
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } };
  const lsDel = (k) => { try { localStorage.removeItem(k); } catch {} };
  const lsJSON = (k, d) => { try { const v = JSON.parse(lsGet(k) || "null"); return v == null ? d : v; } catch { return d; } };

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  // 通信が固まっても同期が止まったままにならないよう、時間切れを付けて呼ぶ（rpc 30秒、ファイルの出し入れ 2分）
  function fetchT(url, init, ms) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms || 30000);
    return fetch(url, Object.assign({}, init, { signal: ac.signal })).finally(() => clearTimeout(t));
  }
  const rid = (n = 20) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, b => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join(""); };
  const err = (code, message) => Object.assign(new Error(message || code), { code, own: true });

  // ================= Dropbox =================
  let token = lsGet(LS.token);
  let pathRoot = null;   // Dropbox Business のチームスペース（指定しないと各自のフォルダに別々のファイルができる）
  let me = lsJSON(LS.me, null);   // {id, name}

  function asciiJSON(o) { return JSON.stringify(o).replace(/[\u007f-￿]/g, c => "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4)); }
  async function sha256url(s) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    let str = ""; new Uint8Array(buf).forEach(b => { str += String.fromCharCode(b); });
    return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  const redirectUri = () => location.origin + location.pathname;

  async function connect() {
    const verifier = rid(64);
    lsSet(LS.verifier, verifier);
    const url = "https://www.dropbox.com/oauth2/authorize?" + new URLSearchParams({
      client_id: APP_KEY, response_type: "code", redirect_uri: redirectUri(),
      code_challenge: await sha256url(verifier), code_challenge_method: "S256", token_access_type: "offline",
    });
    location.href = url;
  }
  // Dropbox の接続画面から戻ってきた時（?code=…）
  async function handleCallback() {
    const p = new URLSearchParams(location.search);
    const code = p.get("code"), denied = p.get("error");
    if (!code && !denied) return null;
    history.replaceState({}, "", location.pathname + location.hash);
    if (denied) return "Dropbox への接続が取り消されました。";
    const verifier = lsGet(LS.verifier);
    lsDel(LS.verifier);
    if (!verifier) return "接続をやり直してください（接続の途中で別の画面が開かれました）。";
    try {
      const r = await fetchT("https://api.dropboxapi.com/oauth2/token", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, grant_type: "authorization_code", client_id: APP_KEY, code_verifier: verifier, redirect_uri: redirectUri() }),
      }, 30000);
      const d = await r.json();
      if (!d.access_token) return "Dropbox に接続できませんでした（" + (d.error_description || d.error || r.status) + "）。";
      lsSet(LS.token, d.access_token); token = d.access_token;
      if (d.refresh_token) lsSet(LS.refresh, d.refresh_token);
      lsSet(LS.appKey, APP_KEY);
      return null;
    } catch (e) { return "Dropbox に接続できませんでした。通信状態を確認してください。"; }
  }

  let refreshing = null;
  function refreshToken(skipShared) {
    if (refreshing) return refreshing;
    // 返す値：true＝更新できた、"lost"＝接続が取り消された、false＝通信の失敗など（一時的）
    refreshing = (async () => {
      // 同じ住所の配置ボード・工程表が先に更新していれば、それを使う
      const shared = lsGet(LS.token);
      if (!skipShared && shared && shared !== token) { token = shared; return true; }
      const refresh = lsGet(LS.refresh);
      if (!refresh) return "lost";
      try {
        const r = await fetchT("https://api.dropboxapi.com/oauth2/token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: APP_KEY }),
        }, 30000);
        let d = {};
        try { d = await r.json(); } catch {}
        if (d.access_token) { lsSet(LS.token, d.access_token); token = d.access_token; return true; }
        if (d.error === "invalid_grant") return "lost";   // 接続が取り消された
        return false;
      } catch { return false; }
    })();
    return refreshing.finally(() => { refreshing = null; });
  }
  function authLost() {
    lsDel(LS.token); lsDel(LS.refresh); token = null;
    emitState();
  }

  // 1回の呼び出し。401 はトークンを更新して1回だけやり直す、429 は少し待って1回だけやり直す
  async function dbx(kind, endpoint, args, body) {
    if (!token) throw err("not_connected", "Dropbox に接続していません");
    const doFetch = () => {
      const h = { Authorization: "Bearer " + token };
      if (pathRoot) h["Dropbox-API-Path-Root"] = JSON.stringify({ ".tag": "root", root: pathRoot });
      let url, init;
      if (kind === "rpc") {
        url = "https://api.dropboxapi.com/2/" + endpoint;
        if (args !== null) h["Content-Type"] = "application/json";
        init = { method: "POST", headers: h, body: args === null ? undefined : JSON.stringify(args) };
      } else {
        url = "https://content.dropboxapi.com/2/" + endpoint;
        h["Dropbox-API-Arg"] = asciiJSON(args);
        if (body) h["Content-Type"] = "application/octet-stream";   // ダウンロードの時は付けない（Safari が弾く）
        init = { method: "POST", headers: h, body: body || undefined };
      }
      return fetchT(url, init, kind === "rpc" ? 30000 : 120000);
    };
    let r = await doFetch();
    // 1回目はほかのアプリが更新済みのトークンがあればそれを使い、それでも駄目なら自分で更新する
    for (let i = 0; i < 2 && r.status === 401; i++) {
      const ok = await refreshToken(i > 0);
      if (ok === "lost") { authLost(); throw err("not_connected", "Dropbox の接続が切れました"); }
      if (!ok) throw err("network", "Dropbox の接続を更新できませんでした（通信状態を確認してください）");
      r = await doFetch();
    }
    if (r.status === 401) { authLost(); throw err("not_connected", "Dropbox の接続が切れました"); }
    if (r.status === 429) {
      const s = parseInt(r.headers.get("Retry-After") || "1", 10);
      await sleep(Math.min(Math.max((isFinite(s) ? s : 1) * 1000, 500), 5000));
      r = await doFetch();
    }
    return r;
  }
  async function dbxErr(r) {
    let summary = "";
    try { summary = String((await r.json()).error_summary || ""); } catch {}
    const conflict = r.status === 409 && /^path\/conflict/.test(summary);
    return Object.assign(err(conflict ? "conflict" : "http_" + r.status, summary || "HTTP " + r.status), { status: r.status, summary });
  }

  async function ensureAccount() {
    const r = await dbx("rpc", "users/get_current_account", null);
    if (!r.ok) throw await dbxErr(r);
    const a = await r.json();
    if (a && a.root_info && a.root_info.root_namespace_id) pathRoot = String(a.root_info.root_namespace_id);
    const next = { id: a.account_id, name: (a.name && (a.name.display_name || a.name.familiar_name)) || a.email || "メンバー" };
    if (me && me.id !== next.id) {   // 別のアカウントでつなぎ直した：前のアカウントの控えは使わない
      lsDel(LS.cache); remote = { doc: emptyDoc(), rev: null }; live = false;
    }
    me = next; lsSet(LS.me, JSON.stringify(me));
  }

  // meishi.json を取る。{doc, rev} か、ファイルが無ければ {doc: 空, rev: null}
  async function fetchData() {
    const r = await dbx("content", "files/download", { path: DATA_PATH });
    if (r.ok) {
      const text = await r.text();
      let rev = null;
      try { rev = JSON.parse(r.headers.get("Dropbox-API-Result") || "null").rev; } catch {}
      if (!rev) throw err("no_rev", "版（rev）が読めません");
      let doc;
      try { doc = normDoc(JSON.parse(text)); } catch { throw err("broken", "名刺データのファイルが壊れています"); }
      return { doc, rev };
    }
    const e = await dbxErr(r);
    if (e.summary.startsWith("path/not_found")) return { doc: emptyDoc(), rev: null };
    throw e;
  }
  // 名刺データのファイルが無かった時の確認。会社のフォルダが見えない（会社のチームに入っていないアカウント）なら止める
  const COMPANY_DIR = "/" + DIR.split("/").filter(Boolean)[0];
  let companyOk = false;
  async function checkMissing() {
    if (remote.rev) throw err("missing", "Dropbox の名刺データ（" + DATA_PATH.split("/").pop() + "）が見つかりません。移動・削除されていないか確認してください。");
    if (companyOk) return;
    const r = await dbx("rpc", "files/get_metadata", { path: COMPANY_DIR });
    if (r.ok) { companyOk = true; return; }
    const e = await dbxErr(r);
    if (e.summary.startsWith("path/not_found")) throw err("no_company", "会社の Dropbox フォルダ（" + COMPANY_DIR.slice(1) + "）が見えません。会社のアカウントで接続してください。");
    throw e;
  }
  // 最新を取る（ファイルが無い時は上の確認をしてから、空の台帳として扱う）
  async function loadRemote() {
    const got = await fetchData();
    if (!got.rev) await checkMissing();
    return got;
  }
  async function getRev() {
    const r = await dbx("rpc", "files/get_metadata", { path: DATA_PATH });
    if (r.ok) return (await r.json()).rev || null;
    const e = await dbxErr(r);
    if (e.summary.startsWith("path/not_found")) return null;
    throw e;
  }
  // 版を指定して保存（rev が無い時は「新しく作る」）。ほかの端末が先に保存していたら conflict
  async function putData(doc, rev) {
    const mode = rev ? { ".tag": "update", update: rev } : "add";
    const body = new Blob([JSON.stringify(doc)], { type: "application/octet-stream" });
    const r = await dbx("content", "files/upload", { path: DATA_PATH, mode, autorename: false, mute: true, strict_conflict: true }, body);
    if (r.ok) return (await r.json()).rev;
    const e = await dbxErr(r);
    if (e.code === "conflict") throw err("conflict");
    if (/too_many_write_operations/.test(e.summary)) throw Object.assign(err("busy", "Dropbox が混み合っています"), { summary: e.summary });
    if (/insufficient_space/.test(e.summary)) throw err("no_space", "Dropbox の容量が足りないため保存できません");
    if (/no_write_permission|disallowed_name|team_folder/.test(e.summary)) throw err("no_permission", "このアカウントには名刺台帳のフォルダに書き込む権限がありません");
    throw e;
  }

  // ================= 名刺データ（db） =================
  const emptyDoc = () => ({ app: "meishi", v: 1, cols: { cards: {}, owners: {} }, people: {} });
  function normDoc(d) {
    const o = d && typeof d === "object" ? d : {};
    const doc = emptyDoc();
    if (o.cols && typeof o.cols === "object") for (const [c, m] of Object.entries(o.cols)) if (m && typeof m === "object") doc.cols[c] = m;
    if (o.people && typeof o.people === "object") doc.people = o.people;
    if (o.updatedAt) doc.updatedAt = o.updatedAt;
    if (o.updatedBy) doc.updatedBy = o.updatedBy;
    return doc;
  }
  const clone = (o) => JSON.parse(JSON.stringify(o));
  // 送信待ちの変更を重ねる。update は項目ごと（同じ名刺の別の項目を2人が直しても両方残る）。消された名刺への update は捨てる
  function applyOps(doc, ops) {
    const d = clone(doc);
    for (const op of ops) {
      const col = d.cols[op.col] || (d.cols[op.col] = {});
      if (op.op === "set") col[op.id] = clone(op.data || {});
      else if (op.op === "update") { if (col[op.id]) Object.assign(col[op.id], clone(op.data || {})); }
      else if (op.op === "delete") delete col[op.id];
    }
    return d;
  }

  let cached = lsJSON(LS.cache, null);
  let remote = cached && cached.doc ? { doc: normDoc(cached.doc), rev: cached.rev || null } : { doc: emptyDoc(), rev: null };
  let live = false;          // 今回 Dropbox から最新を一度でも取れたか
  let syncing = false, lastSyncAt = 0, lastError = null, lastErrorCode = null, retryIdx = 0, retryTimer = 0;
  // ---- 送信待ち（タブごと） ----
  const TAB = rid(10);
  const MY_OUTBOX = LS.outboxPrefix + TAB, MY_HB = LS.hbPrefix + TAB;
  const HB_MS = 15000, STALE_MS = 3 * 60 * 1000;   // 裏に回ったタブは時計が1分に1回まで遅れることがあるので、3分音沙汰が無ければ閉じたとみなす
  const readList = (k) => { const v = lsJSON(k, []); return Array.isArray(v) ? v : []; };
  const outbox = () => readList(MY_OUTBOX);
  const lsKeys = () => { const ks = []; try { for (let i = 0; i < localStorage.length; i++) ks.push(localStorage.key(i)); } catch {} return ks; };
  function heartbeat() { lsSet(MY_HB, String(Date.now())); }
  // 閉じたタブ・読み込み直したタブに残った送信待ちを、このタブの箱に移して代わりに送る
  function adoptOrphans() {
    const now = Date.now(), got = [], done = [];
    for (const k of lsKeys()) {
      if (k === LS.oldOutbox) { got.push(...readList(k)); done.push(k); continue; }
      if (k.startsWith(LS.hbPrefix) && k !== MY_HB) {
        const id = k.slice(LS.hbPrefix.length);
        if (now - Number(lsGet(k) || 0) > STALE_MS && !lsGet(LS.outboxPrefix + id)) lsDel(k);   // 送信待ちの無い古い印は片付ける
        continue;
      }
      if (!k.startsWith(LS.outboxPrefix) || k === MY_OUTBOX) continue;
      const id = k.slice(LS.outboxPrefix.length);
      if (now - Number(lsGet(LS.hbPrefix + id) || 0) <= STALE_MS) continue;   // そのタブはまだ開いている
      got.push(...readList(k)); done.push(k, LS.hbPrefix + id);
    }
    if (!got.length) { done.forEach(lsDel); return 0; }
    const mine = outbox(), seen = new Set();
    const merged = got.sort((a, b) => (a.t || 0) - (b.t || 0)).concat(mine).filter(o => o && o.k && !seen.has(o.k) && seen.add(o.k));
    if (!lsSet(MY_OUTBOX, JSON.stringify(merged))) return 0;   // 移せなければ元の箱に残しておく（次の機会にやり直す）
    done.forEach(lsDel);
    return got.length;
  }
  heartbeat();
  setInterval(heartbeat, HB_MS);
  window.addEventListener("pagehide", () => { lsSet(MY_HB, "0"); });            // 閉じる・読み込み直す：すぐ次のタブが引き継げるように
  window.addEventListener("pageshow", (e) => { if (e.persisted) { heartbeat(); kick(); } });   // 戻るボタンで戻ってきた
  adoptOrphans();
  function saveCache() {
    const v = JSON.stringify({ rev: remote.rev, doc: remote.doc, at: Date.now() });
    if (!lsSet(LS.cache, v)) lsDel(LS.cache);   // 入りきらない時は控えを諦める（次に開く時に取り直すだけ）
  }
  // 送信待ちに積む。端末に書けなければ失敗にする（書けないまま「保存しました」と出さない）
  function enqueue(op) {
    op.k = rid(12); op.t = Date.now();
    heartbeat();
    const list = outbox(); list.push(op);
    const v = JSON.stringify(list);
    if (!lsSet(MY_OUTBOX, v)) {
      lsDel(LS.cache);   // 名刺の控えで容量がいっぱいなら、控えを消してもう一度
      if (!lsSet(MY_OUTBOX, v)) throw err("storage_full", "この端末に保存できません");
    }
    emitData(); kick();
  }
  function dropSent(keys) {
    const ks = new Set(keys);
    const rest = outbox().filter(o => !ks.has(o.k));
    if (rest.length) lsSet(MY_OUTBOX, JSON.stringify(rest)); else lsDel(MY_OUTBOX);
  }
  const view = () => applyOps(remote.doc, outbox());

  // 画面への知らせ
  const listeners = { data: new Set(), state: new Set() };
  function emitData() {
    const v = view();
    for (const fn of listeners.data) { try { fn(v); } catch (e) { console.error(e); } }
  }
  function syncState() {
    return { connected: !!token, live, syncing, pending: outbox().length, lastSyncAt, error: lastError, errorCode: lastError ? lastErrorCode : null, me, online: navigator.onLine !== false };
  }
  function emitState() { const s = syncState(); for (const fn of listeners.state) { try { fn(s); } catch (e) { console.error(e); } } }

  // 同期を1本ずつ（重ねて走らせない）
  let chain = Promise.resolve();
  function runSync(opts) { const p = chain.then(() => syncOnce(opts)); chain = p.catch(() => {}); return p; }
  // 変更のたびに呼ばれる。続けて呼ばれても（CSV の取り込みなど）同期は1回にまとめる
  let kickTimer = 0;
  function kick() {
    clearTimeout(retryTimer);
    if (kickTimer) return;
    kickTimer = setTimeout(() => { kickTimer = 0; runSync().catch(() => {}); }, 300);
  }

  async function syncOnce(opts = {}) {
    if (!token) return;
    syncing = true; emitState();
    try {
      if (!pathRoot || !me) await ensureAccount();
      if (adoptOrphans()) emitData();
      let ops = outbox();
      if (!ops.length) {
        // 送るものが無い：版が変わっていれば取り込む（端末の控えと同じ版なら取り直さない）
        const rev = await getRev();
        if (!rev) await checkMissing();
        if (opts.force || rev !== remote.rev) {
          remote = rev ? await loadRemote() : { doc: emptyDoc(), rev: null };
          saveCache();
        }
      } else {
        // 送るものがある：手元の版の上に重ねて、版を指定して保存。ほかの端末が先に保存していたら断られるので、取り直してやり直す
        if (opts.force) { remote = await loadRemote(); saveCache(); }
        else if (!remote.rev) await checkMissing();   // 新しく作る前に、会社のフォルダが見えるか確かめる
        for (let i = 0; ; i++) {
          ops = outbox();
          if (!ops.length) break;
          const next = applyOps(remote.doc, ops);
          if (me && me.id) next.people[me.id] = { name: me.name };
          next.updatedAt = Date.now(); next.updatedBy = me ? me.id : "";
          try {
            const rev = await putData(next, remote.rev);
            remote = { doc: next, rev };
            dropSent(ops.map(o => o.k));
            saveCache();
            break;
          } catch (e) {
            if (i >= 5) throw e;
            if (e.code === "busy") { await sleep(1000 * (i + 1)); continue; }   // Dropbox が混んでいる：少し待って同じものを送り直す
            if (e.code !== "conflict") throw e;
            remote = await loadRemote(); saveCache();   // ほかの端末が先に保存した：取り直して重ね直す
          }
        }
      }
      live = true; lastSyncAt = Date.now(); lastError = null; lastErrorCode = null; retryIdx = 0;
      emitData();
      if (!keyLoaded && !keyLoading) loadKey();
    } catch (e) {
      lastErrorCode = e.code || (e.name === "AbortError" ? "timeout" : e instanceof TypeError ? "network" : "failed");
      lastError = e.code === "not_connected" ? null
        : lastErrorCode === "timeout" ? "通信が時間切れになりました（電波の弱い所では時間がかかることがあります）"
        : !e.code && e instanceof TypeError ? "Dropbox と通信できませんでした"
        : (e.message || String(e));
      console.warn("[名刺台帳] 同期できませんでした", e);
      if (token && outbox().length) {   // 送信待ちが残っている時は、間をあけて送り直す
        clearTimeout(retryTimer);
        retryTimer = setTimeout(kick, RETRY_MS[Math.min(retryIdx++, RETRY_MS.length - 1)]);
      }
      throw e;
    } finally { syncing = false; emitState(); }
  }

  // 他の端末の変更を見る（画面が表に出ている間だけ）
  let pollTimer = 0;
  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (document.visibilityState === "visible" && !syncing && token) runSync().catch(() => {}); }, POLL_MS);
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && token) runSync().catch(() => {}); });
  window.addEventListener("online", () => { emitState(); if (token) kick(); });
  window.addEventListener("offline", emitState);
  // 同じブラウザの別のタブが保存した時：そのタブの控えを丸ごと取り込むと（古い控えが後から届くことがあるので）表示が戻ることがある。版を確かめに行く
  window.addEventListener("storage", (e) => {
    if (e.key !== LS.cache || !token) return;
    const c = lsJSON(LS.cache, null);
    if (c && c.rev && c.rev !== remote.rev) kick();
  });

  // 画面のコードが使う db（claude.ai の db と同じ使い方の一部）
  function makeSnap(col, v) {
    const m = (v.cols && v.cols[col]) || {};
    return {
      docs: Object.keys(m).map(id => ({ id, data: () => clone(m[id]) })),
      metadata: { fromCache: !live },
    };
  }
  const db = {
    collection(col) {
      return {
        add: async (data) => { const id = rid(20); enqueue({ op: "set", col, id, data }); return { id }; },
        doc: (id) => ({
          id,
          set: async (data) => { enqueue({ op: "set", col, id, data }); },
          update: async (data) => { enqueue({ op: "update", col, id, data }); },
          delete: async () => { enqueue({ op: "delete", col, id }); },
        }),
        onSnapshot(cb, onErr) {
          // 中身が変わっていない時は知らせない（10秒ごとの確認のたびに画面を描き直すと、ちらつくため）。
          // 最初に Dropbox から取れた時（控え→最新）は、中身が同じでも1回知らせる
          let last = null;
          const fn = (v) => {
            const sig = (live ? "L" : "C") + JSON.stringify(v.cols[col] || {});
            if (sig === last) return;
            last = sig;
            cb(makeSnap(col, v));
          };
          listeners.data.add(fn);
          if (cached || outbox().length) setTimeout(() => fn(view()), 0);   // 端末の控えを先に出す
          return () => listeners.data.delete(fn);
        },
      };
    },
  };

  // ================= だれが操作したか（user） =================
  const user = {
    id: async () => { if (!me && token) { try { await ensureAccount(); } catch {} } return me ? me.id : ""; },
    can: async () => !!token,
    profiles: async (ids) => {
      const out = {}, p = view().people || {};
      ids.forEach(id => { if (p[id]) out[id] = { name: p[id].name }; else if (me && id === me.id) out[id] = { name: me.name }; });
      return out;
    },
  };

  // ================= 画像（assets） =================
  const blobCache = new Map();   // id → Promise<Blob>
  const urlCache = new Map();    // id → object URL
  const imgPath = (id) => IMG_DIR + "/" + id;
  const assets = {
    async upload(blob) {
      const ext = /png/.test(blob.type) ? "png" : /webp/.test(blob.type) ? "webp" : "jpg";
      const d = new Date(), ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
      const id = ymd + "-" + rid(10) + "." + ext;
      if (blob.size > 20 * 1024 * 1024) throw err("too_large");
      if (!pathRoot) await ensureAccount();
      const r = await dbx("content", "files/upload", { path: imgPath(id), mode: "add", autorename: false, mute: true }, blob);
      if (!r.ok) throw await dbxErr(r);
      blobCache.set(id, Promise.resolve(blob));
      return { id };
    },
    async delete(id) {
      if (!id || !/^[\w.-]+$/.test(id)) return;
      if (!pathRoot) await ensureAccount();
      const r = await dbx("rpc", "files/delete_v2", { path: imgPath(id) });   // Dropbox の「削除済みファイル」に移るだけ（戻せる）
      if (!r.ok) { const e = await dbxErr(r); if (!e.summary.startsWith("path_lookup/not_found")) throw e; }
    },
  };
  function getBlob(id, force) {
    if (force) { blobCache.delete(id); urlReady.delete(id); const u = urlCache.get(id); if (u) { Promise.resolve(u).then(x => URL.revokeObjectURL(x), () => {}); urlCache.delete(id); } }
    if (!blobCache.has(id)) {
      const p = (async () => {
        if (!pathRoot) await ensureAccount();
        const r = await dbx("content", "files/download", { path: imgPath(id) });
        if (!r.ok) throw await dbxErr(r);
        return await r.blob();
      })();
      p.catch(() => blobCache.delete(id));
      blobCache.set(id, p);
    }
    return blobCache.get(id);
  }
  function blobURL(id, force) {
    if (!force && urlCache.has(id)) return urlCache.get(id);
    const p = getBlob(id, force).then(b => URL.createObjectURL(b));
    urlCache.set(id, p);
    p.catch(() => { if (urlCache.get(id) === p) urlCache.delete(id); });
    return p;
  }
  // <img data-blob="画像id"> を見つけたら Dropbox から読み込んで表示する
  const urlReady = new Map();   // id → 読み込み済みの object URL（描き直しの時、待たずに入れる）
  function hydrate(img, force) {
    const id = img.dataset.blob;
    if (!id) return;
    if (!force && img.dataset.blobDone === id) return;
    img.dataset.blobDone = id;
    if (!force && urlReady.has(id)) { img.src = urlReady.get(id); return; }
    blobURL(id, force).then(u => { urlReady.set(id, u); if (img.dataset.blob === id) img.src = u; })
      .catch(() => { if (img.dataset.blob === id) { delete img.dataset.blobDone; img.dispatchEvent(new Event("error")); } });
  }
  new MutationObserver(ms => {
    for (const m of ms) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.matches && n.matches("img[data-blob]")) hydrate(n);
      if (n.querySelectorAll) n.querySelectorAll("img[data-blob]").forEach(i => hydrate(i));
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ================= ファイルの保存（downloads） =================
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const u = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = u; a.download = filename; a.rel = "noopener";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 60000);
    },
  };

  // ================= 写真の読み取り（sample＝Claude API） =================
  let apiKey = null, keyInfo = null, keyLoaded = false, keyLoading = false;
  const sampleListeners = new Set();
  async function loadKey() {
    if (keyLoading) return;
    keyLoading = true;
    try {
      if (!pathRoot) await ensureAccount();
      const r = await dbx("content", "files/download", { path: KEY_PATH });
      if (r.ok) {
        const j = JSON.parse(await r.text());
        apiKey = typeof j.key === "string" && j.key.trim() ? j.key.trim() : null;
        keyInfo = apiKey ? { setBy: j.setBy || "", setAt: j.setAt || 0, tail: apiKey.slice(-4) } : null;
      } else {
        const e = await dbxErr(r);
        if (e.summary.startsWith("path/not_found")) { apiKey = null; keyInfo = null; } else throw e;
      }
      keyLoaded = true;
    } catch (e) { console.warn("[名刺台帳] APIキーを読めませんでした", e); }
    finally { keyLoading = false; }
    emitSample();
  }
  async function saveKey(key) {
    key = String(key || "").trim();
    if (!/^sk-ant-[\w-]{20,}$/.test(key)) throw err("bad_format", "APIキーの形が違います（sk-ant- で始まる文字列）");
    if (!pathRoot) await ensureAccount();
    const body = new Blob([JSON.stringify({ key, setBy: me ? me.name : "", setAt: Date.now() })]);
    const r = await dbx("content", "files/upload", { path: KEY_PATH, mode: "overwrite", autorename: false, mute: true }, body);
    if (!r.ok) throw await dbxErr(r);
    apiKey = key; keyInfo = { setBy: me ? me.name : "", setAt: Date.now(), tail: key.slice(-4) }; keyLoaded = true;
    client = null;
    emitSample();
  }
  async function removeKey() {
    if (!pathRoot) await ensureAccount();
    const r = await dbx("rpc", "files/delete_v2", { path: KEY_PATH });
    if (!r.ok) { const e = await dbxErr(r); if (!e.summary.startsWith("path_lookup/not_found")) throw e; }
    apiKey = null; keyInfo = null; client = null;
    emitSample();
  }
  function emitSample() { const s = apiKey ? sample : null; for (const fn of sampleListeners) { try { fn(s); } catch (e) { console.error(e); } } }

  let sdk = null, client = null;
  async function getClient() {
    if (!apiKey) throw err("no_api_key");
    if (!sdk) sdk = import(T.sdkUrl || SDK_URL).catch(e => { sdk = null; throw err("sdk_load", "読み取りの部品を読み込めませんでした"); });
    const mod = await sdk;
    if (!client) {
      const Anthropic = mod.default || mod.Anthropic;
      // ブラウザから直接呼ぶ（キーは会社の Dropbox に置き、使う人だけが読める）
      client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2, ...(T.anthropicBaseURL ? { baseURL: T.anthropicBaseURL } : {}) });
    }
    return client;
  }
  // 画像は長い辺 1568px 以下の JPEG にしてから送る（それより大きくしても読み取りは良くならず、料金だけ上がる）
  async function toImageBlock(blob) {
    let out = blob, type = blob.type;
    try {
      const bmp = await createImageBitmap(blob);
      const k = Math.min(1, 1568 / Math.max(bmp.width, bmp.height));
      if (k < 1 || !/^image\/(jpeg|png|webp|gif)$/.test(type) || blob.size > 3.5 * 1024 * 1024) {
        const cv = document.createElement("canvas");
        cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
        const ctx = cv.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(bmp, 0, 0, cv.width, cv.height);
        out = await new Promise(r => cv.toBlob(r, "image/jpeg", 0.9)); type = "image/jpeg";
      }
    } catch { throw err("image_rejected"); }
    const buf = new Uint8Array(await out.arrayBuffer());
    let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { type: "image", source: { type: "base64", media_type: type, data: btoa(s) } };
  }
  // SDK のエラーを、画面に出す文言の種類に分ける
  function apiErr(e) {
    if (e && e.own) return e;
    const st = e && e.status, msg = String((e && e.message) || "");
    if (st === 401 || st === 403) return err("bad_key", msg);
    if (st === 429) return err("rate_limited", msg);
    if (st === 400) return err(/credit|billing|balance/i.test(msg) ? "no_credit" : /image/i.test(msg) ? "image_rejected" : "bad_request", msg);
    if (st && st >= 500) return err("overloaded", msg);
    if (!st) return err("network", msg);   // 通信できなかった（APIConnectionError など）
    return err("failed", msg);
  }
  const sample = {
    // 送れる画像の数（名刺の表・裏）
    limits: async () => ({ images: { maxCount: 2 } }),
    // prompt と画像を送り、JSON を返す。schema を渡すと、その形の JSON だけが返る（構造化出力）
    async json(prompt, opts = {}) {
      const c = await getClient();
      const content = [];
      for (const b of (opts.images || []).slice(0, 2)) content.push(await toImageBlock(b));
      content.push({ type: "text", text: prompt });
      const output_config = { effort: opts.modelTier === "quick" ? "low" : "medium" };
      if (opts.schema) output_config.format = { type: "json_schema", schema: opts.schema };
      let res;
      try {
        res = await c.beta.messages.create({
          model: MODEL,
          max_tokens: 16000,
          // 安全のための判定で断られた時は、自動で別のモデルに回して続ける
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config,
          messages: [{ role: "user", content }],
        });
      } catch (e) { throw apiErr(e); }
      if (res.stop_reason === "refusal") throw err("refused");
      if (res.stop_reason === "max_tokens") throw err("failed", "max_tokens");
      const text = (res.content || []).filter(b => b.type === "text").map(b => b.text).join("");
      try { return JSON.parse(text); }
      catch {
        const m = text.match(/\{[\s\S]*\}/);
        if (m) { try { return JSON.parse(m[0]); } catch {} }
        throw err("failed", "JSON を読めません");
      }
    },
  };

  // ================= 窓口 =================
  window.MeishiRuntime = {
    dir: DIR,
    // 起動：接続から戻ってきた時の処理と、最初の同期
    async init() {
      const msg = await handleCallback();
      const prev = lsGet(LS.appKey);
      if (prev && prev !== APP_KEY) { lsDel(LS.token); lsDel(LS.refresh); token = null; }
      if (token) lsSet(LS.appKey, APP_KEY);
      if (token) {
        startPolling();
        runSync().then(loadKey, () => loadKey()).catch(() => {});
      }
      return { connected: !!token, message: msg };
    },
    connect,
    disconnect() {
      clearInterval(pollTimer); clearTimeout(retryTimer);
      lsDel(LS.token); lsDel(LS.refresh); token = null; pathRoot = null; live = false;
      emitState();
    },
    use(name) {
      if (!token) return null;
      return { db, user, sample: apiKey ? sample : null, downloads, assets }[name] || null;
    },
    syncNow: () => runSync({ force: true }),
    state: syncState,
    onState(fn) { listeners.state.add(fn); fn(syncState()); return () => listeners.state.delete(fn); },
    onSample(fn) { sampleListeners.add(fn); return () => sampleListeners.delete(fn); },
    keyState: () => ({ loaded: keyLoaded, set: !!apiKey, info: keyInfo }),
    saveKey, removeKey,
    getBlob: (id) => getBlob(id),
    blobURL, hydrate,
    pendingCount: () => outbox().length,
  };
})();
