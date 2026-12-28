const $app = document.getElementById("app");
const $shop = document.getElementById("shopname");
const $toast = document.getElementById("toast");
let unsubs = [];

const DEFAULT_CHUNK_BYTES = 3 * 1024 * 1024;
const STREAM_DIRECT_LIMIT = 18 * 1024 * 1024;

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

/* ---------- helpers ---------- */
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}

function cleanup() {
  unsubs.forEach((u) => { try { u(); } catch (_) {} });
  unsubs = [];
}

function mount(...nodes) {
  cleanup();
  $app.replaceChildren(...nodes);
  window.scrollTo(0, 0);
}

function fmtSize(b) {
  if (!Number.isFinite(b) || b <= 0) return "0 KB";
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + " GB";
  if (b >= 1048576) return (b / 1048576).toFixed(1) + " MB";
  return Math.max(1, Math.round(b / 1024)) + " KB";
}

function fmtTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString()
    ? "Today " + t
    : d.toLocaleDateString([], { day: "numeric", month: "short" }) + " " + t;
}

function fmtTimeLeft(expiresAtMs) {
  const ms = expiresAtMs - Date.now();
  if (ms <= 0) return "Expiring now";
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return "Auto-deletes in " + mins + " min";
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return "Auto-deletes in " + hrs + "h" + (rem ? " " + rem + "m" : "");
}

function ext(name, type) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return (m ? m[1] : (type || "").split("/")[1] || "file").toUpperCase().slice(0, 4);
}

let toastTimer = 0;
function toast(msg, ms = 5000) {
  $toast.textContent = msg;
  $toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.hidden = true; }, ms);
}

let actionBannerEl = null;
function hideActionBanner() {
  if (actionBannerEl) {
    actionBannerEl.remove();
    actionBannerEl = null;
  }
}

function showActionBanner(message, buttons) {
  hideActionBanner();
  const row = h("div", { class: "actions" },
    buttons.map((b) => h("button", {
      class: "btn small " + (b.variant || ""),
      type: "button",
      onclick: () => {
        if (b.close !== false) hideActionBanner();
        if (b.onClick) b.onClick();
      },
    }, b.label)),
    h("button", { class: "btn small quiet", type: "button", onclick: hideActionBanner }, "Close")
  );
  actionBannerEl = h("div", { class: "action-banner", role: "alertdialog" },
    h("p", null, message),
    row
  );
  document.body.appendChild(actionBannerEl);
}

function nativeBridge() {
  return window.PrintItBridge || null;
}

const hasNativePrint = () => typeof nativeBridge()?.printJobFiles === "function";
const hasNativeQrPrint = () => typeof nativeBridge()?.printQrPoster === "function";
const hasNativeShare = () => typeof nativeBridge()?.shareJobFiles === "function";
const hasNativeQrShare = () => typeof nativeBridge()?.shareImageDataUrl === "function";
const hasNativeCopy = () => typeof nativeBridge()?.copyText === "function";

window.__printItNativeStatus = (msg, isError) => {
  toast(String(msg || ""), isError ? 7500 : 4500);
};

function beep() {
  try {
    const C = window.AudioContext || window.webkitAudioContext;
    const ctx = new C();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g);
    g.connect(ctx.destination);
    o.frequency.value = 880;
    g.gain.value = 0.08;
    o.start();
    o.stop(ctx.currentTime + 0.18);
  } catch (_) {}
}

class ApiError extends Error {
  constructor(status, message, payload = null) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

function errorMessage(error, fallback) {
  return error instanceof ApiError ? error.message : fallback;
}

async function api(path, { method = "GET", data, file, contentType, receipt, signal } = {}) {
  const headers = {};
  if (data !== undefined) headers["Content-Type"] = "application/json";
  if (file) headers["Content-Type"] = contentType || file.type || "application/octet-stream";
  if (receipt) headers.Authorization = "Bearer " + receipt;
  const response = await fetch("/api" + path, {
    method,
    headers,
    body: file || (data !== undefined ? JSON.stringify(data) : undefined),
    signal,
  });
  if (response.status === 204) return null;
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    throw new ApiError(
      response.status,
      result?.error || "Print-it is temporarily unavailable. Please try again shortly.",
      result
    );
  }
  return result;
}

function poll(path, onData, onError, receipt) {
  const controller = new AbortController();
  let timer;
  async function refresh() {
    try {
      if (!document.hidden) onData(await api(path, { receipt, signal: controller.signal }));
    } catch (error) {
      if (!controller.signal.aborted) onError(error);
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(refresh, 5000);
    }
  }
  refresh();
  return () => { controller.abort(); clearTimeout(timer); };
}

const jobsPath = (shopId) => "/shops/" + shopId + "/jobs";

/* ---------- QR & printing ---------- */
function shopLink(shopId) {
  const url = new URL("/", location.origin);
  url.searchParams.set("s", shopId);
  return url.href;
}

function drawQR(canvas, text) {
  if (typeof qrcode !== "function") return false;
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const cell = Math.max(4, Math.floor(600 / (n + 8)));
  const size = (n + 8) * cell;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect((c + 4) * cell, (r + 4) * cell, cell, cell);
    }
  }
  return true;
}

function copyText(text, btn) {
  const old = btn.textContent;
  const done = () => {
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = old; }, 1500);
  };
  if (hasNativeCopy()) {
    try {
      nativeBridge().copyText(text);
      done();
      return;
    } catch (_) {}
  }
  const fallback = () => {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) { done(); return; }
    } catch (_) {}
    toast("Link: " + text, 6000);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else {
    fallback();
  }
}

function waitForImages(doc) {
  const imgs = [...doc.images];
  return Promise.all(imgs.map(async (im) => {
    if (!im.complete) {
      await new Promise((r) => { im.onload = im.onerror = r; });
    }
    if (typeof im.decode === "function") {
      try { await im.decode(); } catch (_) {}
    }
  }));
}

function printFrame(build) {
  const f = document.createElement("iframe");
  // Non-zero off-screen frame avoids blank pages on mobile Chrome/Safari.
  f.style.cssText = "position:fixed;left:-10000px;top:0;width:210mm;height:297mm;opacity:0;pointer-events:none;border:0";
  document.body.appendChild(f);
  const d = f.contentDocument;
  d.open();
  d.write("<!doctype html><html><head><meta charset='utf-8'></head><body></body></html>");
  d.close();
  const cleanupFrame = () => {
    setTimeout(() => f.remove(), 1500);
  };
  try {
    f.contentWindow.addEventListener("afterprint", cleanupFrame, { once: true });
  } catch (_) {}
  const waitFor = Promise.resolve(build(d)).then(() => waitForImages(d));
  waitFor.then(() => {
    setTimeout(() => {
      try {
        f.contentWindow.focus();
        f.contentWindow.print();
      } catch (_) {
        toast("Could not open the print dialog on this device. Try Save or Share instead.", 6500);
      }
      setTimeout(() => f.remove(), 120000);
    }, 120);
  });
}

