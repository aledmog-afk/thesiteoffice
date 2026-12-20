// Shared HTML5 canvas photo markup modal.
// Pure geometry/state helpers are exported for testing; openPhotoAnnotator()
// is the DOM-facing entry point pages call.

export const ANNOTATOR_COLORS = [
  { key: "red", value: "#ef4444", label: "Red" },
  { key: "yellow", value: "#facc15", label: "Yellow" },
  { key: "white", value: "#ffffff", label: "White" },
  { key: "black", value: "#111827", label: "Black" },
];

export const DEFAULT_COLOR = "#ef4444";
export const TOOLS = ["arrow", "circle", "pen", "text"];
export const DEFAULT_TOOL = "arrow";
export const STROKE_SIZES = ["thin", "medium", "thick"];
export const DEFAULT_STROKE_SIZE = "medium";

// Base stroke widths (px) at a 1000px reference image dimension.
const STROKE_SIZE_BASE = { thin: 3, medium: 6, thick: 12 };
const STROKE_SIZE_FONT_SCALE = 6;

export function resolveStrokeWidthPx(size, maxImageDimension) {
  const base = STROKE_SIZE_BASE[size] || STROKE_SIZE_BASE[DEFAULT_STROKE_SIZE];
  const scaled = base * ((maxImageDimension || 0) / 1000);
  return Math.max(base, scaled);
}

export function resolveFontPx(size, maxImageDimension) {
  return resolveStrokeWidthPx(size, maxImageDimension) * STROKE_SIZE_FONT_SCALE;
}

// Maps a CSS/client coordinate to the canvas's internal pixel space.
export function toCanvasPoint(clientX, clientY, rect, canvasWidth, canvasHeight) {
  const scaleX = rect.width ? canvasWidth / rect.width : 1;
  const scaleY = rect.height ? canvasHeight / rect.height : 1;
  return {
    x: (clientX - rect.left) * scaleX,
    y: (clientY - rect.top) * scaleY,
  };
}

export function arrowHeadPoints(x1, y1, x2, y2, headLength = 18, headAngle = Math.PI / 7) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  return {
    left: {
      x: x2 - headLength * Math.cos(angle - headAngle),
      y: y2 - headLength * Math.sin(angle - headAngle),
    },
    right: {
      x: x2 - headLength * Math.cos(angle + headAngle),
      y: y2 - headLength * Math.sin(angle + headAngle),
    },
  };
}

export function approxTextWidth(text, fontPx) {
  return String(text || "").length * fontPx * 0.6;
}

// --- Stroke-ops builders -------------------------------------------------
// Each builder returns a plain array of draw ops ({op, ...params}) that
// applyOps() replays against a real or fake 2D context. Keeping this as
// data makes the drawing logic testable with zero DOM.

function buildArrowOps(stroke) {
  const { x1, y1, x2, y2, color, widthPx } = stroke;
  const headLength = Math.max(12, widthPx * 3);
  const { left, right } = arrowHeadPoints(x1, y1, x2, y2, headLength);
  return [
    { op: "strokeStyle", value: color },
    { op: "fillStyle", value: color },
    { op: "lineWidth", value: widthPx },
    { op: "lineCap", value: "round" },
    { op: "lineJoin", value: "round" },
    { op: "beginPath" },
    { op: "moveTo", x: x1, y: y1 },
    { op: "lineTo", x: x2, y: y2 },
    { op: "stroke" },
    { op: "beginPath" },
    { op: "moveTo", x: x2, y: y2 },
    { op: "lineTo", x: left.x, y: left.y },
    { op: "lineTo", x: right.x, y: right.y },
    { op: "closePath" },
    { op: "fill" },
  ];
}

function buildCircleOps(stroke) {
  const { x1, y1, x2, y2, color, widthPx } = stroke;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const rx = Math.abs(x2 - x1) / 2;
  const ry = Math.abs(y2 - y1) / 2;
  return [
    { op: "strokeStyle", value: color },
    { op: "lineWidth", value: widthPx },
    { op: "lineCap", value: "round" },
    { op: "lineJoin", value: "round" },
    { op: "beginPath" },
    { op: "ellipse", x: cx, y: cy, rx, ry, rotation: 0, startAngle: 0, endAngle: Math.PI * 2 },
    { op: "stroke" },
  ];
}

