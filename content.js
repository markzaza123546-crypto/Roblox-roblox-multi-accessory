// ใช้สำหรับดีบักจาก Console เท่านั้น (ไม่มี UI) — logic หลักอยู่ใน hook.js แล้ว
(() => {
  if (window.__rbxMultiAcc) return;
  window.__rbxMultiAcc = true;
  window.__multiAccessoryDebug = true;
})();