function saveDataUrl(dataUrl, fileName, mimeType) {
  if (nativeBridge() && typeof nativeBridge().saveBase64File === "function") {
    nativeBridge().saveBase64File(dataUrl, fileName, mimeType || "image/png");
    return;
  }
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function printQrPoster(shop, canvas) {
  const dataUrl = canvas.toDataURL("image/png");
  const subtitle = "Scan to send photos & documents for printing";
  const footer = "No app needed · Files auto-delete after 24 hours";

  if (hasNativeQrPrint()) {
    toast("Opening printer dialog for QR poster…", 3500);
    nativeBridge().printQrPoster(dataUrl, shop.shopName || "Print-it", subtitle, footer);
    return;
  }
  if (nativeBridge()) {
    // Older installed APK doesn't have printQrPoster yet.
    saveDataUrl(dataUrl, "print-it-qr.png", "image/png");
    showActionBanner(
      "Update Print-it.apk to print the QR poster directly to your printer. Meanwhile, print-it-qr.png has been saved to Downloads.",
      [{ label: "Save again", variant: "primary", onClick: () => saveDataUrl(dataUrl, "print-it-qr.png", "image/png") }]
    );
    return;
  }

  printFrame((d) => {
    const st = d.createElement("style");
    st.textContent =
      "@page{size:A4;margin:14mm}body{font-family:Arial,sans-serif;text-align:center;margin:0;color:#111}" +
      "h1{font-size:40px;margin:10mm 0 4mm}p{font-size:20px;margin:0 0 8mm}" +
      "img{width:120mm;height:120mm;display:block;margin:0 auto 8mm;image-rendering:pixelated}" +
      ".small{font-size:14px;color:#555}";
    d.head.appendChild(st);
    d.body.append(
      Object.assign(d.createElement("h1"), { textContent: shop.shopName }),
      Object.assign(d.createElement("p"), { textContent: subtitle }),
      Object.assign(d.createElement("img"), { src: dataUrl }),
      Object.assign(d.createElement("p"), { className: "small", textContent: footer })
    );
  });
}

async function shareQrPoster(shop, canvas, link) {
  const dataUrl = canvas.toDataURL("image/png");
  const text = "Send your files to " + shop.shopName + " for printing: " + link;
  if (hasNativeQrShare()) {
    nativeBridge().shareImageDataUrl(dataUrl, "print-it-qr.png", text);
    return;
  }
  if (navigator.share) {
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      if (blob) {
        const file = new File([blob], "print-it-qr.png", { type: "image/png" });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: shop.shopName + " QR Code", text, files: [file] });
          return;
        }
      }
      await navigator.share({ title: shop.shopName + " QR Code", text });
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
  }
  saveDataUrl(dataUrl, "print-it-qr.png", "image/png");
  toast("QR image saved to Downloads.", 4000);
}

function qrPanel(shop) {
  const link = shopLink(shop.id);
  const canvas = h("canvas", { role: "img", "aria-label": "QR code for " + shop.shopName });
  const ok = drawQR(canvas, link);
  const copyBtn = h("button", { class: "btn small", type: "button", onclick: () => copyText(link, copyBtn) }, "Copy link");
  const waHref = "https://wa.me/?text=" + encodeURIComponent("Send your files to " + shop.shopName + " for printing: " + link);
  return h("div", { class: "qrbox" },
    h("div", { class: "qrframe" }, ok ? canvas : h("p", null, "QR could not be drawn. Share the link below instead.")),
    h("div", null,
      h("p", { class: "hint" }, "Counter QR for " + shop.shopName + " — customers scan with any phone camera, no app install needed."),
      h("div", { class: "linkbox" }, link),
      h("div", { class: "actions" },
        ok ? h("button", { class: "btn small primary", type: "button", onclick: () => printQrPoster(shop, canvas) }, "Print QR poster") : null,
        ok ? h("button", {
          class: "btn small",
          type: "button",
          onclick: () => saveDataUrl(canvas.toDataURL("image/png"), "print-it-qr.png", "image/png"),
        }, "Save QR image") : null,
        ok ? h("button", { class: "btn small", type: "button", onclick: () => shareQrPoster(shop, canvas, link) }, "Share QR") : null,
        h("a", { class: "btn small", href: waHref }, "Share on WhatsApp"),
        copyBtn,
        h("a", { class: "btn small quiet", href: link }, "Open customer page")
      )
    )
  );
}