function buildPenOps(stroke) {
  const { points, color, widthPx } = stroke;
  const ops = [
    { op: "strokeStyle", value: color },
    { op: "lineWidth", value: widthPx },
    { op: "lineCap", value: "round" },
    { op: "lineJoin", value: "round" },
    { op: "beginPath" },
  ];
  if (points && points.length) {
    ops.push({ op: "moveTo", x: points[0].x, y: points[0].y });
    for (let i = 1; i < points.length; i += 1) {
      ops.push({ op: "lineTo", x: points[i].x, y: points[i].y });
    }
  }
  ops.push({ op: "stroke" });
  return ops;
}

// textWidth must be measured by the caller (ctx.measureText) and passed in
// so this stays a pure function of its inputs.
export function buildTextOps(stroke, textWidth) {
  const { x, y, text, color, fontPx } = stroke;
  const paddingX = fontPx * 0.4;
  const paddingY = fontPx * 0.3;
  const w = textWidth + paddingX * 2;
  const h = fontPx + paddingY * 2;
  const bg = color === "#111827" ? "#ffffff" : "#111827";
  return [
    { op: "fillStyle", value: bg },
    { op: "fillRect", x, y: y - h / 2, w, h },
    { op: "font", value: `${fontPx}px sans-serif` },
    { op: "textBaseline", value: "middle" },
    { op: "fillStyle", value: color },
    { op: "fillText", text, x: x + paddingX, y },
  ];
}

export function buildStrokeOps(stroke, measuredTextWidth) {
  switch (stroke && stroke.type) {
    case "arrow":
      return buildArrowOps(stroke);
    case "circle":
      return buildCircleOps(stroke);
    case "pen":
      return buildPenOps(stroke);
    case "text":
      return buildTextOps(
        stroke,
        measuredTextWidth != null ? measuredTextWidth : approxTextWidth(stroke.text, stroke.fontPx)
      );
    default:
      return [];
  }
}

export function applyOps(ctx, ops) {
  for (const op of ops) {
    switch (op.op) {
      case "beginPath":
        ctx.beginPath();
        break;
      case "closePath":
        ctx.closePath();
        break;
      case "moveTo":
        ctx.moveTo(op.x, op.y);
        break;
      case "lineTo":
        ctx.lineTo(op.x, op.y);
        break;
      case "ellipse":
        ctx.ellipse(op.x, op.y, op.rx, op.ry, op.rotation || 0, op.startAngle || 0, op.endAngle || Math.PI * 2);
        break;
      case "stroke":
        ctx.stroke();
        break;
      case "fill":
        ctx.fill();
        break;
      case "strokeStyle":
        ctx.strokeStyle = op.value;
        break;
      case "fillStyle":
        ctx.fillStyle = op.value;
        break;
      case "lineWidth":
        ctx.lineWidth = op.value;
        break;
      case "lineCap":
        ctx.lineCap = op.value;
        break;
      case "lineJoin":
        ctx.lineJoin = op.value;
        break;
      case "font":
        ctx.font = op.value;
        break;
      case "textBaseline":
        ctx.textBaseline = op.value;
        break;
      case "fillText":
        ctx.fillText(op.text, op.x, op.y);
        break;
      case "fillRect":
        ctx.fillRect(op.x, op.y, op.w, op.h);
        break;
      default:
        break;
    }
  }
}

// --- Stroke stack ---------------------------------------------------------

export function pushStroke(strokes, stroke) {
  return [...strokes, stroke];
}

export function undoStrokes(strokes) {
  return strokes.slice(0, -1);
}

export function clearStrokes() {
  return [];
}

// --- DOM orchestration ------------------------------------------------------

