// 이용 통계 보내기(12-19 ANALYTICS U4·U4B, 계약 CONTRACT-usage.md 4·9장): 화면·밴픽·팀·내전 구인 단계를 묶어서 롤벤 서버 /stat/ev로
//  - 서버 정책을 먼저 확인(GET /stat/ev의 X-Usage-Policy 머리). 확인 전에는 기기 번호·큐를 만들지 않고 보내지도 않음(이벤트는 메모리에만 잠깐)
//    머리가 없으면(서버 수집 꺼짐) 큐·번호·세션을 지우고 24시간 동안 다시 묻지 않음. 보낸 뒤 응답에 머리가 없어도 같음
//  - 20개가 모이거나 첫 이벤트 뒤 30초, 화면을 떠날 때(pagehide·숨김: sendBeacon 먼저) 보냄. 한 번에 50개·32KB까지
//  - 큐는 localStorage 키 하나(최대 500개, 72시간 지난 것·넘친 것은 버리고 버린 수는 다음 묶음 dropped로)
//  - 「설정 › 이 브라우저 › 이용 통계 보내기」를 끄면 큐·기기 번호·세션·첫 사용 표시를 지우고 보내지 않음(끈 사실도 보내지 않음). 브라우저 GPC면 묻지도 않음
//    끄기는 저장이 확인된 것만 믿음(12-22 RVUHR-01): 켜짐을 확인할 때 끔 칸에 "0"을 먼저 써 두고 끄면 같은 크기의 "1"로 바꿈(저장 공간이 차 있어도 됨).
//    정책은 켜졌는데 이 칸이 없거나 못 읽으면 끔으로 봄. 저장소를 못 쓰면 모으지 않음. k 표시가 없는 옛 정책 값은 모르는 것으로 보고 다시 물음
//  - 입력 글자·검색어·이름·초대 코드는 넣지 않음
(function (root) {
  const KQ = "lolban.usage.queue", KI = "lolban.usage.iid", KS = "lolban.usage.sess", KOFF = "lolban.usage.off", KP = "lolban.usage.pol", KTFU = "lolban.usage.tfu", KF = "lolban.usage.askfail";
  const MAX_Q = 500, BATCH = 20, MAX_SEND = 50, MAX_BYTES = 32000, WAIT = 30e3, IDLE = 30 * 60e3, OLD = 72 * 3600e3, BACKOFF = [60e3, 300e3, 1800e3], REASK = 24 * 3600e3, ASK_FAIL = 10 * 60e3, PENDING = 100;
  const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => x.toString(16).padStart(2, "0")).join("");
  // 들어온 곳(계약 6장): utm(utm_source 필수) → 다른 사이트 도메인 → 직접
  function webSrc(search, referrer) {
    const q = new URLSearchParams(search || ""), cut = (k) => (q.get(k) || "").slice(0, 40);
    if (cut("utm_source")) return { k: "utm", s: cut("utm_source"), m: cut("utm_medium"), c: cut("utm_campaign") };
    try { const h = new URL(referrer).hostname.toLowerCase(); if (h && !/(^|\.)lolban\.com$/.test(h)) return { k: "ref", h: h.slice(0, 60) }; } catch (e) { /* 없음 */ }
    return { k: "direct" };
  }
  function create(o) {
    const st = o.storage, now = o.now || (() => Date.now()), T = o.timers || { set: (f, ms) => setTimeout(f, ms), clear: (id) => clearTimeout(id) };
    const get = (k) => { try { return st.getItem(k); } catch (e) { return undefined; } }, set = (k, v) => { try { st.setItem(k, v); return st.getItem(k) === v; } catch (e) { return false; /* 저장소가 꽉 참 */ } }, del = (k) => { try { st.removeItem(k); } catch (e) { /* 무시 */ } };
    const gpc = () => { try { return !!(o.gpc && o.gpc()); } catch (e) { return false; } };
    let refused = false, quiet = 0;   // 이 페이지에서 끔 · 묻지 않는 때(저장하지 못했을 때도 지키게)
    const wanted = () => { const v = get(KOFF); return !refused && (v === "0" || (v === null && !policyOn())); };   // 확인된 켬이거나 아직 아무것도 정해지지 않은 첫 방문. 그 밖(모름)은 끔
    const pol = () => { try { const p = JSON.parse(get(KP) || "null"); return p && typeof p.on === "boolean" ? p : null; } catch (e) { return null; } };
    const policyOn = () => { const p = pol(); return !!(p && p.on && p.k === 1); };
    const on = () => !gpc() && wanted() && policyOn();   // 보내도 되는 상태(사람·브라우저·서버 모두)
    let Q = null, timer = 0, busy = false, asking = null, fails = 0, pauseUntil = 0, lastScreen = "", policy = { max: BATCH, interval: WAIT };
    const pending = [];   // 정책 확인 전 이벤트(메모리만)
    { const p = pol(); if (p && p.on && p.max) policy = { max: p.max, interval: p.interval }; }
    const load = () => { if (Q) return Q; try { const x = JSON.parse(get(KQ) || "null"); Q = x && Array.isArray(x.q) ? { q: x.q, dropped: x.dropped | 0 } : { q: [], dropped: 0 }; } catch (e) { Q = { q: [], dropped: 0 }; } return Q; };
    const save = () => set(KQ, JSON.stringify(Q));
    const iid = () => { let v = get(KI); if (!/^[0-9a-f]{32}$/.test(v || "")) { v = hex(16); if (!set(KI, v)) return ""; } return v; };
    // 큐·기기 번호·세션·첫 사용 표시를 모두 지움(끄기·서버 꺼짐)
    function wipe() { [KQ, KI, KS, KTFU].forEach(del); Q = { q: [], dropped: 0 }; pending.length = 0; if (timer) { T.clear(timer); timer = 0; } lastScreen = ""; }
    // 정책 머리 읽기: "max=20; interval=30" → 켜짐. 없으면 꺼짐(24시간 다시 묻지 않음)
    function applyPolicy(h) {
      const m = h && String(h).match(/max=(\d+);\s*interval=(\d+)/);
      if (!m) { wipe(); set(KP, JSON.stringify({ on: false, at: now() })); quiet = now() + REASK; if (get(KOFF) === "0") del(KOFF); return false; }
      if (get(KOFF) !== "0" && !(wanted() && set(KOFF, "0"))) { quiet = now() + REASK; return false; }   // 끔 칸을 쓸 수 없으면 모으지 않음
      policy = { max: Math.max(policy.max, Math.min(50, +m[1])), interval: Math.max(policy.interval, Math.min(600, +m[2]) * 1000) };   // 키우기만
      if (!set(KP, JSON.stringify({ on: true, k: 1, at: now(), max: policy.max, interval: policy.interval })) && !policyOn()) { quiet = now() + REASK; return false; }
      quiet = 0;
      return true;
    }
    function ask() {
      if (asking || gpc() || !wanted()) return asking;
      const p = pol(), url = o.url && o.url();
      if (!url) return null;
      if (policyOn() || now() < quiet || (p && !p.on && now() - p.at < REASK)) return null;   // 켜짐이면 보낼 때 응답으로 다시 확인 · 꺼짐이면 24시간 기다림
      if (now() - (+get(KF) || 0) < ASK_FAIL) return null;   // 묻기가 실패했으면 10분 쉼(U4c, 시각 하나만 저장)
      const failed = () => { asking = null; pending.length = 0; set(KF, String(now())); quiet = now() + ASK_FAIL; return false; };
      asking = Promise.resolve().then(() => o.fetch(`${url}/stat/ev`, { method: "GET", credentials: "omit", cache: "no-store" }))
        .then((r) => {
          if (!r || r.status < 200 || r.status >= 300) return failed();   // 서버 오류: 10분 쉼
          asking = null; del(KF);
          if (applyPolicy(r.headers && r.headers.get && r.headers.get("X-Usage-Policy"))) { const xs = pending.splice(0); xs.forEach((x) => add(x.name, x.props, x.screen, x.t)); return true; }
          pending.length = 0; return false;
        })
        .catch(failed);   // 연결 실패: 이번 것은 버리고 10분 쉼
      return asking;
    }
    // 세션: 30분 쉬면 새 번호(seq는 0부터) + session_start(이번 출처)
    function session(t) {
      let s = null; try { s = JSON.parse(get(KS) || "null"); } catch (e) { s = null; }
      if (!s || !/^[0-9a-f]{16}$/.test(s.id || "") || t - (s.last || 0) > IDLE) {
        s = { id: hex(8), seq: 0, last: t }; lastScreen = "";
        push({ name: "session_start", session_id: s.id, seq: s.seq++, t, props: { src: o.src ? o.src() : { k: "direct" } } });
      }
      s.last = Math.max(s.last || 0, t); set(KS, JSON.stringify(s));
      return s;
    }
    function push(e) {
      const q = load();
      q.q.push(e);
      if (q.q.length > MAX_Q) { const n = q.q.length - MAX_Q; q.q.splice(0, n); q.dropped += n; }   // 오래된 것부터 버림
      save();
    }
    function add(name, props, screen, t) {
      if (!on()) return false;
      if (!iid()) return false;
      const s = session(t), e = { name, session_id: s.id, seq: s.seq++, t };
      if (screen) e.screen = screen;
      if (name === "screen_view") lastScreen = screen;
      if (props && Object.keys(props).length) e.props = props;
      set(KS, JSON.stringify(s)); push(e);
      if (load().q.length >= policy.max) flush(); else if (!timer) timer = T.set(() => { timer = 0; flush(); }, policy.interval);
      return true;
    }
    function track(name, props, screen) {
      if (gpc() || !wanted()) return false;
      if (on()) return add(name, props, screen, now());
      const p = pol();
      if (now() < quiet || (p && !p.on && now() - p.at < REASK)) return false;   // 서버 꺼짐: 24시간 아무것도 안 함
      if (pending.length < PENDING) pending.push({ name, props, screen, t: now() });
      ask();
      return false;
    }
    // 화면 코드가 바뀔 때 한 번(같은 화면을 다시 그리면 보내지 않음)
    const expired = () => { try { const x = JSON.parse(get(KS) || "null"); return !x || now() - (x.last || 0) > IDLE; } catch (e) { return true; } };
    function screen(code) {
      if (!code || gpc() || !wanted()) return false;
      if (code === lastScreen && !(on() && expired())) return false;   // 다시 그리기마다 저장소에 쓰지 않음(30분 쉬었으면 새 세션에 다시)
      lastScreen = code;
      return track("screen_view", null, code);
    }
    // 묶음 하나(50개·32KB 안)
    function take(q) {
      const out = []; let bytes = 200;
      for (const e of q) { const n = JSON.stringify(e).length + 1; if (out.length >= MAX_SEND || bytes + n > MAX_BYTES) break; out.push(e); bytes += n; }
      return out;
    }
    function flush(leaving) {
      if (timer) { T.clear(timer); timer = 0; }
      if (!on()) return Promise.resolve(false);
      const q = load(), t = now();
      const keep = q.q.filter((e) => t - e.t <= OLD); if (keep.length !== q.q.length) { q.dropped += q.q.length - keep.length; q.q = keep; save(); }
      const url = o.url && o.url();
      if (!q.q.length || !url || (busy && !leaving) || (!leaving && t < pauseUntil)) return Promise.resolve(false);
      const part = take(q.q), dropped = q.dropped;
      const body = JSON.stringify({ v: 1, product: "lolban", platform: o.platform ? o.platform() : "web", app_version: o.version || "", install_id: iid(), dropped, events: part });
      const done = () => { const ids = new Set(part.map((e) => e.session_id + ":" + e.seq)); const cur = load(); cur.q = cur.q.filter((e) => !ids.has(e.session_id + ":" + e.seq)); cur.dropped = Math.max(0, cur.dropped - dropped); save(); };
      if (leaving) {   // 떠나는 중: sendBeacon(text/plain) 먼저, 안 되면 fetch keepalive. 결과를 못 보니 보낸 것으로 보고 큐에서 뺌(서버가 세션·순번으로 겹침을 거름)
        let sent = false;
        if (o.beacon) { try { sent = !!o.beacon(`${url}/stat/ev`, body); } catch (e) { sent = false; } }
        if (!sent) { try { o.fetch(`${url}/stat/ev`, { method: "POST", keepalive: true, credentials: "omit", headers: { "Content-Type": "text/plain" }, body }).catch(() => {}); sent = true; } catch (e) { sent = false; } }
        if (sent) done();
        return Promise.resolve(sent);
      }
      busy = true;
      return Promise.resolve().then(() => o.fetch(`${url}/stat/ev`, { method: "POST", keepalive: true, credentials: "omit", headers: { "Content-Type": "application/json" }, body }))
        .then((r) => {
          busy = false;
          const h = (k) => (r.headers && r.headers.get && r.headers.get(k)) || null;
          if (r.status >= 200 && r.status < 300) {
            fails = 0; done();
            if (!applyPolicy(h("X-Usage-Policy"))) return false;   // 서버가 꺼졌음: 지우고 24시간 쉼
            if (load().q.length >= policy.max) return flush();
            return true;
          }
          if (r.status === 429) { const s = +(h("Retry-After") || 60); pauseUntil = now() + Math.min(3600, Math.max(1, s)) * 1000; T.set(() => flush(), pauseUntil - now()); return false; }
          if (r.status >= 400 && r.status < 500) { done(); return false; }   // 400·413·422: 묶음을 버림
          throw new Error("HTTP " + r.status);
        })
        .catch(() => {   // 서버·연결 문제: 1분·5분·30분 뒤, 그다음은 다음 방문 때
          busy = false;
          if (fails < BACKOFF.length) { const w = BACKOFF[fails++]; pauseUntil = now() + w; T.set(() => flush(), w); }
          else pauseUntil = Infinity;
          return false;
        });
    }
    function setEnabled(v) {
      // 켜기도 끄기도 저장이 확인돼야 함. 끄기: 먼저 지우고(자리도 남) 끔을 적고, 적지 못하면 칸을 지워 「모름 = 끔」으로 남김
      if (v) { if (policyOn()) refused = !set(KOFF, "0"); else { del(KOFF); refused = get(KOFF) !== null; } return; }
      refused = true; wipe(); if (!set(KOFF, "1")) del(KOFF);
    }
    return { track, screen, flush, setEnabled, ask, enabled: on, policyOn, gpc, wanted, _queue: () => load(), _pending: () => pending.length };
  }
  root.LolbanUsage = { create, webSrc };
})(typeof window !== "undefined" ? window : globalThis);