/* ---------- file download / share helpers (supports >18 MB blobs & R2) ---------- */
function saveBlobAsFile(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name || "file";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function fetchJobFileBlob(file, onProgress) {
  // R2 mode: fetch presigned URL and download directly.
  if (file.backend === "r2") {
    const meta = await fetch(file.url + "?json=1").then((r) => {
      if (!r.ok) throw new Error(r.status === 410 ? "expired" : "failed");
      return r.json();
    });
    const res = await fetch(meta.url);
    if (!res.ok) throw new Error("download failed");
    return await res.blob();
  }

  // Blobs mode <= 18 MB: direct single fetch.
  if ((file.size || 0) <= STREAM_DIRECT_LIMIT) {
    const res = await fetch(file.url);
    if (res.status === 410) throw new Error("expired");
    if (!res.ok) throw new Error("download failed");
    return await res.blob();
  }

  // Blobs mode > 18 MB: download chunk-by-chunk (bypasses Netlify 20 MB stream cap!).
  const metaRes = await fetch(file.url + "?meta=1");
  if (metaRes.status === 410) throw new Error("expired");
  if (!metaRes.ok) throw new Error("meta failed");
  const meta = await metaRes.json();
  const parts = [];
  for (let c = 0; c < meta.chunks; c++) {
    if (onProgress) onProgress(c, meta.chunks);
    const chunkRes = await fetch(file.url + "/chunks/" + c);
    if (chunkRes.status === 410) throw new Error("expired");
    if (!chunkRes.ok) throw new Error("chunk failed");
    parts.push(await chunkRes.arrayBuffer());
  }
  if (onProgress) onProgress(meta.chunks, meta.chunks);
  return new Blob(parts, { type: meta.type || file.type || "application/octet-stream" });
}

async function downloadFile(file) {
  try {
    if (file.backend === "r2" || (file.size || 0) <= STREAM_DIRECT_LIMIT) {
      const a = document.createElement("a");
      a.href = file.url + "?download=1";
      a.download = file.name || "file";
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast("Downloading " + file.name + "…", 3000);
      return;
    }
    toast("Preparing large file " + file.name + "…", 4000);
    const blob = await fetchJobFileBlob(file, (done, total) => {
      const pct = Math.round((done / Math.max(1, total)) * 100);
      toast(`Downloading ${file.name} (${pct}%)…`, 4000);
    });
    saveBlobAsFile(blob, file.name);
    toast("Saved " + file.name, 4000);
  } catch (e) {
    toast(e.message === "expired"
      ? "These files were automatically deleted after 24 hours."
      : "Could not download " + file.name + ". Check your internet connection.", 6000);
  }
}

function jobSummaryText(job) {
  return (
    `Print-it Job #${job.id.slice(-4).toUpperCase()}\n` +
    `Copies: ${job.copies || 1} · ${job.color === "color" ? "Colour" : "B&W"} · ${job.sides === "double" ? "Both sides" : "One side"} · ${job.paper || "A4"}` +
    (job.note ? `\nNote: ${job.note}` : "")
  );
}

function serializeJobFiles(files) {
  return files.map((f) => ({
    name: f.name || "file",
    type: f.type || "application/octet-stream",
    size: f.size || 0,
    url: f.url,
    backend: f.backend || "blobs",
  }));
}

async function shareJob(job) {
  const files = (job.files || []).filter(() => !job.filesDeleted);
  if (!files.length) return toast("This request has no files left to share.");

  const title = "Print-it Job #" + job.id.slice(-4).toUpperCase();
  const summary = jobSummaryText(job);

  // Android APK v1.1.0+: native share sheet streams large files directly from disk (no RAM/45 MB cap!).
  if (hasNativeShare()) {
    toast("Preparing files to share…", 4500);
    nativeBridge().shareJobFiles(JSON.stringify({
      title,
      summary,
      files: serializeJobFiles(files),
    }));
    return;
  }

  // Older Android APK without native share bridge.
  if (nativeBridge()) {
    showActionBanner(
      "Update Print-it.apk to share files directly to WhatsApp, HP Smart, Epson iPrint, and other printer apps.",
      [{ label: "Download " + files[0].name, variant: "primary", onClick: () => downloadFile(files[0]) }]
    );
    return;
  }

  // Web browsers: prepare files for Web Share API.
  if (navigator.share) {
    try {
      const shareFiles = [];
      let totalSize = 0;
      let skippedLarge = false;
      for (const f of files.slice(0, 10)) {
        const nextSize = f.size || 0;
        if (shareFiles.length && totalSize + nextSize > 50 * 1024 * 1024) {
          skippedLarge = true;
          break;
        }
        toast("Preparing " + f.name + " to share…", 5000);
        const blob = await fetchJobFileBlob(f, (done, total) => {
          const pct = Math.round((done / Math.max(1, total)) * 100);
          toast(`Preparing ${f.name} (${pct}%)…`, 5000);
        });
        totalSize += blob.size || nextSize;
        shareFiles.push(new File([blob], f.name, { type: f.type || blob.type || "application/octet-stream" }));
      }

      if (shareFiles.length && navigator.canShare && navigator.canShare({ files: shareFiles })) {
        try {
          await navigator.share({ title, text: summary, files: shareFiles });
          if (skippedLarge) toast("Some extra large files were skipped. Tap Download to save them.", 6000);
          return;
        } catch (err) {
          if (err && err.name === "AbortError") return;
          // User gesture expired during large-file download: give a fresh one-tap button!
          showActionBanner(
            (shareFiles.length === 1 ? shareFiles[0].name : shareFiles.length + " files") + " ready to share.",
            [
              {
                label: "Tap to Share",
                variant: "primary",
                onClick: async () => {
                  try {
                    await navigator.share({ title, text: summary, files: shareFiles });
                  } catch (e2) {
                    if (e2 && e2.name !== "AbortError") downloadFile(files[0]);
                  }
                },
              },
              { label: "Download", onClick: () => downloadFile(files[0]) },
            ]
          );
          return;
        }
      }

      // Browser supports share(), just not file attachments.
      await navigator.share({ title, text: summary });
      toast("Shared job details. Use Download to save the file.", 5500);
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
  }

  // Desktop / fallback without Web Share API.
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(summary).catch(() => {});
  }
  showActionBanner(
    "Job details copied. Download the file to send it to your printer app.",
    files.slice(0, 3).map((f, idx) => ({
      label: idx === 0 ? "Download " + f.name : f.name,
      variant: idx === 0 ? "primary" : "",
      onClick: () => downloadFile(f),
    }))
  );
}

/* ---------- print ---------- */
const PAPER = {
  A4: ["A4", "10mm", "277mm"],
  A3: ["A3", "10mm", "400mm"],
  Legal: ["legal", "10mm", "330mm"],
  "Photo 4x6": ["4in 6in", "0", "6in"],
};

function printImages(urls, paper, copies) {
  const [size, margin, maxH] = PAPER[paper] || PAPER.A4;
  printFrame((d) => {
    const st = d.createElement("style");
    st.textContent =
      "@page{size:" + size + ";margin:" + margin + "}html,body{margin:0}" +
      "img{display:block;margin:0 auto;max-width:100%;max-height:" + maxH + ";object-fit:contain;break-after:page;page-break-after:always}" +
      "img:last-child{break-after:auto;page-break-after:auto}";
    d.head.appendChild(st);
    for (let c = 0; c < copies; c++) {
      for (const u of urls) {
        const im = d.createElement("img");
        im.src = u;
        d.body.appendChild(im);
      }
    }
  });
}

function isPdf(f) {
  return (f.type || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(f.name || "");
}

async function printJob(j) {
  const files = (j.files || []).filter(() => !j.filesDeleted);
  if (!files.length) return toast("This request has no files left to print.");

  const copies = Math.max(1, Math.min(500, j.copies || 1));
  const hint =
    (j.color === "color" ? "Colour" : "Black and white") + ", " +
    (j.sides === "double" ? "both sides" : "one side") + ", " +
    (j.paper || "A4") + ".";

  // Android APK v1.1.0+: native print engine handles PDFs (even huge >18 MB ones!), photos, and Office docs directly!
  if (hasNativePrint()) {
    toast("Connecting to printer dialog…", 4500);
    nativeBridge().printJobFiles(JSON.stringify({
      title: "Print-it Job #" + j.id.slice(-4).toUpperCase(),
      paper: j.paper || "A4",
      color: j.color || "bw",
      sides: j.sides || "single",
      copies,
      files: serializeJobFiles(files),
    }));
    return;
  }

  // Older Android APK without native print bridge.
  if (nativeBridge()) {
    await downloadFile(files[0]);
    showActionBanner(
      "Update Print-it.apk to open your printer directly for photos, PDFs, and large files. File download started.",
      [{ label: "Download again", variant: "primary", onClick: () => downloadFile(files[0]) }]
    );
    return;
  }

  const imgs = files.filter((f) => (f.type || "").startsWith("image/"));
  const pdfs = files.filter(isPdf);
  const others = files.filter((f) => !(f.type || "").startsWith("image/") && !isPdf(f));

  try {
    if (imgs.length) {
      toast("Preparing " + imgs.length + " photo" + (imgs.length > 1 ? "s" : "") + " for printing…", 4500);
      const imgUrls = [];
      const toRevoke = [];
      for (const f of imgs) {
        if (f.backend === "r2" || (f.size || 0) > STREAM_DIRECT_LIMIT) {
          const blob = await fetchJobFileBlob(f, (done, total) => {
            const pct = Math.round((done / Math.max(1, total)) * 100);
            toast(`Loading ${f.name} (${pct}%)…`, 4500);
          });
          const objUrl = URL.createObjectURL(blob);
          imgUrls.push(objUrl);
          toRevoke.push(objUrl);
        } else {
          imgUrls.push(f.url);
        }
      }
      printImages(imgUrls, j.paper, Math.min(copies, 50));
      if (toRevoke.length) setTimeout(() => toRevoke.forEach((u) => URL.revokeObjectURL(u)), 180000);
      toast(
        "Print dialog opened for " + imgs.length + " photo" + (imgs.length > 1 ? "s" : "") +
        " (" + copies + " copies). Choose: " + hint,
        8500
      );
      if (pdfs.length || others.length) {
        showActionBanner(
          "This job also has " + (pdfs.length + others.length) + " document(s) to print.",
          [...pdfs, ...others].slice(0, 3).map((doc, idx) => ({
            label: "Print " + doc.name,
            variant: idx === 0 ? "primary" : "",
            onClick: () => printJob({ ...j, files: [doc] }),
          }))
        );
      }
      return;
    }

    if (pdfs.length) {
      const target = pdfs[0];
      toast("Preparing " + target.name + " for printing…", 5000);
      const blob = await fetchJobFileBlob(target, (done, total) => {
        const pct = Math.round((done / Math.max(1, total)) * 100);
        toast(`Loading ${target.name} (${pct}%)…`, 5000);
      });
      const blobUrl = URL.createObjectURL(blob);
      const win = window.open(blobUrl, "_blank");
      setTimeout(() => URL.revokeObjectURL(blobUrl), 300000);
      if (win) {
        toast("Opened " + target.name + ". Tap Print in the PDF viewer. Choose: " + hint, 8500);
      } else {
        // Popup blocked or mobile browser: show instant one-tap buttons!
        const fileObj = new File([blob], target.name, { type: "application/pdf" });
        const buttons = [
          {
            label: "Open & Print PDF",
            variant: "primary",
            close: false,
            onClick: () => window.open(blobUrl, "_blank"),
          },
          {
            label: "Download",
            close: false,
            onClick: () => saveBlobAsFile(blob, target.name),
          },
        ];
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [fileObj] })) {
          buttons.splice(1, 0, {
            label: "Send to Printer App",
            close: false,
            onClick: () => navigator.share({ title: target.name, files: [fileObj] }).catch(() => {}),
          });
        }
        showActionBanner(target.name + " is ready to print. Choose: " + hint, buttons);
      }
      return;
    }

    if (others.length) {
      toast("Downloading " + others[0].name + ". Open it in Word/Docs to print. Choose: " + hint, 7500);
      await downloadFile(others[0]);
    }
  } catch (e) {
    toast(e && e.message === "expired"
      ? "These files were automatically deleted after 24 hours."
      : "Could not open the files for printing. Check your internet connection.", 6500);
  }
}