const MODAL_STYLES = `
.photo-annotator-overlay{position:fixed;inset:0;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;z-index:9999;padding:12px;}
.photo-annotator-modal{background:#fff;border-radius:12px;max-width:min(96vw,960px);max-height:94vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.3);}
.photo-annotator-header{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid #e5e7eb;}
.photo-annotator-title{font-weight:600;font-size:15px;}
.photo-annotator-close{border:none;background:transparent;font-size:20px;line-height:1;cursor:pointer;padding:4px 8px;}
.photo-annotator-canvas-wrap{position:relative;flex:1;overflow:auto;background:#111827;display:flex;align-items:center;justify-content:center;min-height:200px;}
.photo-annotator-canvas{touch-action:none;max-width:100%;max-height:72vh;background:#000;}
.photo-annotator-text-input{position:absolute;z-index:2;font-size:14px;padding:4px 6px;border:2px solid #111827;border-radius:4px;}
.photo-annotator-toolbar{display:flex;flex-wrap:wrap;gap:8px;padding:10px 14px;border-top:1px solid #e5e7eb;align-items:center;}
.photo-annotator-group{display:flex;gap:4px;}
.photo-annotator-toolbar button{border:1px solid #d1d5db;background:#fff;border-radius:6px;padding:6px 10px;font-size:13px;cursor:pointer;}
.photo-annotator-toolbar button[aria-pressed="true"]{background:#111827;color:#fff;border-color:#111827;}
.photo-annotator-swatch{width:26px;height:26px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0;}
.photo-annotator-swatch[aria-pressed="true"]{border-color:#111827;}
.photo-annotator-actions{display:flex;gap:8px;padding:10px 14px;border-top:1px solid #e5e7eb;justify-content:flex-end;}
.photo-annotator-actions button{border-radius:6px;padding:8px 14px;font-size:14px;cursor:pointer;border:1px solid #d1d5db;background:#fff;}
.photo-annotator-save{background:#111827 !important;color:#fff !important;border-color:#111827 !important;}
`;

function ensureStyles(doc) {
  if (doc.getElementById("photo-annotator-styles")) return;
  const style = doc.createElement("style");
  style.id = "photo-annotator-styles";
  style.textContent = MODAL_STYLES;
  doc.head.appendChild(style);
}

async function loadBitmapFromSource(source) {
  let blob = source;
  if (typeof source === "string") {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Couldn't load photo (HTTP ${res.status})`);
    blob = await res.blob();
  }
  return createImageBitmap(blob);
}

function buildModalDom(doc, title) {
  ensureStyles(doc);
  const overlay = doc.createElement("div");
  overlay.className = "photo-annotator-overlay";
  overlay.innerHTML = `
    <div class="photo-annotator-modal" role="dialog" aria-modal="true">
      <div class="photo-annotator-header">
        <div class="photo-annotator-title"></div>
        <button type="button" class="photo-annotator-close" data-annotator-action="cancel" aria-label="Close">&times;</button>
      </div>
      <div class="photo-annotator-canvas-wrap">
        <canvas class="photo-annotator-canvas"></canvas>
      </div>
      <div class="photo-annotator-toolbar">
        <div class="photo-annotator-group" data-annotator-tools>
          <button type="button" data-annotator-tool="arrow">Arrow</button>
          <button type="button" data-annotator-tool="circle">Circle</button>
          <button type="button" data-annotator-tool="pen">Pen</button>
          <button type="button" data-annotator-tool="text">Text</button>
        </div>
        <div class="photo-annotator-group" data-annotator-colors></div>
        <div class="photo-annotator-group" data-annotator-sizes>
          <button type="button" data-annotator-size="thin">Thin</button>
          <button type="button" data-annotator-size="medium">Medium</button>
          <button type="button" data-annotator-size="thick">Thick</button>
        </div>
      </div>
      <div class="photo-annotator-actions">
        <button type="button" data-annotator-action="undo">Undo</button>
        <button type="button" data-annotator-action="clear">Clear all</button>
        <button type="button" data-annotator-action="cancel">Cancel</button>
        <button type="button" class="photo-annotator-save" data-annotator-action="save">Save</button>
      </div>
    </div>`;
  overlay.querySelector(".photo-annotator-title").textContent = title || "Annotate photo";

  const colorsWrap = overlay.querySelector("[data-annotator-colors]");
  for (const c of ANNOTATOR_COLORS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "photo-annotator-swatch";
    btn.setAttribute("data-annotator-color", c.value);
    btn.setAttribute("aria-label", c.label);
    btn.style.background = c.value;
    colorsWrap.appendChild(btn);
  }
  return overlay;
}

