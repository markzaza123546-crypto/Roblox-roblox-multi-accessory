// Roblox Multi-Accessory v0.9.0
// ดัก PATCH /v4/avatar → ใส่ของเดิมกลับเข้าไป → อัปเดต React state ของ Roblox แบบปลอดภัย
// v0.9.0: แก้ sig() ที่ทำให้หา hook ไม่เจอ, ใช้ diff ระหว่าง "สิ่งที่ UI เชื่อ" กับ "ของจริงบนเซิร์ฟเวอร์",
//         sync React ซ้ำหลายรอบ, อัปเดตสถานะเฉพาะเมื่อ PATCH สำเร็จ
(() => {
  if (window.__rbxMAHook) return;
  window.__rbxMAHook = true;

  const AVATAR_URL = "https://avatar.roblox.com/v4/avatar";
  const STATIC_TYPES = new Set([8, 41, 42, 43, 44, 45, 46, 47]);
  const STACKABLE_TYPES = new Set([...STATIC_TYPES, 64, 65, 66, 67, 68, 69, 70, 71, 72, 76, 77]);

  let serverAssets = null; // ของที่สวมจริงบนเซิร์ฟเวอร์
  let clientView = null;   // ของที่ UI ของ Roblox "เชื่อ" ว่าสวมอยู่
  let lastClickedId = null;
  // ตั้งเป็น true เพื่อให้สคริปต์พยายามอัปเดต checkmark ใน React (เสี่ยงหน้าขาวถ้า Roblox เปลี่ยนโครงสร้าง)
  const SYNC_REACT = false; // เลิกแตะ state ของ React (เสี่ยงหน้าขาว) → ใช้ overlay แทน
  // ถ้า sync checkmark ไม่สำเร็จ/ไม่ตรง ให้รีโหลดหน้าเพื่อให้ UI ตรงกับเซิร์ฟเวอร์ (ตั้ง false เพื่อปิด)
  const RELOAD_FALLBACK = false;
  const typeCache = new Map();

  // ---- ตัวป้องกันหน้าขาว: ถ้า sync ทำให้หน้าพัง รอบถัดไปจะปิด sync ให้อัตโนมัติ ----
  const GUARD_KEY = "__ma_sync_guard";
  const ERR_KEY = "__ma_last_error";
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  if (lsGet(GUARD_KEY) === "pending") {
    lsSet(GUARD_KEY, "disabled");
    console.warn("[MultiAccessory] รอบก่อนหน้าหน้าพังหลัง sync → ปิด sync อัตโนมัติ. error ล่าสุด:", lsGet(ERR_KEY));
  }
  const syncAllowed = () => lsGet(GUARD_KEY) !== "disabled";
  let watchUntil = 0;
  const recordErr = (msg) => {
    if (Date.now() < watchUntil) lsSet(ERR_KEY, String(msg).slice(0, 400));
  };
  window.addEventListener("error", (e) => recordErr(`${e.message} @ ${e.filename}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) => recordErr(e.reason?.stack || e.reason));
  const origConsoleError = console.error;
  console.error = function (...a) {
    try { recordErr(a.map((x) => x?.stack || x?.message || String(x)).join(" ")); } catch {}
    return origConsoleError.apply(this, a);
  };
  const uiShape = new Map(); // id -> object ในรูปแบบที่ UI ของ Roblox ใช้เอง
  const rememberShapes = (arr) => {
    for (const a of arr || []) if (a?.id != null) uiShape.set(sid(a), clone(a));
  };

  const clone = (v) => {
    try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
  };
  const sid = (a) => String(a?.id);
  const idSet = (arr) => new Set((arr || []).filter((a) => a?.id != null).map(sid));
  const idList = (arr) => (arr || []).filter((a) => a?.id != null).map(sid);
  const sigOfIds = (list) => [...list].map(String).sort().join(",");
  const sig = (arr) => sigOfIds(idList(arr));

  function findAssets(value, seen = new WeakSet()) {
    if (!value || typeof value !== "object" || seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value.assets) &&
        value.assets.every((a) => a && typeof a === "object" && Object.prototype.hasOwnProperty.call(a, "id"))) {
      return value.assets;
    }
    for (const key of Object.keys(value)) {
      const found = findAssets(value[key], seen);
      if (found) return found;
    }
    return null;
  }

  function idFromClick(target, path) {
    const nodes = [...(path || []), target];
    for (let el = target; el && nodes.length < 25; el = el.parentElement) nodes.push(el);
    for (const el of nodes) {
      if (!el || !el.getAttribute) continue;
      const match = String(el.getAttribute("href") || "").match(/\/catalog\/(\d+)/i);
      if (match) return match[1];
      for (const at of el.attributes || []) {
        if (/^(data-)?(item|asset|target)[-_]?id$/i.test(at.name) && /^\d+$/.test(at.value)) {
          return at.value;
        }
      }
    }
    return null;
  }

  document.addEventListener("click", (e) => {
    const id = idFromClick(e.target, e.composedPath?.());
    if (id) lastClickedId = id;
  }, true);

  // ชนิดไอเทม: อ่านจากตัว asset เองก่อน (ไม่ต้องพึ่ง API) แล้วค่อยถาม API
  async function getTypeFor(a) {
    const direct = Number(a?.assetType?.id ?? a?.assetTypeId ?? (typeof a?.assetType === "number" ? a.assetType : NaN));
    if (Number.isFinite(direct)) { typeCache.set(String(a.id), direct); return direct; }
    for (let i = 0; i < 3; i++) {
      const t = await getType(a.id);
      if (t != null) return t;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
    console.warn("[MultiAccessory] หาชนิดของ", a?.id, "ไม่ได้ → ถือว่าซ้อนไม่ได้");
    return null;
  }

  async function getType(id) {
    const key = String(id);
    if (typeCache.has(key)) return typeCache.get(key);
    let type = null;
    try {
      const res = await fetch(`https://catalog.roblox.com/v1/catalog/items/${encodeURIComponent(key)}/details?itemType=Asset`,
        { credentials: "include" });
      if (res.ok) {
        const value = Number((await res.json())?.assetType);
        if (Number.isFinite(value)) type = value;
      }
    } catch {}
    if (type == null) {
      try {
        const res = await fetch(`https://economy.roblox.com/v2/assets/${encodeURIComponent(key)}/details`,
          { credentials: "include" });
        if (res.ok) {
          const j = await res.json();
          const value = Number(j?.AssetTypeId ?? j?.assetTypeId ?? j?.AssetType ?? j?.assetType);
          if (Number.isFinite(value)) type = value;
        }
      } catch {}
    }
    if (type != null) typeCache.set(key, type); // ไม่ cache ค่า null เผื่อลองใหม่ได้
    return type;
  }

  async function refreshBaseline() {
    try {
      const res = await origFetch(AVATAR_URL, { credentials: "include" });
      if (!res.ok) return;
      const assets = findAssets(await res.json());
      if (assets) {
        serverAssets = assets.map(clone);
        if (!clientView) clientView = assets.map(clone);
      }
    } catch (e) {
      console.warn("[MultiAccessory] โหลดสถานะไม่สำเร็จ:", e?.message || e);
    }
  }

  function assetsPath(json) {
    const model = json?.avatarDefinition?.updateAvatarModel;
    if (model && Array.isArray(model.assets)) {
      return { arr: model.assets, set: (v) => { model.assets = v; } };
    }
    if (Array.isArray(json?.assets)) {
      return { arr: json.assets, set: (v) => { json.assets = v; } };
    }
    return null;
  }

  // ---------- อัปเดต React state แบบปลอดภัย ----------
  // หา hook เฉพาะบนสาย ancestor ของการ์ด/checkmark → ไม่ไปโดน state ของ component อื่น
  function findAncestorHook(sigs) {
    const starts = [];
    for (const mark of document.querySelectorAll(".item-card-equipped")) starts.push(mark);
    for (const anchor of document.querySelectorAll('a[href*="/catalog/"]')) {
      const card = anchor.closest(".item-card, [class*='item-card'], [data-testid*='item-card']");
      if (card) starts.push(card);
    }

    const seen = new WeakSet();
    for (const el of starts) {
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
      if (!key) continue;
      let fiber = el[key];
      let depth = 0;
      while (fiber && depth < 80) {
        if (!seen.has(fiber)) {
          seen.add(fiber);
          let hook = fiber.memoizedState;
          for (let i = 0; hook && i < 60; i++, hook = hook.next) {
            const value = hook.memoizedState;
            if (!Array.isArray(value) || value.length === 0) continue;
            if (!value.every((a) => a && typeof a === "object" && "id" in a)) continue;
            if (!sigs.has(sig(value))) continue;
            if (!hook.queue?.dispatch) continue;
            // ต้องเป็น useState ธรรมดา (dispatch(fn) ใช้ได้) ไม่ใช่ useReducer แบบกำหนดเอง
            const red = hook.queue.lastRenderedReducer;
            let isBasic = false;
            try { isBasic = typeof red === "function" && red(1, (x) => x + 1) === 2; } catch {}
            if (!isBasic) continue;
            return hook;
          }
        }
        fiber = fiber.return;
        depth++;
      }
    }
    return null;
  }

  // คืน "done" ถ้า state ตรงกับที่ต้องการแล้ว / dispatch แล้ว, คืน false ถ้ายังไม่เจอ hook
  function syncReactState(beforeSig, afterAssets) {
    try {
      const afterSig = sig(afterAssets);
      const hook = findAncestorHook(new Set([beforeSig, afterSig]));
      if (!hook) return false;

      rememberShapes(hook.memoizedState);
      if (sig(hook.memoizedState) === afterSig) return "done";
      if (!syncAllowed()) return "skip";

      // ตรวจว่ารูปแบบ object ที่จะใส่ ตรงกับของเดิมใน state (กัน render crash)
      const keyOf = (o) => Object.keys(o || {}).filter((k) => k !== "meta").sort().join(",");
      const refKeys = hook.memoizedState.length ? keyOf(hook.memoizedState[0]) : null;
      const planned = afterAssets
        .map((a) => hook.memoizedState.find((x) => sid(x) === sid(a)) || uiShape.get(sid(a)))
        .filter(Boolean);
      if (refKeys && planned.some((o) => keyOf(o) !== refKeys)) {
        console.warn("[MultiAccessory] รูปแบบข้อมูลไม่ตรงกับ UI → ข้าม sync", {
          ui: refKeys,
          ours: planned.map(keyOf),
        });
        return "skip";
      }

      lsSet(GUARD_KEY, "pending");
      lsSet(ERR_KEY, "");
      watchUntil = Date.now() + 4000;
      setTimeout(() => {
        if (document.querySelector('.item-card, [class*="item-card"]')) lsSet(GUARD_KEY, "ok");
      }, 2000);

      hook.queue.dispatch((prev) => {
        if (!Array.isArray(prev)) return prev;
        const s = sig(prev);
        if (s !== beforeSig && s !== afterSig) return prev;
        // ใช้เฉพาะ object ที่ Roblox สร้างเอง (กัน render crash จากรูปแบบข้อมูลไม่ตรง)
        const prevMap = new Map(prev.filter((a) => a?.id != null).map((a) => [sid(a), a]));
        const next = [];
        for (const a of afterAssets) {
          const base = prevMap.get(sid(a)) || uiShape.get(sid(a));
          if (base) next.push(clone(base));
        }
        return next;
      });
      console.log("[MultiAccessory] dispatch →", idList(afterAssets));
      return "done";
    } catch (e) {
      console.warn("[MultiAccessory] syncReactState ล้มเหลว (ข้ามไป):", e?.message || e);
      return false;
    }
  }

  // ตรวจจากหน้าเว็บว่า checkmark ของการ์ดที่เห็นอยู่ตรงกับรายการที่ควรสวมไหม (อ่านอย่างเดียว ไม่แก้ DOM)
  function domMatches(afterIds) {
    const want = new Set(afterIds);
    for (const anchor of document.querySelectorAll('a[href*="/catalog/"]')) {
      const m = String(anchor.getAttribute("href")).match(/\/catalog\/(\d+)/i);
      const card = anchor.closest(".item-card, [class*='item-card'], [data-testid*='item-card']");
      if (!m || !card) continue;
      const equipped = !!card.querySelector(".item-card-equipped");
      if (equipped !== want.has(m[1])) return false;
    }
    return true;
  }

  function fallbackReload(reason) {
    console.warn("[MultiAccessory] sync ไม่สำเร็จ (" + reason + ")", RELOAD_FALLBACK ? "→ รีโหลดหน้า" : "");
    if (lsGet(GUARD_KEY) === "pending") lsSet(GUARD_KEY, "ok"); // หน้ายังอยู่ ไม่ใช่ crash
    if (RELOAD_FALLBACK) setTimeout(() => location.reload(), 300);
  }

  function syncWithRetry(info) {
    const delays = [0, 200, 600, 1500];
    const afterIds = idList(info.after);
    const attempt = (i) => {
      const r = syncReactState(info.beforeSig, info.after);
      if (r === "done") {
        clientView = info.after.map(clone);
        setTimeout(() => {
          if (!domMatches(afterIds)) fallbackReload("checkmark ไม่ตรง");
          else console.log("[MultiAccessory] checkmark ตรงแล้ว", afterIds);
        }, 600);
        return;
      }
      if (r === "skip") return fallbackReload("ข้ามการ sync");
      if (i + 1 < delays.length) setTimeout(() => attempt(i + 1), delays[i + 1]);
      else fallbackReload("ไม่พบ state hook");
    };
    setTimeout(() => attempt(0), delays[0]);
  }

  // เรียกหลังได้ response จากเซิร์ฟเวอร์
  function afterResponse(ok, info) {
    if (!ok || !info) return;
    serverAssets = info.after.map(clone);
    if (info.modified) overlayOn = true;
    schedulePaint();
    if (info.modified) {
      clientView = info.outgoing.map(clone); // UI ยังเชื่อว่าเป็นตามที่ส่ง จนกว่า sync สำเร็จ
      if (SYNC_REACT) syncWithRetry(info);
      else console.log("[MultiAccessory] ส่งสำเร็จ → overlay แสดงสถานะจริง", idList(info.after));
    } else {
      clientView = info.after.map(clone);
    }
  }

  // ---------- ตัวจัดการหลัก ----------
  // send(newBody, info) ; info = { modified, outgoing, after, beforeSig }
  async function handleWear(body, kind, send) {
    let sent = false;
    const guarded = (b, i) => { sent = true; return send(b, i); };
    try {
      return await handleWearInner(body, kind, guarded);
    } catch (e) {
      console.error("[MultiAccessory] error:", e);
      if (!sent) return send(body, null); // ส่ง request เดิมของ Roblox ตามปกติ
    }
  }

  async function handleWearInner(body, kind, send) {
    let json;
    try { json = JSON.parse(body); } catch { return send(body, null); }
    const path = assetsPath(json);
    if (!path) return send(body, null);
    if (!serverAssets) await refreshBaseline();
    if (!serverAssets) return send(body, null);

    const clicked = lastClickedId ? String(lastClickedId) : null;
    lastClickedId = null;

    const outgoing = path.arr.map(clone);
    rememberShapes(outgoing);
    const view = clientView ? clientView.map(clone) : serverAssets.map(clone);
    const viewIds = idSet(view);
    const outIds = idSet(outgoing);
    const outById = new Map(outgoing.filter((a) => a?.id != null).map((a) => [sid(a), a]));

    // สิ่งที่ผู้ใช้ "ทำ" ในรอบนี้ (เทียบกับสิ่งที่ UI เชื่อ ไม่ใช่เทียบกับเซิร์ฟเวอร์)
    let added = outgoing.filter((a) => a?.id != null && !viewIds.has(sid(a)));
    let removedIds = new Set(view.filter((a) => !outIds.has(sid(a))).map(sid));

    // ถ้ากดถอดชิ้นที่รู้ id แน่ ๆ ให้ถอดเฉพาะชิ้นนั้น
    if (clicked && removedIds.has(clicked) && added.length === 0) {
      removedIds = new Set([clicked]);
    }

    // UI คิดว่ายังไม่ได้ใส่ แต่เซิร์ฟเวอร์ใส่อยู่แล้ว → ผู้ใช้ต้องการถอดชิ้นนั้น (กดครั้งเดียวพอ)
    {
      const serverIds = idSet(serverAssets);
      if (added.length === 1 && serverIds.has(sid(added[0])) && (!clicked || clicked === sid(added[0]))) {
        removedIds = new Set([sid(added[0])]);
        added = [];
        console.log("[MultiAccessory] toggle ถอด", [...removedIds]);
      } else if (clicked && added.length === 0 && removedIds.has(clicked) &&
                 !serverIds.has(clicked) && uiShape.has(clicked)) {
        // UI คิดว่าใส่อยู่ (ส่งคำสั่งถอด) แต่จริง ๆ ไม่ได้ใส่ → ผู้ใช้อยากใส่
        added = [clone(uiShape.get(clicked))];
        removedIds = new Set();
        console.log("[MultiAccessory] toggle ใส่", clicked);
      }
    }

    console.log("[MultiAccessory] request", kind, {
      clicked,
      added: added.map(sid),
      removed: [...removedIds],
      server: idList(serverAssets),
      ui: idList(view),
    });

    // ใส่ของ: ถ้าซ้อนได้ → ไม่เอา "ของที่ถูกแทนที่" ออก
    if (added.length > 0) {
      const types = await Promise.all(added.map((a) => getTypeFor(a)));
      const allStackable = types.every((t) => STACKABLE_TYPES.has(t));
      if (allStackable) {
        removedIds = new Set();

        // จำกัด 10 ชิ้นสำหรับ accessory ปกติ
        const serverTypes = await Promise.all(serverAssets.map((a) => getTypeFor(a)));
        const staticNow = serverTypes.filter((t) => STATIC_TYPES.has(t)).length;
        const staticAdd = types.filter((t) => STATIC_TYPES.has(t)).length;
        if (staticAdd > 0 && staticNow + staticAdd > 10) {
          console.log("[MultiAccessory] ครบ 10 ชิ้น");
          path.set(serverAssets.map(clone));
          return send(JSON.stringify(json), {
            modified: true,
            outgoing,
            after: serverAssets.map(clone),
            beforeSig: sig(outgoing),
          });
        }
      }
    }

    // คำนวณรายการใหม่ = ของจริงบนเซิร์ฟเวอร์ − ที่ถอด + ที่เพิ่ม
    const target = [];
    const seen = new Set();
    for (const a of serverAssets) {
      const k = sid(a);
      if (removedIds.has(k) || seen.has(k)) continue;
      seen.add(k);
      const raw = outById.get(k);
      const merged = raw ? { ...clone(a), ...clone(raw) } : clone(a);
      if (raw && raw.meta == null && a.meta != null) merged.meta = clone(a.meta);
      target.push(merged);
    }
    for (const a of added) {
      const k = sid(a);
      if (seen.has(k)) continue;
      seen.add(k);
      target.push(clone(a));
    }

    const modified = sig(target) !== sig(outgoing);
    if (modified) {
      path.set(target);
      console.log("[MultiAccessory] ส่งรายการ", idList(target), "(UI ส่งมา", idList(outgoing), ")");
    }
    return send(modified ? JSON.stringify(json) : body, {
      modified,
      outgoing,
      after: target,
      beforeSig: sig(outgoing),
    });
  }


  // ================= Overlay: วาดเครื่องหมายถูกให้ตรงกับของจริง (ไม่แตะ React) =================
  // overlay อยู่นอก React root จึงไม่ทำให้ component พัง; ชิ้นที่ไม่ได้ใส่แล้วแต่ UI ยังขึ้นถูก → ซ่อนด้วย display:none
  let overlayOn = false;
  let ovRoot = null;
  let paintQueued = false;
  const ovNodes = new Map(); // card element -> overlay node
  
  function ensureOvRoot() {
    if (ovRoot && ovRoot.isConnected) return ovRoot;
    ovRoot = document.createElement("div");
    ovRoot.id = "__ma_overlay";
    ovRoot.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:10;pointer-events:none;";
    document.documentElement.appendChild(ovRoot);
    return ovRoot;
  }

  // หา "การ์ดทั้งใบ" ของไอเทมหนึ่งชิ้น: ไต่ขึ้นจากลิงก์ตราบใดที่ยังมีไอเทมเดียวและรูปเดียว
  function cardRootFor(anchor) {
    let best = anchor;
    for (let i = 0; i < 5; i++) {
      const p = best.parentElement;
      if (!p || p === document.body) break;
      const ids = new Set();
      for (const a of p.querySelectorAll('a[href*="/catalog/"]')) {
        const m = String(a.getAttribute("href")).match(/\/catalog\/(\d+)/i);
        if (m) ids.add(m[1]);
      }
      if (ids.size > 1) break;
      if (p.querySelectorAll("img, canvas").length > 1) break;
      best = p;
    }
    return best;
  }

  function listCards() {
    const out = [];
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href*="/catalog/"]')) {
      const m = String(a.getAttribute("href")).match(/\/catalog\/(\d+)/i);
      if (!m) continue;
      const card = cardRootFor(a);
      if (seen.has(card)) continue;
      seen.add(card);
      out.push({ id: m[1], card });
    }
    return out;
  }

  // ช่องรูปสี่เหลี่ยมจัตุรัสของการ์ด (ไม่รวมชื่อไอเทม)
  function tileOf(card) {
    const img = card.querySelector("img, canvas");
    if (!img) return null;
    const ir = img.getBoundingClientRect();
    if (ir.width < 20 || ir.height < 20) return null;
    let tile = img;
    let p = img.parentElement;
    while (p && p !== card.parentElement) {
      const r = p.getBoundingClientRect();
      if (Math.abs(r.width - r.height) <= 3 && r.width >= ir.width - 1 && r.width <= ir.width * 1.6) {
        tile = p;
        p = p.parentElement;
      } else break;
    }
    return tile;
  }

  function makeFake() {
    const n = document.createElement("div");
    n.style.cssText = "position:absolute;background:rgba(40,40,48,.5);";
    n.innerHTML =
      '<div style="position:absolute;top:6px;right:6px;width:16px;height:16px;border-radius:50%;' +
      'background:#fff;display:flex;align-items:center;justify-content:center;">' +
      '<svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 5.2l2 2L8 3" fill="none" stroke="#393b3d" ' +
      'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg></div>';
    return n;
  }

  function unhideAll() {
    for (const el of document.querySelectorAll("[data-ma-hide]")) {
      el.removeAttribute("data-ma-hide");
      el.style.removeProperty("display");
    }
  }

  function clearOverlay() {
    for (const n of ovNodes.values()) n.remove();
    ovNodes.clear();
    unhideAll();
  }

  function paint() {
    paintQueued = false;
    try {
      if (!overlayOn || !serverAssets) { if (ovNodes.size || document.querySelector("[data-ma-hide]")) clearOverlay(); return; }
      const want = idSet(serverAssets);
      const root = ensureOvRoot();
      const alive = new Set();

      for (const { id, card } of listCards()) {
        const should = want.has(id);
        const real = card.querySelector(".item-card-equipped");
        if (real) {
          if (should && real.hasAttribute("data-ma-hide")) {
            real.removeAttribute("data-ma-hide");
            real.style.removeProperty("display");
          } else if (!should && !real.hasAttribute("data-ma-hide")) {
            real.setAttribute("data-ma-hide", "1");
            real.style.setProperty("display", "none", "important");
          }
        }
        const realVisible = !!real && !real.hasAttribute("data-ma-hide");
        if (!should || realVisible) continue;

        const tile = tileOf(card);
        if (!tile) continue;
        const rect = tile.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 20) continue;
        let node = ovNodes.get(card);
        if (!node) { node = makeFake(); ovNodes.set(card, node); root.appendChild(node); }
        node.style.left = rect.left + "px";
        node.style.top = rect.top + "px";
        node.style.width = rect.width + "px";
        node.style.height = rect.height + "px";
        try { node.style.borderRadius = getComputedStyle(tile).borderRadius; } catch {}
        alive.add(card);
      }
      for (const [card, node] of [...ovNodes]) {
        if (!alive.has(card)) { node.remove(); ovNodes.delete(card); }
      }
    } catch (e) {
      console.warn("[MultiAccessory] overlay error (ข้าม):", e?.message || e);
    }
  }

  function schedulePaint() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(paint);
  }

  function startOverlayWatch() {
    const mo = new MutationObserver((muts) => {
      if (!overlayOn) return;
      if (muts.every((m) => ovRoot && ovRoot.contains(m.target))) return;
      schedulePaint();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener("scroll", schedulePaint, { capture: true, passive: true });
    window.addEventListener("resize", schedulePaint, { passive: true });
    setInterval(() => { if (overlayOn) schedulePaint(); }, 700);
  }
  if (document.documentElement) startOverlayWatch();
  else document.addEventListener("DOMContentLoaded", startOverlayWatch, { once: true });

  // ---------- fetch ----------
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const input = args[0];
    const url = String(input?.url ?? input);
    const init = args[1] || {};
    const method = String(init.method ?? input?.method ?? "GET").toUpperCase();
    const isV4 = method === "PATCH" && url.startsWith(AVATAR_URL);
    const isV2 = method === "POST" && /set-wearing-assets/i.test(url);
    if (method !== "GET" && /avatar\.roblox\.com\/v\d\/outfits\/\d+\/wear/i.test(url)) {
      overlayOn = false;
      schedulePaint();
      const p = origFetch.apply(this, args);
      p.then(() => { clientView = null; return refreshBaseline(); }).catch(() => {});
      return p;
    }
    if ((!isV4 && !isV2) || typeof init.body !== "string") return origFetch.apply(this, args);

    let resolveOut, rejectOut;
    const out = new Promise((resolve, reject) => { resolveOut = resolve; rejectOut = reject; });
    void handleWear(init.body, isV4 ? "v4" : "v2", async (newBody, info) => {
      try {
        const res = await origFetch.call(this, input, { ...init, body: newBody });
        afterResponse(res.ok, info);
        resolveOut(res);
      } catch (e) { rejectOut(e); }
    });
    return out;
  };

  // ---------- XHR ----------
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__rbxMAReq = { method: String(method || "GET").toUpperCase(), url: String(url || "") };
    return origOpen.apply(this, arguments);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    const req = this.__rbxMAReq;
    const isV4 = req?.method === "PATCH" && req.url.startsWith(AVATAR_URL);
    const isV2 = req?.method === "POST" && /set-wearing-assets/i.test(req.url);
    if ((!isV4 && !isV2) || typeof body !== "string") return origSend.apply(this, arguments);

    void handleWear(body, isV4 ? "v4" : "v2", (newBody, info) => {
      this.addEventListener("loadend", () => {
        afterResponse(this.status >= 200 && this.status < 300, info);
      }, { once: true });
      return origSend.call(this, newBody);
    });
    return undefined;
  };

  window.__multiAccessory = {
    enableSync: () => { lsSet(GUARD_KEY, "ok"); return "sync เปิดแล้ว (รีเฟรชหน้า)"; },
    lastError: () => lsGet(ERR_KEY),
    syncState: () => lsGet(GUARD_KEY),
    get assets() { return serverAssets?.map(clone) ?? null; },
    get ui() { return clientView?.map(clone) ?? null; },
    refresh: async () => { clientView = null; await refreshBaseline(); },
    sync: () => {
      if (serverAssets && clientView) {
        return syncReactState(sig(clientView), serverAssets.map(clone));
      }
      return false;
    },
    debugHook: (ids) => {
      const hook = findAncestorHook(new Set([sigOfIds(ids || [])]));
      return hook ? idList(hook.memoizedState) : null;
    },
    async worn() {
      const res = await origFetch(AVATAR_URL, { credentials: "include" });
      return findAssets(await res.json()) || [];
    },
  };

  console.log("[MultiAccessory] พร้อมแล้ว v0.9.6");
  void refreshBaseline();
})();