/* ============================ ROUTER ============================ */
const shopParam = new URLSearchParams(location.search).get("s");
if (shopParam) customerView(shopParam);
else shopkeeperBoot();

function fail(title, text) {
  mount(h("div", { class: "panel" }, h("h2", null, title), h("p", null, text || "")));
}

/* ============================ CUSTOMER (NO APP, NO LOGIN) ============================ */
const MIME_BY_EXT = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
  txt: "text/plain",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function fileMime(f) {
  if (f.type && Object.values(MIME_BY_EXT).includes(f.type)) return f.type;
  const m = /\.([a-z0-9]+)$/i.exec(f.name || "");
  return (m && MIME_BY_EXT[m[1].toLowerCase()]) || "";
}

function uploadViaXhr(url, blob, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    if (contentType) xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error("Upload failed with status " + xhr.status));
    };
    xhr.onerror = () => reject(new Error("Network error while uploading file."));
    xhr.send(blob);
  });
}

async function customerView(shopId) {
  mount(h("p", { class: "lede" }, "Opening the shop…"));
  try {
    const shop = await api("/shops/" + encodeURIComponent(shopId));
    $shop.textContent = shop.shopName;
    customerForm(shopId, shop);
  } catch (error) {
    if (error.status === 404) return fail("This QR is not active", "Ask the shopkeeper for a new QR code.");
    fail("Could not open the shop", errorMessage(error, "Check your internet connection and scan the QR again."));
  }
}

