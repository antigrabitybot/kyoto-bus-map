/* 京都市バス 推定位置マップ（ビルド不要の素の JS）
 *
 * 表示の考え方：全車両は出さず、利用者が選んだものに関係するバスだけを出す。
 *  - バス停を選ぶ      … そのバス停を通る路線を強調し、60 分以内に来る走行中のバスを出す
 *  - 経路（出発→目的）… 両方を通る系統の区間を強調し、出発のバス停へ向かうバスを出す
 *  - 系統を選ぶ（複数）… 選んだ系統のルートとバスを出す
 *  - 全車両            … 切り替えたときだけ
 * お気に入り・選んだ系統・全車両の切り替えは、この端末（localStorage）にだけ保存する。
 */
(() => {
  'use strict';

  const REFRESH_MS = 30_000;
  const LIMITED_REFRESH_MS = 5 * 60_000;
  const STOPS_MIN_ZOOM = 15;
  const MAX_ROUTES = 8;
  const KYOTO = [35.0036, 135.7681];

  // ---- 保存（この端末だけ） ----
  const store = {
    get(k, d) { try { const v = JSON.parse(localStorage.getItem(`kbm.${k}`)); return v ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(`kbm.${k}`, JSON.stringify(v)); } catch { /* 保存できなくても動かす */ } },
  };
  // g（停留所グループ番号）はデータの版ごとに振り直されるので、版 v と位置 pos も持ち、版が変わったら名前で引き直す
  let favorites = store.get('favs', []); // [{ g, name, v, pos }]
  let selRoutes = new Set(store.get('routes', []));
  let showAll = store.get('all', false);

  // ---- API ----
  // 開発時だけ ?at=2026-12-04T08:03 で時刻を固定できる（本番の API は無視する）
  const atParam = new URLSearchParams(location.search).get('at');
  class LimitError extends Error { constructor() { super('本日の利用上限に達しました'); this.limit = true; } }
  let dataVer = null; // 表示中のデータの版（ブラウザのキャッシュに古い版の応答が残っていても使わないよう URL に付ける）
  const api = (path, params = {}, init = undefined) => {
    const u = new URL(path, location.origin);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (atParam) u.searchParams.set('at', atParam);
    if (dataVer && path !== '/api/about') u.searchParams.set('v', dataVer);
    return fetch(u, init).then(async (r) => {
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* Cloudflare のエラーページ（HTML）など */ }
      // Workers の 1 日の上限（Error 1027）や KV の上限
      if (r.status === 429 || body?.code === 'daily_limit' || (!body && /\b1027\b/.test(text))) {
        setLimited(true);
        throw new LimitError();
      }
      if (!r.ok || !body) throw new Error(body?.error || `HTTP ${r.status}`);
      setLimited(false);
      return body;
    });
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, ...children) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k === 'style') for (const [sk, sv] of Object.entries(v)) e.style.setProperty(sk.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), sv);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null && c !== false) e.append(c);
    return e;
  };
  const badge = (route, color, textColor) =>
    el('span', { class: 'badge', style: { background: `#${color}`, color: `#${textColor}` } }, route);
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  let limited = false;
  function setLimited(on) {
    if (on === limited) return;
    limited = on;
    $('limit-banner').hidden = !on;
    restartTimer();
  }
  function toast(msg) {
    if (limited) return; // 上限の案内を出しているときは重ねない
    const t = el('div', { class: 'toast', role: 'status' }, msg);
    document.body.append(t);
    setTimeout(() => t.remove(), 3500);
  }

  // ---- 地図 ----
  const map = L.map('map', { zoomControl: false, preferCanvas: true }).setView(KYOTO, 14);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors ／ 出典：公共交通オープンデータセンター／京都市交通局',
  }).addTo(map);
  const lineLayer = L.layerGroup().addTo(map); // 強調する路線
  const stopLayer = L.layerGroup().addTo(map); // 地図に映るバス停
  const pinLayer = L.layerGroup().addTo(map); // 選んだバス停の印
  const busLayer = L.layerGroup().addTo(map);
  let meLayer = null;

  // ---- 状態 ----
  // focus: null | { kind: 'stop', g, name } | { kind: 'plan', from, to }（from/to は { g, name } か null）
  let focus = null;
  let focusData = null; // 最後に取得した到着予想や経路の結果
  let picking = null; // 'from' | 'to'（経路のバス停を選んでいる途中）
  let vehicles = [];
  let selectedRef = null; // 詳細を開いている車両
  let lastTime = '';
  const markers = new Map();
  const pinPos = new Map(); // バス停グループ → 位置
  const stopDestsCache = new Map(); // バス停グループ → 通る系統と行き先

  // いま地図に出すバスの ref の集合（null = 系統で絞る／全車両）
  function visibleRefs() {
    if (focus?.kind === 'stop') return new Set((focusData?.arrivals || []).filter((a) => a.ref).map((a) => a.ref));
    if (focus?.kind === 'plan') return new Set((focusData?.departures || []).filter((d) => d.ref).map((d) => d.ref));
    return null;
  }
  function isVisible(v, refs) {
    if (v[0] === selectedRef) return true;
    if (refs) return refs.has(v[0]);
    if (selRoutes.size) return selRoutes.has(v[3]);
    return showAll;
  }

  const markFar = () => map.getContainer().classList.toggle('far', map.getZoom() < 13);
  map.on('zoomend', markFar);
  markFar();

  // ---- バス ----
  function busIcon(v) {
    const [, , , route, color, textColor, , bearing] = v;
    const dir = bearing == null ? '' : `<span class="dir" style="transform:rotate(${bearing}deg);border-bottom-color:#${color}"></span>`;
    return L.divIcon({
      className: 'bus-icon',
      html: `<span class="bus" style="background:#${color};color:#${textColor}">${dir}${escapeHtml(route)}</span>`,
      iconSize: [0, 0],
    });
  }

  function renderBuses() {
    const bounds = map.getBounds().pad(0.3);
    const refs = visibleRefs();
    const seen = new Set();
    for (const v of vehicles) {
      if (!isVisible(v, refs)) continue;
      const ll = L.latLng(v[1], v[2]);
      if (!bounds.contains(ll)) continue;
      seen.add(v[0]);
      let m = markers.get(v[0]);
      if (!m) {
        m = L.marker(ll, { icon: busIcon(v), keyboard: true, title: `${v[3]} ${v[6]}行き`, riseOnHover: true });
        m.on('click', () => showVehicle(v[0]));
        m.addTo(busLayer);
        markers.set(v[0], m);
      } else {
        m.setLatLng(ll);
        m.setIcon(busIcon(v));
      }
      m.setZIndexOffset(v[0] === selectedRef ? 1000 : 0);
    }
    for (const [ref, m] of markers) if (!seen.has(ref)) { busLayer.removeLayer(m); markers.delete(ref); }
  }

  function updateClock() {
    const refs = visibleRefs();
    const n = vehicles.filter((v) => isVisible(v, refs)).length;
    const what = focus?.kind === 'stop' ? '向かうバス'
      : focus?.kind === 'plan' ? '出発のバス停へ向かうバス'
        : selRoutes.size ? '選んだ系統' : showAll ? '全車両' : '';
    $('clock').textContent = lastTime ? `${lastTime} 時点${what ? `・${what} ${n}台` : ''}` : '';
  }

  async function refreshVehicles() {
    try {
      const data = await api('/api/vehicles');
      vehicles = data.vehicles;
      lastTime = data.time;
    } catch (e) {
      $('clock').textContent = e.limit ? '（更新を停止中）' : `（${e.message}）`;
      return;
    }
    await refreshFocus(true);
    renderBuses();
    updateClock();
    if (sheetKind === 'vehicle' && selectedRef) showVehicle(selectedRef, true);
    if (sheetKind === 'home') refreshHome();
    if (sheetKind === 'nearby' && nearbyData) {
      const arr = await Promise.all(nearbyData.results.map((r) => api(`/api/groups/${r.group}/arrivals`).then((x) => x.arrivals).catch(() => [])));
      nearbyData.results.forEach((r, i) => nearbyData.arrivals.set(r.group, arr[i]));
      if (sheetKind === 'nearby') renderNearby();
    }
  }

  // ---- 下のパネル ----
  const sheet = $('sheet');
  const sheetBody = $('sheet-body');
  let sheetKind = null; // 'stop' | 'plan' | 'vehicle' | 'home' | 'nearby'
  function openSheet(kind, content) {
    sheetBody.replaceChildren(...content.flat(2).filter((c) => c != null && c !== false));
    sheet.hidden = false;
    sheetKind = kind;
  }
  function hideSheet() {
    sheet.hidden = true;
    sheetKind = null;
  }
  $('sheet-close').addEventListener('click', () => {
    hideSheet();
    selectedRef = null;
    picking = null;
    updatePicking();
    if (focus) setFocus(null, { hint: false }); else renderBuses();
  });

  // ---- 焦点（バス停 / 経路）を切り替える ----
  async function setFocus(f, { fit = true, hint = true, lineFit = false } = {}) {
    focus = f;
    focusData = null;
    lineLayer.clearLayers();
    pinLayer.clearLayers();
    renderChips();
    if (!f) {
      drawRouteLines(lineFit);
      renderBuses();
      updateClock();
      if (hint && !selRoutes.size && !showAll) { showHome(); refreshHome(); } else if (sheetKind !== 'vehicle') hideSheet();
      return;
    }
    await refreshFocus(false, fit);
    renderBuses();
    updateClock();
  }

  // 30 秒ごとの更新（quiet）と、選んだ直後（線も描く）
  async function refreshFocus(quiet, fit = false) {
    if (!focus) return;
    const f = focus;
    try {
      if (f.kind === 'stop') {
        const [arr, lines] = await Promise.all([
          api(`/api/groups/${f.g}/arrivals`),
          quiet ? null : api(`/api/groups/${f.g}/lines`),
        ]);
        if (focus !== f) return;
        focusData = arr;
        if (lines) {
          pinPos.set(f.g, lines.pos);
          stopDestsCache.set(f.g, lines.dests);
          drawFocusLines(lines.lines, fit, [{ g: f.g, name: arr.name, cls: '' }], busPoints(6), lines.stops, true);
        }
        if (sheetKind !== 'vehicle') renderStopSheet(f, arr);
      } else if (f.kind === 'plan') {
        if (!f.from || !f.to) {
          if (!quiet) drawFocusLines([], false, [f.from && { ...f.from, cls: 'from' }, f.to && { ...f.to, cls: 'to' }].filter(Boolean));
          if (sheetKind !== 'vehicle') renderPlanSheet(f, null);
          return;
        }
        const d = await api('/api/plan', { from: f.from.g, to: f.to.g });
        if (focus !== f) return;
        focusData = d;
        pinPos.set(f.from.g, d.fromPos);
        pinPos.set(f.to.g, d.toPos);
        if (!quiet) drawFocusLines(d.lines, fit, [{ ...f.from, cls: 'from' }, { ...f.to, cls: 'to' }], busPoints(), d.stops);
        if (sheetKind !== 'vehicle') renderPlanSheet(f, d);
      }
    } catch (e) {
      if (!quiet) toast(e.message);
    }
  }

  // 地図に出すバスの位置（画面を合わせるときに含める）
  // soon を渡すと、早く来る方から soon 台だけ（路線の端まで入れると引きすぎて読めない）
  function busPoints(soon = 0) {
    let refs = visibleRefs();
    if (soon && refs) refs = new Set([...refs].slice(0, soon));
    return vehicles.filter((v) => isVisible(v, refs)).map((v) => [v[1], v[2]]);
  }

  function drawFocusLines(lines, fit, pins, extra = [], segStops = [], nearOnly = false) {
    lineLayer.clearLayers();
    pinLayer.clearLayers();
    const group = [];
    for (const l of lines) {
      group.push(L.polyline(l.line, { color: '#fff', weight: 9, opacity: 0.9, interactive: false }).addTo(lineLayer));
      L.polyline(l.line, { color: `#${l.color}`, weight: 5, opacity: 0.9, interactive: false }).addTo(lineLayer);
    }
    // 強調した路線上のバス停の印（タップで選べる）。引いた地図では隠す
    const pinned = new Set(pins.map((p) => p.g));
    for (const [g, lat, lon, name] of segStops) {
      if (pinned.has(g)) continue;
      L.marker([lat, lon], { icon: stopIcon(isFav(g), null, true), title: name, alt: `バス停 ${name}`, keyboard: true })
        .on('click', () => chooseStop(g, name, [lat, lon]))
        .addTo(lineLayer);
    }
    for (const p of pins) {
      const ll = pinPos.get(p.g);
      if (!ll) continue;
      const label = p.cls === 'from' ? `出発 ${p.name}` : p.cls === 'to' ? `目的 ${p.name}` : p.name;
      L.marker(ll, {
        icon: L.divIcon({ className: 'pin-icon', html: `<span class="pin ${p.cls}">${escapeHtml(label)}</span>`, iconSize: [0, 0] }),
        interactive: false, zIndexOffset: 2000,
      }).addTo(pinLayer);
      group.push(L.circleMarker(ll, { radius: 7, color: '#0b6e4f', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(pinLayer));
    }
    if (fit && group.length) {
      // バス停を選んだときは、そのバス停ともうすぐ来るバスに合わせる。経路は区間全体に合わせる
      const b = nearOnly ? L.latLngBounds(pins.map((p) => pinPos.get(p.g)).filter(Boolean)) : L.featureGroup(group).getBounds();
      for (const p of extra) b.extend(p);
      if (b.isValid()) map.fitBounds(b, { paddingTopLeft: [30, 130], paddingBottomRight: [30, sheetPad()], maxZoom: 16 });
    }
  }
  // 下のパネルに隠れない余白（スマホ幅のときだけ）
  const sheetPad = () => (window.innerWidth < 760 ? Math.round(window.innerHeight * 0.58) : 40);

  // ---- 系統の線（焦点が無いとき） ----
  async function drawRouteLines(fit = false) {
    if (focus) return;
    lineLayer.clearLayers();
    if (!selRoutes.size) return;
    try {
      const d = await api('/api/routes/lines', { names: [...selRoutes].join(',') });
      if (focus) return;
      lineLayer.clearLayers();
      const b = L.latLngBounds([]);
      for (const r of d.routes) {
        for (const line of r.lines) {
          L.polyline(line, { color: '#fff', weight: 8, opacity: 0.85, interactive: false }).addTo(lineLayer);
          b.extend(L.polyline(line, { color: `#${r.color}`, weight: 4, opacity: 0.85, interactive: false }).addTo(lineLayer).getBounds());
        }
      }
      if (fit && b.isValid()) map.fitBounds(b, { paddingTopLeft: [30, 130], paddingBottomRight: [30, 60] });
    } catch (e) { toast(e.message); }
  }

  // ---- パネルの中身 ----
  const isFav = (g) => favorites.some((f) => f.g === g);
  function toggleFav(g, name, pos) {
    favorites = isFav(g) ? favorites.filter((f) => f.g !== g) : [...favorites, { g, name, v: dataVer, pos }];
    store.set('favs', favorites);
    renderChips();
    loadStops();
  }

  function arrivalRows(list, { plan = false } = {}) {
    return list.map((a) => el('tr', {},
      el('td', {}, badge(a.route, a.color, a.textColor)),
      el('td', {}, a.ref
        ? el('button', { class: 'stop-link', type: 'button', onclick: () => focusVehicle(a.ref) }, `${a.headsign} 行き`)
        : `${a.headsign} 行き`,
        a.platform ? el('div', { class: 'note' }, `のりば ${a.platform}`) : null,
        plan ? el('div', { class: 'note' }, `${a.stops}停先・${a.arriveApprox ? '約' : ''}${a.rideMin}分`) : null),
      el('td', { class: 'num' }, a.status === 'running'
        ? (a.stopsAway === 0 ? '次に到着' : `あと${a.stopsAway}停`)
        : el('span', { class: 'note' }, `${a.departs} 始発`)),
      el('td', { class: 'num' }, a.min === 0 ? 'まもなく' : `あと${a.min}分`,
        el('div', { class: 'note' }, plan ? `${a.time}発→${a.arriveApprox ? '約' : ''}${a.arrive}着` : a.time))));
  }

  // 到着予想を「系統＋行き先」ごとにまとめる（早く来る順）
  function groupByDest(arrivals) {
    const m = new Map();
    for (const a of arrivals) {
      const k = `${a.route}|${a.headsign}`;
      if (!m.has(k)) m.set(k, { route: a.route, color: a.color, textColor: a.textColor, headsign: a.headsign, items: [] });
      m.get(k).items.push(a);
    }
    return [...m.values()].sort((x, y) => x.items[0].min - y.items[0].min);
  }

  const waitText = (a) => (a.min === 0 ? 'まもなく' : `${a.min}`);
  function waitCell(a) {
    return el('div', { class: `wait${a.min <= 3 ? ' soon' : ''}` },
      a.min === 0 ? el('span', { class: 'wait-num' }, 'まもなく') : [el('span', { class: 'wait-pre' }, 'あと'), el('span', { class: 'wait-num' }, waitText(a)), el('span', { class: 'wait-unit' }, '分')]);
  }
  // 1 本目の補足：走行中ならあと何停、始発前なら始発時刻
  const firstNote = (a) => (a.status === 'running' ? (a.stopsAway === 0 ? '次に到着' : `あと${a.stopsAway}停`) : a.departs === a.time ? 'このバス停が始発' : `${a.departs} 始発`);

  // 系統＋行き先の 1 行（大きな「あと◯分」と、その次の便）
  function destRow(dst, { compact = false } = {}) {
    const first = dst.items?.[0];
    const later = (dst.items || []).slice(1, 3).map((a) => a.time);
    return el('li', { class: `dest${first ? '' : ' none'}` },
      el('button', {
        type: 'button', class: 'dest-btn', disabled: first?.ref ? null : true,
        'aria-label': first ? `${dst.route} ${dst.headsign}行き あと${first.min}分` : `${dst.route} ${dst.headsign}行き 60分以内になし`,
        onclick: () => first?.ref && focusVehicle(first.ref),
      },
      el('span', { class: 'dest-main' },
        el('span', { class: 'dest-head' }, badge(dst.route, dst.color, dst.textColor), el('span', { class: 'dest-name' }, dst.headsign, el('span', { class: 'nowrap' }, ' 行き'))),
        !compact && dst.via?.length ? el('span', { class: 'note' }, `${dst.via.join('・')} 経由`) : null,
        first ? el('span', { class: 'note' }, `${first.time}・${firstNote(first)}${first.platform ? `・のりば ${first.platform}` : ''}`) : null,
        !compact && later.length ? el('span', { class: 'note' }, `次は ${later.join('、')}`) : null),
      first ? waitCell(first) : el('span', { class: 'note' }, '60分以内なし')));
  }

  function renderStopSheet(f, d) {
    const dests = stopDestsCache.get(f.g);
    const fav = isFav(f.g);
    const groups = groupByDest(d.arrivals);
    // 時刻表上この停留所を通る「系統＋行き先」に、60分以内の便を重ねる。来ないものは下へ
    let rows = groups.map((g) => ({ ...g, via: dests?.find((x) => x.route === g.route && x.headsign === g.headsign)?.via }));
    if (dests) {
      const have = new Set(groups.map((g) => `${g.route}|${g.headsign}`));
      rows = rows.concat(dests.filter((x) => !have.has(`${x.route}|${x.headsign}`)).map((x) => ({ ...x, items: [] })));
    }
    openSheet('stop', [
      el('div', { class: 'row' },
        el('h2', {}, d.name),
        el('button', {
          class: 'star', type: 'button', 'aria-pressed': String(fav), 'aria-label': fav ? 'お気に入りから外す' : 'お気に入りに追加',
          onclick: () => { toggleFav(f.g, d.name, d.pos); renderStopSheet(f, d); },
        }, fav ? '★' : '☆')),
      el('div', { class: 'actions' },
        el('button', { class: 'btn primary-outline', type: 'button', onclick: () => startPlan({ from: { g: f.g, name: d.name }, to: null }) }, 'どこへ行く？'),
        el('button', { class: 'btn', type: 'button', onclick: () => startPlan({ to: { g: f.g, name: d.name } }) }, 'ここへ行く')),
      el('p', { class: 'sub' }, `${d.time} 時点・時刻表からの推定。地図にはこのバス停へ向かっているバスだけを出しています。`),
      rows.length ? el('ul', { class: 'dests' }, rows.map((r) => destRow(r))) : el('p', {}, '60分以内に来るバスはありません。'),
      d.arrivals.length ? el('details', { class: 'more' },
        el('summary', {}, '到着順の一覧（系統と行き先ごとに次の3本）'),
        el('table', {}, el('tbody', {}, arrivalRows(d.arrivals)))) : null,
    ]);
  }

  function planField(which, v) {
    return el('button', {
      type: 'button', class: `plan-field${v ? '' : ' empty'}${picking === which ? ' active' : ''}`,
      onclick: () => setPicking(which),
    }, el('span', { class: 'lbl' }, which === 'from' ? '出発' : '目的'), el('span', { class: 'val' }, v ? v.name : 'バス停を選ぶ'));
  }

  function renderPlanSheet(f, d) {
    const parts = [
      el('h2', {}, '経路'),
      el('div', { class: 'plan-box' },
        planField('from', f.from),
        el('button', { class: 'swap', type: 'button', 'aria-label': '出発と目的を入れ替える', onclick: () => startPlan({ from: f.to, to: f.from }) }, '⇅'),
        planField('to', f.to)),
    ];
    if (!f.from || !f.to) {
      parts.push(el('p', { class: 'hint' }, picking
        ? `${picking === 'from' ? '出発' : '目的'}のバス停を、上の検索・地図のバス停（拡大すると出ます）・★お気に入りから選んでください。`
        : '出発と目的のバス停を選ぶと、両方を通る系統とバスを表示します。'));
    } else if (d) {
      if (d.routes.length) parts.push(el('div', { class: 'badges' }, d.routes.map(([n, c, t]) => badge(n, c, t))));
      if (!d.routes.length) parts.push(el('p', {}, '乗り換えなしで行ける系統は見つかりませんでした。'));
      else {
        parts.push(el('p', { class: 'sub' }, `${d.time} 時点・この先60分の出発。到着の「約」は時刻表の所要時間からの目安です。`));
        if (!d.departures.length) parts.push(el('p', {}, '60分以内に出発する便はありません。'));
        else parts.push(el('table', {}, el('tbody', {}, arrivalRows(d.departures, { plan: true }))));
      }
    }
    openSheet('plan', parts);
  }

  // ---- 最初の画面：お気に入りのバス停の「次のバス」 ----
  function stopCard(g, name, arrivals, extra) {
    const groups = groupByDest(arrivals || []).slice(0, 3);
    return el('section', { class: 'card' },
      el('button', { class: 'card-head', type: 'button', onclick: () => chooseStop(g, name) },
        el('span', { class: 'card-name' }, name), extra ? el('span', { class: 'note' }, extra) : null, el('span', { class: 'chev', 'aria-hidden': 'true' }, '›')),
      arrivals == null ? el('p', { class: 'note' }, '読み込み中…')
        : groups.length ? el('ul', { class: 'dests' }, groups.map((x) => destRow(x, { compact: true })))
          : el('p', { class: 'note' }, '60分以内に来るバスはありません'));
  }

  let homeArrivals = new Map(); // g → arrivals
  async function loadHomeArrivals() {
    const list = favorites.slice(0, 6);
    const res = await Promise.all(list.map((f) => api(`/api/groups/${f.g}/arrivals`).then((d) => d.arrivals).catch(() => [])));
    homeArrivals = new Map(list.map((f, i) => [f.g, res[i]]));
  }

  function showHome() {
    const parts = [];
    if (favorites.length) {
      parts.push(el('h2', {}, '★ お気に入りのバス停'));
      parts.push(...favorites.slice(0, 6).map((f) => stopCard(f.g, f.name, homeArrivals.get(f.g))));
    } else {
      parts.push(el('h2', {}, 'バスを探す'));
      parts.push(el('p', { class: 'hint' }, 'よく使うバス停を ☆ でお気に入りにすると、ここに「あと何分」がすぐ出ます。'));
    }
    parts.push(el('div', { class: 'actions' },
      el('button', { class: 'btn primary-outline', type: 'button', onclick: () => locate(true) }, '近くのバス停'),
      el('button', { class: 'btn', type: 'button', onclick: () => startPlan() }, '経路を調べる')));
    parts.push(el('details', { class: 'more' }, el('summary', {}, '使い方'),
      el('p', { class: 'hint' },
        '地図のバス停の印（拡大すると出ます）をタップすると、来る系統と行き先、あと何分かが出ます。',
        el('br'), '「経路」で出発と目的を選ぶと、乗り換えなしで行ける系統だけを出します。',
        el('br'), '「系統」で番号を選ぶと（複数可）、その系統のバスだけを地図に出します。')));
    openSheet('home', parts);
  }
  async function refreshHome() {
    if (favorites.length) await loadHomeArrivals();
    if (sheetKind === 'home') showHome();
  }

  // ---- 近くのバス停 ----
  let nearbyData = null; // { results, arrivals: Map }
  async function showNearby(lat, lon) {
    let d;
    try { d = await api('/api/nearby', { lat: lat.toFixed(5), lon: lon.toFixed(5) }); } catch (e) { toast(e.message); return; }
    nearbyData = { results: d.results, arrivals: new Map() };
    renderNearby();
    const arr = await Promise.all(d.results.map((r) => api(`/api/groups/${r.group}/arrivals`).then((x) => x.arrivals).catch(() => [])));
    d.results.forEach((r, i) => nearbyData.arrivals.set(r.group, arr[i]));
    if (sheetKind === 'nearby') renderNearby();
  }
  function renderNearby() {
    const { results, arrivals } = nearbyData;
    openSheet('nearby', [
      el('h2', {}, '近くのバス停'),
      results.length
        ? results.map((r) => stopCard(r.group, r.name, arrivals.get(r.group), `徒歩 約${r.walkMin}分（${r.meters}m）`))
        : el('p', {}, '800m 以内にバス停が見つかりませんでした。'),
    ]);
  }

  // ---- 経路 ----
  function startPlan(part = {}) {
    const cur = focus?.kind === 'plan' ? focus : { kind: 'plan', from: null, to: null };
    const next = { kind: 'plan', from: 'from' in part ? part.from : cur.from, to: 'to' in part ? part.to : cur.to };
    picking = !next.from ? 'from' : !next.to ? 'to' : null;
    selectedRef = null;
    updatePicking();
    setFocus(next);
  }
  function setPicking(which) {
    picking = which;
    updatePicking();
    if (focus?.kind === 'plan') renderPlanSheet(focus, focusData);
    $('search').focus();
  }
  function updatePicking() {
    const label = picking === 'from' ? '出発' : '目的';
    $('picking').hidden = !picking;
    $('picking-text').textContent = picking ? `${label}のバス停を選んでください` : '';
    $('search').placeholder = picking ? `${label}のバス停を検索` : 'バス停を検索';
  }
  $('picking-cancel').addEventListener('click', () => {
    picking = null;
    updatePicking();
    if (focus?.kind === 'plan') renderPlanSheet(focus, focusData);
  });

  // バス停が選ばれた（検索・地図・お気に入り・車両の行先一覧）
  function chooseStop(g, name, latlng) {
    if (latlng) pinPos.set(g, latlng);
    if (picking) {
      const which = picking;
      const other = focus?.kind === 'plan' ? focus[which === 'from' ? 'to' : 'from'] : null;
      if (other && other.g === g) {
        toast(`${which === 'from' ? '目的' : '出発'}と同じバス停です。別のバス停を選んでください`);
        return;
      }
      picking = null;
      startPlan({ [which]: { g, name } });
      return;
    }
    selectedRef = null;
    setFocus({ kind: 'stop', g, name });
  }

  // ---- 車両の詳細 ----
  async function showVehicle(ref, quiet = false) {
    selectedRef = ref;
    renderBuses();
    let d;
    try {
      d = await api(`/api/vehicles/${ref}`);
    } catch (e) {
      if (quiet) { selectedRef = null; openSheet('vehicle', [el('h2', {}, 'この便の運行は終わりました'), el('p', { class: 'sub' }, '時刻表上の到着時刻を過ぎました。')]); return; }
      toast(e.message); return;
    }
    if (selectedRef !== ref) return;
    const rows = d.next.map((n, i) => el('tr', {},
      el('td', {}, el('button', { class: 'stop-link', type: 'button', onclick: () => chooseStop(n.group, n.name) }, n.name),
        n.platform ? el('span', { class: 'note' }, ` ${n.platform}`) : null),
      el('td', { class: 'num' }, n.time),
      el('td', { class: 'num' }, i === 0 && d.atStop ? '停車中' : `あと${n.min}分`)));
    const back = focus ? el('button', {
      class: 'btn', type: 'button',
      onclick: () => {
        selectedRef = null;
        sheetKind = null;
        renderBuses();
        if (focus.kind === 'stop' && focusData) renderStopSheet(focus, focusData); else renderPlanSheet(focus, focusData);
      },
    }, '← 戻る') : null;
    openSheet('vehicle', [
      el('h2', {}, badge(d.route, d.color, d.textColor), ` ${d.headsign} 行き`),
      el('p', { class: 'sub' }, d.routeLong || '', ' ／ 時刻表からの推定（実際の位置ではありません）'),
      el('div', { class: 'actions' }, back,
        selRoutes.has(d.route)
          ? el('span', { class: 'note' }, `${d.route}系統を表示中`)
          : el('button', { class: 'btn', type: 'button', onclick: () => toggleRoute(d.route, true) }, `${d.route}系統のバスをすべて表示`)),
      el('table', {}, el('tbody', {}, rows)),
    ]);
  }
  function focusVehicle(ref) {
    const v = vehicles.find((x) => x[0] === ref);
    if (v) map.setView([v[1], v[2]], Math.max(map.getZoom(), 15));
    showVehicle(ref);
  }

  // ---- 系統の選択 ----
  let routeList = null;
  async function openRoutePicker() {
    if (!routeList) {
      try { routeList = (await api('/api/routes')).routes; } catch (e) { toast(e.message); return; }
    }
    const grid = $('route-grid');
    grid.replaceChildren(...routeList.map(([name, color]) => el('button', {
      type: 'button', class: 'route-btn', 'aria-pressed': String(selRoutes.has(name)), style: { '--c': `#${color}` },
      onclick: (e) => {
        const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
        if (on && grid.querySelectorAll('[aria-pressed="true"]').length >= MAX_ROUTES) { toast(`系統は ${MAX_ROUTES} 個まで選べます`); return; }
        e.currentTarget.setAttribute('aria-pressed', String(on));
      },
    }, name)));
    $('route-picker').showModal();
  }
  $('route-clear').addEventListener('click', () => $('route-grid').querySelectorAll('.route-btn').forEach((b) => b.setAttribute('aria-pressed', 'false')));
  $('route-done').addEventListener('click', () => {
    const names = [...$('route-grid').querySelectorAll('[aria-pressed="true"]')].map((b) => b.textContent);
    $('route-picker').close();
    applyRoutes(new Set(names));
  });
  function toggleRoute(name, on) {
    const next = new Set(selRoutes);
    if (on) next.add(name); else next.delete(name);
    if (next.size > MAX_ROUTES) { toast(`系統は ${MAX_ROUTES} 個まで選べます`); return; }
    applyRoutes(next);
  }
  // 系統を選んだら、バス停・経路の絞り込みを外して系統の表示にする
  function applyRoutes(set) {
    selRoutes = set;
    store.set('routes', [...selRoutes]);
    selectedRef = null;
    picking = null;
    updatePicking();
    hideSheet();
    setFocus(null, { lineFit: true });
  }

  // ---- 上のチップ ----
  function renderChips() {
    $('chip-plan').classList.toggle('on', focus?.kind === 'plan');
    $('chip-routes').classList.toggle('on', selRoutes.size > 0);
    const names = [...selRoutes];
    $('chip-routes').textContent = names.length ? `系統 ${names.slice(0, 3).join('・')}${names.length > 3 ? ` 他${names.length - 3}` : ''}` : '系統';
    $('chip-all').setAttribute('aria-pressed', String(showAll));
    $('fav-chips').replaceChildren(...favorites.map((f) => el('button', {
      type: 'button', class: `chip fav${focus?.kind === 'stop' && focus.g === f.g ? ' on' : ''}`,
      onclick: () => chooseStop(f.g, f.name),
    }, f.name)));
  }
  $('chip-plan').addEventListener('click', () => {
    if (focus?.kind === 'plan') { picking = null; updatePicking(); setFocus(null); } else startPlan();
  });
  $('chip-routes').addEventListener('click', openRoutePicker);
  $('chip-all').addEventListener('click', () => {
    showAll = !showAll;
    store.set('all', showAll);
    renderChips();
    renderBuses();
    updateClock();
    if (showAll && sheetKind === 'home') hideSheet();
  });

  // ---- 地図のバス停 ----
  // バス停の標識（緑の丸にバスの絵。お気に入りは金色の縁と★）
  const STOP_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="#fff" d="M6 3h12a2 2 0 0 1 2 2v10a2 2 0 0 1-1 1.7V19a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H8v1a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-2.3A2 2 0 0 1 4 15V5a2 2 0 0 1 2-2zm0 3v5h12V6H6zm1.5 7.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4zm9 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z"/></svg>';
  const stopIcon = (fav, name, small = false) => L.divIcon({
    className: 'stop-icon',
    html: `<span class="stop-sign${fav ? ' fav' : ''}${small ? ' small' : ''}">${STOP_SVG}</span>${name ? `<span class="stop-name">${escapeHtml(name)}</span>` : ''}`,
    iconSize: small ? [20, 20] : [26, 26], iconAnchor: small ? [10, 10] : [13, 13],
  });
  let stopsTimer = null;
  function loadStops() {
    clearTimeout(stopsTimer);
    stopsTimer = setTimeout(async () => {
      if (map.getZoom() < STOPS_MIN_ZOOM) { stopLayer.clearLayers(); return; }
      const b = map.getBounds();
      try {
        const d = await api('/api/stops', { bbox: [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map((x) => x.toFixed(4)).join(',') });
        stopLayer.clearLayers();
        const showName = map.getZoom() >= 17;
        for (const [gi, lat, lon, name, platform] of d.stops) {
          const label = platform ? `${name}（${platform}）` : name;
          L.marker([lat, lon], {
            icon: stopIcon(isFav(gi), showName ? name : null),
            title: label, alt: `バス停 ${label}`, keyboard: true, riseOnHover: true,
          })
            .on('click', () => chooseStop(gi, name, [lat, lon]))
            .addTo(stopLayer);
        }
      } catch { /* 次の移動で再試行 */ }
    }, 250);
  }
  map.on('moveend', () => { renderBuses(); loadStops(); });

  // ---- 検索 ----
  const input = $('search');
  const results = $('search-results');
  let searchTimer = null;
  async function runSearch() {
    const q = input.value.trim();
    if (!q) { results.hidden = true; return; }
    try {
      const d = await api('/api/search', { q });
      results.replaceChildren(...(d.results.length
        ? d.results.map((r) => el('li', {}, el('button', {
          type: 'button',
          onclick: () => {
            results.hidden = true;
            input.value = '';
            input.blur();
            chooseStop(r.group, r.name, [r.lat, r.lon]);
          },
        }, el('span', { class: 'res-name' }, isFav(r.group) ? `★ ${r.name}` : r.name),
        el('span', { class: 'res-routes' }, r.routes?.length ? r.routes.join('・') : '乗れる系統なし'))))
        : [el('li', { class: 'empty' }, '見つかりませんでした')]));
      results.hidden = false;
    } catch (e) { toast(e.message); }
  }
  input.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); });
  $('search-form').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });
  document.addEventListener('click', (e) => { if (!$('search-form').contains(e.target)) results.hidden = true; });

  // ---- 現在地 ----
  // 現在地を出し、近くのバス停と次のバスを一覧にする
  function locate(nearbyToo = true) {
    if (!navigator.geolocation) { toast('この端末では現在地を使えません'); return; }
    const btn = $('locate');
    btn.classList.add('active');
    navigator.geolocation.getCurrentPosition((pos) => {
      const ll = [pos.coords.latitude, pos.coords.longitude];
      if (meLayer) map.removeLayer(meLayer);
      meLayer = L.layerGroup([
        L.circle(ll, { radius: pos.coords.accuracy, weight: 1, color: '#1a73e8', fillOpacity: 0.1, interactive: false }),
        L.circleMarker(ll, { radius: 7, color: '#fff', weight: 2, fillColor: '#1a73e8', fillOpacity: 1, interactive: false }),
      ]).addTo(map);
      map.setView(ll, 17); // 近くのバス停の印が出る縮尺
      btn.classList.remove('active');
      if (nearbyToo) {
        picking = null;
        updatePicking();
        if (focus) setFocus(null, { hint: false });
        selectedRef = null;
        showNearby(ll[0], ll[1]);
      }
    }, (err) => {
      btn.classList.remove('active');
      toast(err.code === 1 ? '位置情報の利用が許可されていません' : '現在地を取得できませんでした');
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
  }
  $('locate').addEventListener('click', () => locate(true));

  // ---- このアプリについて ----
  const about = $('about');
  $('about-open').addEventListener('click', () => about.showModal());
  // データの版が変わっていたら、お気に入りを名前（同名なら近い方）で引き直す
  async function reconcileFavorites() {
    if (!dataVer) return;
    const stale = favorites.filter((f) => f.v !== dataVer);
    if (!stale.length) return;
    const lost = [];
    const next = await Promise.all(favorites.map(async (f) => {
      if (f.v === dataVer) return f;
      const d = await api('/api/search', { q: f.name }).catch(() => null);
      if (!d) return f; // 次回やり直す
      const same = d.results.filter((r) => r.name === f.name);
      if (!same.length) { lost.push(f.name); return null; }
      const dist = (r) => (f.pos ? (r.lat - f.pos[0]) ** 2 + (r.lon - f.pos[1]) ** 2 : 0);
      const r = same.reduce((a, b) => (dist(b) < dist(a) ? b : a));
      return { g: r.group, name: r.name, v: dataVer, pos: [r.lat, r.lon] };
    }));
    const seen = new Set();
    favorites = next.filter((f) => f && !seen.has(f.g) && seen.add(f.g));
    store.set('favs', favorites);
    if (lost.length) toast(`時刻表の更新で見つからなくなったお気に入り：${lost.join('、')}`);
  }

  const aboutReady = api('/api/about', {}, { cache: 'no-cache' }).then((d) => {
    dataVer = d.data || null;
    $('feed-date').textContent = d.feedDate || '-';
    if (d.updatedAt) {
      const t = new Date(d.updatedAt);
      $('fetched-at').textContent = isNaN(t) ? '-' : t.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short' });
    }
    if (d.contact && /^https?:\/\//.test(d.contact)) $('contact').href = d.contact;
    else if (d.contact && d.contact.includes('@')) $('contact').href = `mailto:${d.contact}`;
  }).catch(() => {});

  // ---- 定期更新（画面が見えている間だけ。上限に達したら 5 分おき） ----
  let timer = null;
  function start() { if (!timer) { refreshVehicles(); timer = setInterval(refreshVehicles, limited ? LIMITED_REFRESH_MS : REFRESH_MS); } }
  function stop() { clearInterval(timer); timer = null; }
  function restartTimer() {
    if (!timer) return;
    clearInterval(timer);
    timer = setInterval(refreshVehicles, limited ? LIMITED_REFRESH_MS : REFRESH_MS);
  }
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));

  // 版が分かってから（お気に入りを引き直してから）表示を始める。about が失敗しても始める
  aboutReady.then(reconcileFavorites).catch(() => {}).finally(() => {
    renderChips();
    setFocus(null);
    start();
    loadStops();
  });
})();