/**
 * Opens a shared markup modal for annotating a photo.
 * @param {Blob|File|string} source - an image Blob/File, or a signed URL string.
 * @param {{title?: string, doc?: Document}} [opts]
 * @returns {Promise<File|null>} resolves with an annotated JPEG File, or null on cancel.
 */
export function openPhotoAnnotator(source, opts = {}) {
  const doc = opts.doc || document;
  const title = opts.title;

  return new Promise((resolve) => {
    let settled = false;
    let bitmap = null;
    let tool = DEFAULT_TOOL;
    let color = DEFAULT_COLOR;
    let size = DEFAULT_STROKE_SIZE;
    let strokes = [];
    let draft = null;
    let activePointerId = null;
    let pendingTextInput = null;

    const overlay = buildModalDom(doc, title);
    const canvas = overlay.querySelector(".photo-annotator-canvas");
    const canvasWrap = overlay.querySelector(".photo-annotator-canvas-wrap");
    const saveBtn = overlay.querySelector('[data-annotator-action="save"]');
    canvas.style.touchAction = "none";
    const ctx = canvas.getContext("2d");
    // Disabled until the image has actually decoded — on a slow connection,
    // saving before loadBitmapFromSource() resolves would export the blank
    // default canvas and silently overwrite the photo with nothing.
    saveBtn.disabled = true;

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    function cleanup() {
      doc.removeEventListener("keydown", onKeyDown);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (bitmap && typeof bitmap.close === "function") bitmap.close();
    }

    function maxImageDimension() {
      return Math.max(canvas.width, canvas.height);
    }

    function render() {
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (bitmap) ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const stroke of strokes) {
        applyOps(ctx, buildStrokeOps(stroke, measureText(stroke)));
      }
      if (draft) {
        applyOps(ctx, buildStrokeOps(draft, measureText(draft)));
      }
    }

    function measureText(stroke) {
      if (stroke.type !== "text" || !ctx || typeof ctx.measureText !== "function") return undefined;
      ctx.font = `${stroke.fontPx}px sans-serif`;
      const m = ctx.measureText(stroke.text || "");
      return m && typeof m.width === "number" ? m.width : undefined;
    }

    function setTool(next) {
      tool = next;
      for (const btn of overlay.querySelectorAll("[data-annotator-tool]")) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-annotator-tool") === tool));
      }
    }

    function setColor(next) {
      color = next;
      for (const btn of overlay.querySelectorAll("[data-annotator-color]")) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-annotator-color") === color));
      }
    }

    function setSize(next) {
      size = next;
      for (const btn of overlay.querySelectorAll("[data-annotator-size]")) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-annotator-size") === size));
      }
    }

    function removePendingTextInput() {
      if (pendingTextInput && pendingTextInput.parentNode) {
        pendingTextInput.parentNode.removeChild(pendingTextInput);
      }
      pendingTextInput = null;
    }

    function openTextInput(canvasPoint, clientPoint) {
      removePendingTextInput();
      const input = doc.createElement("input");
      input.type = "text";
      input.className = "photo-annotator-text-input";
      const wrapRect = canvasWrap.getBoundingClientRect();
      input.style.left = `${clientPoint.x - wrapRect.left}px`;
      input.style.top = `${clientPoint.y - wrapRect.top}px`;
      canvasWrap.appendChild(input);
      pendingTextInput = input;
      input.focus();

      function commit() {
        const text = input.value.trim();
        removePendingTextInput();
        if (!text) return;
        const stroke = {
          type: "text",
          x: canvasPoint.x,
          y: canvasPoint.y,
          text,
          color,
          fontPx: resolveFontPx(size, maxImageDimension()),
        };
        strokes = pushStroke(strokes, stroke);
        render();
      }

      input.addEventListener("blur", commit);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          input.blur();
        } else if (e.key === "Escape") {
          e.stopPropagation();
          // Removing a focused input fires a synchronous blur, which would
          // otherwise commit whatever was typed — Escape must cancel, not save.
          input.removeEventListener("blur", commit);
          removePendingTextInput();
        }
      });
    }

    function onPointerDown(e) {
      if (!bitmap) return;
      removePendingTextInput();
      const rect = canvas.getBoundingClientRect();
      const point = toCanvasPoint(e.clientX, e.clientY, rect, canvas.width, canvas.height);

      if (tool === "text") {
        openTextInput(point, { x: e.clientX, y: e.clientY });
        return;
      }

      e.preventDefault();
      activePointerId = e.pointerId;
      if (typeof canvas.setPointerCapture === "function") {
        canvas.setPointerCapture(e.pointerId);
      }

      const widthPx = resolveStrokeWidthPx(size, maxImageDimension());
      if (tool === "arrow" || tool === "circle") {
        draft = { type: tool, x1: point.x, y1: point.y, x2: point.x, y2: point.y, color, widthPx };
      } else if (tool === "pen") {
        draft = { type: "pen", points: [point], color, widthPx };
      }
      render();
    }

    function onPointerMove(e) {
      if (!draft || e.pointerId !== activePointerId) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const point = toCanvasPoint(e.clientX, e.clientY, rect, canvas.width, canvas.height);
      if (draft.type === "pen") {
        draft.points.push(point);
      } else {
        draft.x2 = point.x;
        draft.y2 = point.y;
      }
      render();
    }

    function commitDraft() {
      if (draft) {
        strokes = pushStroke(strokes, draft);
        draft = null;
        render();
      }
    }

    function onPointerUp(e) {
      if (e.pointerId !== activePointerId) return;
      if (typeof canvas.releasePointerCapture === "function") {
        canvas.releasePointerCapture(e.pointerId);
      }
      activePointerId = null;
      commitDraft();
    }

    function onPointerCancel(e) {
      if (e.pointerId !== activePointerId) return;
      activePointerId = null;
      draft = null;
      render();
    }

    function onKeyDown(e) {
      if (e.key === "Escape") finish(null);
    }

    function onClick(e) {
      const toolBtn = e.target.closest && e.target.closest("[data-annotator-tool]");
      if (toolBtn) {
        setTool(toolBtn.getAttribute("data-annotator-tool"));
        return;
      }
      const colorBtn = e.target.closest && e.target.closest("[data-annotator-color]");
      if (colorBtn) {
        setColor(colorBtn.getAttribute("data-annotator-color"));
        return;
      }
      const sizeBtn = e.target.closest && e.target.closest("[data-annotator-size]");
      if (sizeBtn) {
        setSize(sizeBtn.getAttribute("data-annotator-size"));
        return;
      }
      const actionBtn = e.target.closest && e.target.closest("[data-annotator-action]");
      if (actionBtn) {
        const action = actionBtn.getAttribute("data-annotator-action");
        if (action === "undo") {
          strokes = undoStrokes(strokes);
          render();
        } else if (action === "clear") {
          strokes = clearStrokes();
          render();
        } else if (action === "cancel") {
          finish(null);
        } else if (action === "save") {
          save();
        }
      }
    }

    function save() {
      if (!bitmap) return;
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            finish(null);
            return;
          }
          const file = new File([blob], "annotated-photo.jpg", { type: "image/jpeg" });
          finish(file);
        },
        "image/jpeg",
        0.92
      );
    }

    setTool(tool);
    setColor(color);
    setSize(size);

    overlay.addEventListener("click", onClick);
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    doc.addEventListener("keydown", onKeyDown);

    doc.body.appendChild(overlay);

    loadBitmapFromSource(source)
      .then((bmp) => {
        if (settled) {
          if (bmp && typeof bmp.close === "function") bmp.close();
          return;
        }
        bitmap = bmp;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        saveBtn.disabled = false;
        render();
      })
      .catch(() => {
        finish(null);
      });
  });
}