function customerForm(shopId, shop) {
  const picked = [];
  const MAX_FILES = 50;
  const chunkSize = shop.chunkBytes || DEFAULT_CHUNK_BYTES;
  const err = h("p", { class: "err", role: "alert" });
  const list = h("ul", { class: "picked" });
  const fileIn = h("input", {
    type: "file",
    id: "c-files",
    multiple: true,
    accept: "image/*,application/pdf,.pdf,.txt,.csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx",
  });
  const drop = h("label", { class: "drop", for: "c-files" },
    h("strong", null, "Choose photos or documents"),
    h("span", null, "PDF, photos, Word, Excel, PowerPoint, text. Large files supported (up to 50 files). Auto-deletes after 24 hours."),
    fileIn
  );

  function addFiles(fl) {
    const bad = [];
    for (const f of fl) {
      if (!fileMime(f)) bad.push(f.name + " (not supported; save as PDF)");
      else if (!f.size) bad.push(f.name + " is empty");
      else if (picked.length >= MAX_FILES) bad.push(f.name + " (max 50 files per request)");
      else picked.push(f);
    }
    err.textContent = bad.length ? "Not added: " + bad.join("; ") : "";
    drawList();
  }

  function drawList() {
    list.replaceChildren(...picked.map((f, i) => h("li", null,
      h("span", { class: "nm" }, f.name),
      h("span", { class: "sz" }, fmtSize(f.size)),
      h("button", { type: "button", "aria-label": "Remove " + f.name, onclick: () => { picked.splice(i, 1); drawList(); } }, "Remove")
    )));
  }

  fileIn.addEventListener("change", () => { addFiles(fileIn.files); fileIn.value = ""; });
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { if (e.dataTransfer) addFiles(e.dataTransfer.files); });

  const nameIn = h("input", { type: "text", id: "c-name", autocomplete: "name", maxlength: "60", placeholder: "Your name (optional)" });
  const phoneIn = h("input", { type: "tel", id: "c-phone", autocomplete: "tel", inputmode: "tel", maxlength: "24", placeholder: "Phone number (optional)" });
  const copiesIn = h("input", { type: "number", id: "c-copies", min: "1", max: "500", value: "1", inputmode: "numeric" });
  const paperIn = h("select", { id: "c-paper" }, ["A4", "A3", "Legal", "Photo 4x6"].map((p) => h("option", { value: p }, p)));
  const noteIn = h("textarea", { id: "c-note", maxlength: "500", placeholder: "e.g. pages 2 to 5 only, spiral binding" });
  const seg = (name, opts, def) => h("div", { class: "seg", role: "radiogroup" },
    opts.map((o) => h("label", null, h("input", { type: "radio", name, value: o[0], checked: o[0] === def }), h("span", null, o[1]))));
  const colorSeg = seg("color", [["bw", "Black & white"], ["color", "Colour"]], "bw");
  const sidesSeg = seg("sides", [["single", "One side"], ["double", "Both sides"]], "single");
  const val = (root, name) => (root.querySelector("input[name=" + name + "]:checked") || {}).value || "";
  const progress = h("i");
  const progressLabel = h("div", { class: "progress-label", hidden: true });
  const progressBox = h("div", { class: "bar-progress", hidden: true }, progress);
  const send = h("button", { class: "btn primary full", type: "button" }, "Send to shop");

  async function uploadChunkWithRetry(uploadPath, chunkBlob, contentType, receipt) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await api(uploadPath, { method: "PUT", file: chunkBlob, contentType, receipt });
        return;
      } catch (e) {
        lastError = e;
        if (e.status === 401 || e.status === 404 || e.status === 409) throw e;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
    throw lastError;
  }

  let draft;
  send.addEventListener("click", async () => {
    err.textContent = "";
    if (!picked.length) { err.textContent = "Add at least one file to print."; return; }
    send.disabled = true;
    progressBox.hidden = false;
    progressLabel.hidden = false;
    progress.style.width = "0%";

    const selected = [...picked];
    const totalBytes = selected.reduce((sum, f) => sum + f.size, 0);
    const path = jobsPath(shopId);
    const details = {
      customerName: nameIn.value.trim(),
      phone: phoneIn.value.trim(),
      copies: Math.max(1, Math.min(500, parseInt(copiesIn.value, 10) || 1)),
      color: val(colorSeg, "color"),
      sides: val(sidesSeg, "sides"),
      paper: paperIn.value,
      note: noteIn.value.trim(),
      files: selected.map((file) => ({ name: file.name.slice(0, 120), type: fileMime(file), size: file.size })),
    };
    const signature = JSON.stringify(details);

    try {
      if (!draft || draft.signature !== signature || selected.some((file, i) => file !== draft.selected[i])) {
        send.textContent = "Preparing upload…";
        progressLabel.textContent = "Starting print request…";
        const created = await api(path, { method: "POST", data: details });
        draft = { ...created, signature, selected, fileIndex: 0, chunkIndex: 0, uploadedBytes: 0 };
      }

      const jobPath = path + "/" + draft.id;
      const stepBytes = draft.chunkBytes || chunkSize;

      while (draft.fileIndex < selected.length) {
        const file = selected[draft.fileIndex];
        const mime = fileMime(file);
        const target = (draft.uploads || [])[draft.fileIndex] || { backend: draft.backend || "blobs" };

        if (target.backend === "r2" && target.uploadUrl) {
          const baseBytes = draft.uploadedBytes;
          await uploadViaXhr(target.uploadUrl, file, mime, (loaded) => {
            const pct = Math.min(99, Math.round(((baseBytes + loaded) / totalBytes) * 100));
            progress.style.width = pct + "%";
            send.textContent = `Uploading ${draft.fileIndex + 1} of ${selected.length} (${pct}%)…`;
            progressLabel.textContent = `${file.name} — ${fmtSize(baseBytes + loaded)} of ${fmtSize(totalBytes)} (${pct}%)`;
          });
          await api(`${jobPath}/files/${draft.fileIndex}?confirm=1`, { method: "PUT", receipt: draft.receipt });
          draft.uploadedBytes += file.size;
        } else {
          const totalChunks = Math.max(1, Math.ceil(file.size / stepBytes));
          while (draft.chunkIndex < totalChunks) {
            const start = draft.chunkIndex * stepBytes;
            const end = Math.min(file.size, start + stepBytes);
            const chunkBlob = file.slice(start, end);
            const pct = Math.min(99, Math.round((draft.uploadedBytes / totalBytes) * 100));
            send.textContent = `Uploading ${draft.fileIndex + 1} of ${selected.length} (${pct}%)…`;
            progressLabel.textContent = `${file.name} — ${fmtSize(draft.uploadedBytes)} of ${fmtSize(totalBytes)} (${pct}%)`;
            progress.style.width = pct + "%";

            await uploadChunkWithRetry(
              `${jobPath}/files/${draft.fileIndex}?chunk=${draft.chunkIndex}&total=${totalChunks}`,
              chunkBlob,
              mime,
              draft.receipt
            );
            draft.uploadedBytes += (end - start);
            draft.chunkIndex++;
          }
          draft.chunkIndex = 0;
        }
        draft.fileIndex++;
      }

      progress.style.width = "100%";
      progressLabel.textContent = `Uploaded ${fmtSize(totalBytes)} (100%)`;
      send.textContent = "Sending to shop…";
      await api(jobPath + "/submit", { method: "POST", receipt: draft.receipt });
      sentView(shopId, shop, draft);
    } catch (error) {
      if (error.status === 409 || error.status === 404 || error.status === 507) draft = null;
      err.textContent = errorMessage(error, "Upload paused. Check your internet connection and tap Resume upload.");
      send.disabled = false;
      send.textContent = draft ? "Resume upload" : "Send to shop";
    }
  });

  mount(h("div", null,
    h("h1", null, "Send files to " + shop.shopName),
    h("p", { class: "lede" }, "No app install or login required. Choose your files, pick print options, and send straight to the counter."),
    h("div", { class: "panel" },
      h("div", { class: "fieldwrap" }, drop, list),
      h("div", { class: "row" },
        h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "c-name" }, "Name (optional)"), nameIn),
        h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "c-phone" }, "Phone (optional)"), phoneIn)
      ),
      h("div", { class: "fieldwrap" }, h("span", { class: "field" }, "Colour"), colorSeg),
      h("div", { class: "fieldwrap" }, h("span", { class: "field" }, "Sides"), sidesSeg),
      h("div", { class: "row" },
        h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "c-copies" }, "Copies"), copiesIn),
        h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "c-paper" }, "Paper"), paperIn)
      ),
      h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "c-note" }, "Note for the shop"), noteIn),
      err,
      h("div", { class: "actions" }, send),
      progressBox,
      progressLabel
    )
  ));
}

function sentView(shopId, shop, job) {
  const pill = h("span", { class: "pill new" }, "Waiting for the shop");
  mount(h("div", null,
    h("h1", null, "Sent to shop"),
    h("div", { class: "panel" },
      h("p", { class: "hint" }, "Your token at " + shop.shopName),
      h("div", { class: "token" }, job.id.slice(-4).toUpperCase()),
      pill,
      h("div", null, h("span", { class: "ttl-pill" }, "Files auto-delete after 24 hours")),
      h("p", { class: "hint", style: "margin-top:12px" }, "Keep this screen open — it updates automatically when the shop approves or prints your files."),
      h("div", { class: "actions" },
        h("button", { class: "btn small", type: "button", onclick: () => customerForm(shopId, shop) }, "Send more files")
      )
    )
  ));

  const labels = {
    new: ["new", "Waiting for the shop"],
    approved: ["approved", "Approved · Printing soon"],
    printed: ["printed", "Printed · Collect at the counter"],
    rejected: ["rejected", "Rejected · Please ask at the counter"],
  };
  unsubs.push(poll(jobsPath(shopId) + "/" + job.id, ({ status }) => {
    const l = labels[status] || labels.new;
    pill.className = "pill " + l[0];
    pill.textContent = l[1];
  }, () => {}, job.receipt));
}

/* ============================ SHOPKEEPER ============================ */
async function shopkeeperBoot() {
  mount(h("p", { class: "lede" }, "Loading Print-it…"));
  $shop.textContent = "";
  try {
    const data = await api("/shop");
    if (data.shop) dashboard(data.shop, data.storage);
    else shopSetup(data.name || "", null);
  } catch (error) {
    // Always open LOGIN FIRST when signed out!
    if (error.status === 401) return authScreen("login");
    mount(h("div", { class: "panel" },
      h("h2", null, "Could not load Print-it"),
      h("p", null, errorMessage(error, "Check your internet connection and try again.")),
      h("button", { class: "btn", type: "button", onclick: shopkeeperBoot }, "Try again")
    ));
  }
}

function stepBar(n) {
  return h("div", { class: "steps", "aria-hidden": "true" },
    h("span", { class: "on" }),
    h("span", { class: n >= 2 ? "on" : "" }),
    h("span", { class: n >= 3 ? "on" : "" })
  );
}

function authScreen(mode, message = "", prefillEmail = "") {
  const err = h("p", { class: "err", role: "alert" });
  const emailIn = h("input", { type: "email", id: "a-email", autocomplete: "email", placeholder: "you@example.com", value: prefillEmail });
  const passIn = h("input", {
    type: "password",
    id: "a-pass",
    autocomplete: mode === "signup" ? "new-password" : "current-password",
    placeholder: "At least 6 characters",
  });
  const go = h("button", { class: "btn primary full", type: "button" }, mode === "signup" ? "Sign up & continue to Log in" : "Log in");

  async function submit() {
    if (go.disabled) return;
    err.textContent = "";
    const email = emailIn.value.trim();
    const pass = passIn.value;
    if (!email || !pass) { err.textContent = "Enter your email and password."; return; }
    if (mode === "signup" && pass.length < 6) { err.textContent = "Password must be at least 6 characters."; passIn.focus(); return; }
    go.disabled = true;
    try {
      const result = await api("/auth/" + mode, { method: "POST", data: { email, password: pass } });
      if (result.signedIn) {
        await shopkeeperBoot();
      } else {
        // Exact flow: Sign up -> Log in -> Name & Shop name -> Generate QR
        authScreen("login", "Account created! Now log in to enter your name, shop name, and generate your QR.", result.email || email);
      }
    } catch (error) {
      err.textContent = errorMessage(error, "Could not continue. Check your internet connection and try again.");
      go.disabled = false;
    }
  }

  go.addEventListener("click", submit);
  passIn.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });

  // Login FIRST, with Sign-up content clearly underneath the login card!
  const signupUnderLogin = mode === "login"
    ? h("div", { class: "signup-panel" },
        h("h2", null, "New to Print-it? Sign up"),
        h("p", null, "Create your free shopkeeper account, log in, enter your name and shop name, and generate your counter QR code. Customers never need to install an app."),
        h("button", { class: "btn secondary full", type: "button", onclick: () => authScreen("signup") }, "Create a new shop account")
      )
    : null;

  mount(h("div", null,
    mode === "signup" ? stepBar(1) : null,
    h("h1", null, mode === "login" ? "Log in to your shop" : "Sign up for Print-it"),
    h("p", { class: "lede" },
      mode === "login"
        ? "Open your print queue to receive, approve, share, print, or reject customer files."
        : "Step 1 of 3: Create your account. Next you'll log in, add your name and shop name, and generate your QR."
    ),
    h("div", { class: "panel" },
      message ? h("div", { class: "status-ok", role: "status" }, message) : null,
      h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "a-email" }, "Email"), emailIn),
      h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "a-pass" }, "Password"), passIn),
      err,
      h("div", { class: "actions" }, go),
      mode === "signup"
        ? h("div", { class: "actions", style: "margin-top:12px" },
            h("button", { class: "btn quiet full", type: "button", onclick: () => authScreen("login") }, "Back to Log in"))
        : null
    ),
    signupUnderLogin
  ));

  if (prefillEmail) passIn.focus();
}

function shopSetup(existingOwnerName, existingShop) {
  const err = h("p", { class: "err", role: "alert" });
  const ownerIn = h("input", {
    type: "text",
    id: "o-name",
    maxlength: "80",
    autocomplete: "name",
    placeholder: "Your full name",
    value: existingShop?.ownerName || existingOwnerName || "",
  });
  const shopIn = h("input", {
    type: "text",
    id: "s-name",
    maxlength: "80",
    placeholder: "e.g. City Xerox & Prints",
    value: existingShop?.shopName || "",
  });
  const gen = h("button", { class: "btn primary full", type: "button" }, existingShop ? "Save & show QR" : "Generate QR");

  async function go() {
    if (gen.disabled) return;
    const ownerName = ownerIn.value.trim();
    const shopName = shopIn.value.trim();
    if (!ownerName) { err.textContent = "Enter your name to continue."; ownerIn.focus(); return; }
    if (!shopName) { err.textContent = "Enter your shop name to continue."; shopIn.focus(); return; }
    gen.disabled = true;
    gen.textContent = "Generating QR…";
    err.textContent = "";
    try {
      const created = await api("/shop", { method: "POST", data: { ownerName, shopName } });
      qrReadyScreen(created);
    } catch (error) {
      err.textContent = errorMessage(error, "Could not save your shop. Check your internet connection and try again.");
      gen.disabled = false;
      gen.textContent = existingShop ? "Save & show QR" : "Generate QR";
    }
  }

  gen.addEventListener("click", go);
  shopIn.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });

  mount(h("div", null,
    stepBar(2),
    h("h1", null, existingShop ? "Update your shop details" : "Set up your Xerox shop"),
    h("p", { class: "lede" }, "Enter your name and shop name, then click Generate QR to get your unique counter QR code."),
    h("div", { class: "panel" },
      h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "o-name" }, "Your name"), ownerIn),
      h("div", { class: "fieldwrap" }, h("label", { class: "field", for: "s-name" }, "Shop name"), shopIn),
      err,
      h("div", { class: "actions" }, gen),
      existingShop
        ? h("div", { class: "actions", style: "margin-top:12px" },
            h("button", { class: "btn quiet full", type: "button", onclick: () => shopkeeperBoot() }, "Cancel"))
        : null
    )
  ));
  if (!ownerIn.value) ownerIn.focus();
  else shopIn.focus();
}

function qrReadyScreen(shop) {
  $shop.textContent = shop.shopName;
  mount(h("div", null,
    stepBar(3),
    h("h1", null, "Your shop QR is ready"),
    h("p", { class: "lede" }, "Print this QR and keep it on your counter. Customers scan it to upload photos and documents directly to your queue — no app install needed."),
    h("div", { class: "panel" },
      qrPanel(shop),
      h("div", { class: "actions", style: "margin-top:18px" },
        h("button", { class: "btn primary full", type: "button", onclick: () => shopkeeperBoot() }, "Open My Queue")
      )
    )
  ));
}

/* ---------- dashboard ("My Queue") ---------- */
function dashboard(shop, initialStorage) {
  $shop.textContent = shop.shopName;
  let jobs = [];
  let storage = initialStorage || { backend: "blobs", usedBytes: 0, maxBytes: 20 * 1073741824, maxGb: 20 };
  let tab = "new";
  let query = "";
  let loaded = false;
  let failed = false;
  let showQr = false;
  let lim = 200;
  let armedDelete = "";
  let armedLogout = false;
  let stopQueue;
  let lastSnapshot;

  const storageEl = h("div", { class: "storage-card" });
  const extra = h("div");
  const tabsEl = h("div", { class: "tabs", role: "tablist" });
  const listEl = h("div", { class: "jobs" });
  const more = h("div");
  const foot = h("div", { class: "foot" });
  const searchIn = h("input", {
    type: "search",
    class: "searchbar",
    placeholder: "Search by token, name, phone, or file…",
    oninput: () => { query = searchIn.value.trim().toLowerCase(); draw(); },
  });

  const TABS = [["new", "Waiting"], ["approved", "Approved"], ["done", "Done"]];
  const bucket = (j) => (j.status === "new" ? "new" : j.status === "approved" ? "approved" : "done");
  const path = jobsPath(shop.id);

  function drawStorage() {
    const pct = Math.min(100, (storage.usedBytes / Math.max(1, storage.maxBytes)) * 100);
    const label = storage.backend === "r2" ? "Cloudflare R2 (direct)" : "Built-in storage";
    const note = storage.backend === "r2"
      ? "Uploaded files auto-delete after 24 hours. Login data is never deleted."
      : "Uploaded files auto-delete after 24 hours. Connect Cloudflare R2 env vars for dedicated 20 GB+ direct storage.";
    storageEl.replaceChildren(
      h("div", { class: "storage-top" },
        h("span", null, "Active files: ", h("b", null, `${fmtSize(storage.usedBytes)} / ${storage.maxGb} GB`)),
        h("span", { class: "storage-badge" }, label)
      ),
      h("div", { class: "storage-bar" }, h("i", { style: `width:${pct.toFixed(1)}%` })),
      h("div", { class: "storage-note" }, note)
    );
  }

  async function setStatus(job, status) {
    try {
      await api(path + "/" + job.id, { method: "PATCH", data: { status } });
      job.status = status;
      draw();
      return true;
    } catch (error) {
      toast(errorMessage(error, "Could not update the request. Try again."));
      return false;
    }
  }

  async function deleteFiles(j) {
    try {
      await api(path + "/" + j.id + "/files", { method: "DELETE" });
      j.filesDeleted = true;
      j.autoDeleted = false;
      draw();
      toast("Files deleted. Storage space freed.");
    } catch (_) {
      toast("Could not delete the files. Try again.");
    }
  }

  function fileTile(f) {
    const thumb = h("div", { class: "thumb" }, h("span", { class: "ext" }, ext(f.name, f.type)));
    if ((f.type || "").startsWith("image/") && (f.size || 0) <= STREAM_DIRECT_LIMIT) {
      const image = h("img", { src: f.url, alt: f.name, loading: "lazy" });
      image.addEventListener("error", () => image.remove());
      thumb.append(image);
    }
    return h("div", { class: "file-wrap" },
      h("div", { class: "file", role: "button", tabindex: "0", title: "Download " + f.name, onclick: () => downloadFile(f) },
        thumb,
        h("div", { class: "nm" }, f.name)
      ),
      h("div", { class: "file-meta" },
        h("span", null, fmtSize(f.size || 0)),
        h("button", { class: "file-dl", type: "button", onclick: () => downloadFile(f) }, "Download")
      )
    );
  }

  function matchesSearch(j) {
    if (!query) return true;
    const hay = [
      j.id.slice(-4),
      j.customerName,
      j.phone,
      j.note,
      ...(j.files || []).map((f) => f.name),
    ].join(" ").toLowerCase();
    return hay.includes(query);
  }

  function jobCard(j) {
    const acts = [];
    const hasFiles = (j.files || []).length && !j.filesDeleted;

    if (j.status === "new") {
      if (hasFiles) acts.push(h("button", { class: "btn primary small", type: "button", onclick: () => { printJob(j); setStatus(j, "approved"); } }, "Print"));
      acts.push(h("button", { class: "btn small", type: "button", onclick: () => setStatus(j, "approved") }, "Approve"));
      if (hasFiles) acts.push(h("button", { class: "btn small", type: "button", onclick: () => shareJob(j) }, "Share"));
      acts.push(h("button", { class: "btn danger small", type: "button", onclick: () => setStatus(j, "rejected") }, "Reject"));
    } else if (j.status === "approved") {
      if (hasFiles) acts.push(h("button", { class: "btn primary small", type: "button", onclick: () => printJob(j) }, "Print"));
      if (hasFiles) acts.push(h("button", { class: "btn small", type: "button", onclick: () => shareJob(j) }, "Share"));
      acts.push(h("button", { class: "btn small", type: "button", onclick: () => setStatus(j, "printed") }, "Mark printed"));
      acts.push(h("button", { class: "btn quiet small", type: "button", onclick: () => setStatus(j, "new") }, "Back to waiting"));
    } else {
      if (hasFiles) acts.push(h("button", { class: "btn small", type: "button", onclick: () => printJob(j) }, "Print again"));
      if (hasFiles) acts.push(h("button", { class: "btn small", type: "button", onclick: () => shareJob(j) }, "Share"));
      acts.push(h("button", { class: "btn quiet small", type: "button", onclick: () => setStatus(j, "new") }, "Move to waiting"));
    }

    if (hasFiles && j.status !== "new") {
      acts.push(
        armedDelete === j.id
          ? h("button", { class: "btn danger small", type: "button", onclick: () => { armedDelete = ""; deleteFiles(j); } }, "Confirm delete")
          : h("button", { class: "btn quiet small", type: "button", onclick: () => { armedDelete = j.id; draw(); } }, "Delete files")
      );
    }

    const label = { new: "Waiting", approved: "Approved", printed: "Printed", rejected: "Rejected" }[j.status] || j.status;
    return h("article", { class: "job" },
      h("div", { class: "job-top" },
        h("span", { class: "code" }, j.id.slice(-4).toUpperCase()),
        h("span", { class: "pill " + j.status }, label)
      ),
      h("div", { class: "who" }, j.customerName || ("Customer " + j.id.slice(-4).toUpperCase())),
      h("div", { class: "when" },
        fmtTime(j.createdMs) +
        (j.phone ? " · " + j.phone : "") +
        (hasFiles && j.expiresAtMs ? " · " + fmtTimeLeft(j.expiresAtMs) : "")
      ),
      h("div", { class: "specs" },
        h("span", null, h("b", null, j.copies || 1), " copies"),
        h("span", null, h("b", null, j.color === "color" ? "Colour" : "Black & white")),
        h("span", null, h("b", null, j.sides === "double" ? "Both sides" : "One side")),
        h("span", null, h("b", null, j.paper || "A4"))
      ),
      j.note ? h("div", { class: "note" }, j.note) : null,
      j.filesDeleted
        ? h("div", { class: "gone" }, j.autoDeleted ? "Files auto-deleted after 24 hours." : "Files deleted to free storage.")
        : h("div", { class: "files" }, (j.files || []).map(fileTile)),
      h("div", { class: "actions" }, acts)
    );
  }

  function draw() {
    drawStorage();
    const counts = { new: 0, approved: 0, done: 0 };
    jobs.forEach((j) => counts[bucket(j)]++);
    document.title = (counts.new ? "(" + counts.new + ") " : "") + "Print-it";
    tabsEl.replaceChildren(
      ...TABS.map((t) => h("button", {
        class: "tab",
        role: "tab",
        type: "button",
        "aria-selected": String(tab === t[0]),
        onclick: () => { tab = t[0]; draw(); },
      }, t[1], h("span", { class: "n" }, counts[t[0]])))
    );

    const shown = jobs.filter((j) => bucket(j) === tab && matchesSearch(j));
    if (failed && !loaded) {
      listEl.replaceChildren(h("div", { class: "empty" },
        h("h2", null, "Could not load your queue"),
        h("p", null, "Check your internet connection. It retries automatically.")));
    } else if (!loaded) {
      listEl.replaceChildren(h("p", { class: "lede" }, "Loading your queue…"));
    } else if (!shown.length) {
      listEl.replaceChildren(h("div", { class: "empty" },
        h("h2", null, query ? "No matching jobs" : tab === "new" ? "Nothing waiting" : tab === "approved" ? "Nothing approved yet" : "No finished jobs yet"),
        h("p", null, query ? "Try another token, phone number, or filename." : tab === "new" ? "Share your counter QR code. Customer uploads appear here automatically." : "Approve a waiting job to move it here.")));
    } else {
      listEl.replaceChildren(...shown.map(jobCard));
    }

    more.replaceChildren(
      jobs.length >= lim && lim < 1000
        ? h("button", { class: "btn quiet small", type: "button", style: "margin-top:14px", onclick: () => { lim += 200; subscribe(false); } }, "Show older requests")
        : ""
    );
  }

  function drawFoot() {
    foot.replaceChildren(
      h("span", null, "Uploaded files auto-delete after 24 hours. Your login and QR code stay saved."),
      h("button", {
        class: "btn quiet small",
        type: "button",
        onclick: async () => {
          if (!armedLogout) { armedLogout = true; drawFoot(); return; }
          try {
            await api("/auth/logout", { method: "POST" });
            await shopkeeperBoot();
          } catch (error) {
            toast(errorMessage(error, "Could not log out. Try again."));
          }
        },
      }, armedLogout ? "Tap again to log out" : "Log out")
    );
  }

  function subscribe(notify) {
    if (stopQueue) stopQueue();
    stopQueue = poll(path + "?limit=" + lim, (payload) => {
      const rows = Array.isArray(payload) ? payload : payload.jobs || [];
      if (payload && payload.storage) storage = payload.storage;
      const signature = JSON.stringify(rows);
      if (loaded && signature === lastSnapshot) {
        failed = false;
        notify = true;
        drawStorage();
        return;
      }
      const prevIds = new Set(jobs.map((j) => j.id));
      if (loaded && notify && rows.some((j) => j.status === "new" && !prevIds.has(j.id))) {
        beep();
        toast("New print request received!");
      }
      notify = true;
      lastSnapshot = signature;
      loaded = true;
      failed = false;
      jobs = rows.map((job) => ({
        ...job,
        files: (job.files || []).map((file, idx) => ({
          ...file,
          url: "/api" + path + "/" + job.id + "/files/" + idx,
        })),
      }));
      draw();
    }, (error) => {
      if (error.status === 401) return shopkeeperBoot();
      if (!failed && !loaded) { failed = true; draw(); }
    });
  }

  mount(h("div", null,
    h("div", { class: "dash-head" },
      h("div", null,
        h("h1", { style: "margin:0" }, "My Queue"),
        h("p", { class: "hint", style: "margin:4px 0 0" }, (shop.ownerName ? "Hello " + shop.ownerName + " · " : "") + "Auto-checks every 5 seconds")
      ),
      h("div", { class: "dash-tools" },
        h("button", { class: "btn small", type: "button", onclick: () => shopSetup(shop.ownerName, shop) }, "Edit shop"),
        h("button", { class: "btn small primary", type: "button", onclick: () => {
          showQr = !showQr;
          extra.replaceChildren(showQr ? h("div", { class: "panel", style: "margin-bottom:16px" }, qrPanel(shop)) : "");
        } }, "Shop QR")
      )
    ),
    storageEl,
    extra,
    searchIn,
    tabsEl,
    listEl,
    more,
    foot
  ));
  unsubs.push(() => stopQueue?.());
  drawFoot();
  draw();
  subscribe(true);
}
