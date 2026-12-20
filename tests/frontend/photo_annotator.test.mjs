// In-app Photo Annotation PR 1: tracker/js/photo-annotator.js.
// Pure geometry/stack-state helpers are tested directly (no DOM). The
// top-level openPhotoAnnotator() DOM orchestration is tested against a
// real jsdom document with HTMLCanvasElement's getContext/toBlob and the
// global createImageBitmap/fetch stubbed, since jsdom has no real canvas
// pixel backend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  ANNOTATOR_COLORS, DEFAULT_COLOR, TOOLS, DEFAULT_TOOL, STROKE_SIZES, DEFAULT_STROKE_SIZE,
  resolveStrokeWidthPx, resolveFontPx, toCanvasPoint, arrowHeadPoints, approxTextWidth,
  buildStrokeOps, buildTextOps, applyOps, pushStroke, undoStrokes, clearStrokes,
} from "../../tracker/js/photo-annotator.js";

// ─── pure helpers: constants ───────────────────────────────────────

test("exposes the 4 fixed high-contrast colours with red as default", () => {
  assert.equal(ANNOTATOR_COLORS.length, 4);
  assert.deepEqual(ANNOTATOR_COLORS.map((c) => c.value), ["#ef4444", "#facc15", "#ffffff", "#111827"]);
  assert.equal(DEFAULT_COLOR, "#ef4444");
});

test("arrow is the default tool, medium the default stroke size", () => {
  assert.deepEqual(TOOLS, ["arrow", "circle", "pen", "text"]);
  assert.equal(DEFAULT_TOOL, "arrow");
  assert.deepEqual(STROKE_SIZES, ["thin", "medium", "thick"]);
  assert.equal(DEFAULT_STROKE_SIZE, "medium");
});

// ─── pure helpers: geometry ─────────────────────────────────────────

test("resolveStrokeWidthPx scales up for large images but floors at the base width for small ones", () => {
  const thinSmall = resolveStrokeWidthPx("thin", 500);
  const thinLarge = resolveStrokeWidthPx("thin", 4000);
  assert.equal(thinSmall, 3); // floored at base, not shrunk below it
  assert.ok(thinLarge > thinSmall);
  assert.equal(resolveStrokeWidthPx("medium", 1000), 6);
  assert.equal(resolveStrokeWidthPx("unknown-size", 1000), resolveStrokeWidthPx("medium", 1000));
});

test("resolveFontPx scales with resolveStrokeWidthPx", () => {
  assert.equal(resolveFontPx("medium", 1000), resolveStrokeWidthPx("medium", 1000) * 6);
});

test("toCanvasPoint scales client coordinates to the canvas's internal pixel resolution", () => {
  const rect = { left: 10, top: 20, width: 200, height: 100 };
  const p = toCanvasPoint(110, 70, rect, 800, 400);
  // (110-10)/200*800 = 400, (70-20)/100*400 = 200
  assert.deepEqual(p, { x: 400, y: 200 });
});

test("toCanvasPoint does not divide by zero when the element has no layout box yet", () => {
  const rect = { left: 0, top: 0, width: 0, height: 0 };
  const p = toCanvasPoint(5, 5, rect, 100, 100);
  assert.equal(Number.isFinite(p.x), true);
  assert.equal(Number.isFinite(p.y), true);
});

test("arrowHeadPoints returns two points flanking the tip, symmetric about the shaft", () => {
  const { left, right } = arrowHeadPoints(0, 0, 100, 0, 20, Math.PI / 6);
  assert.ok(left.x < 100 && right.x < 100);
  assert.ok(Math.abs(left.y + right.y) < 1e-9); // symmetric above/below the horizontal shaft
  assert.ok(left.y > 0 && right.y < 0 || left.y < 0 && right.y > 0);
});

test("approxTextWidth grows with text length and font size", () => {
  assert.ok(approxTextWidth("hello", 20) > approxTextWidth("hi", 20));
  assert.ok(approxTextWidth("hello", 40) > approxTextWidth("hello", 20));
});

// ─── pure helpers: stroke-ops builders ──────────────────────────────

test("buildStrokeOps(arrow) draws a line then a filled triangular arrowhead at the tip", () => {
  const ops = buildStrokeOps({ type: "arrow", x1: 0, y1: 0, x2: 50, y2: 0, color: "#ef4444", widthPx: 4 });
  assert.equal(ops.find((o) => o.op === "strokeStyle").value, "#ef4444");
  const strokeIdx = ops.findIndex((o) => o.op === "stroke");
  const fillIdx = ops.findIndex((o) => o.op === "fill");
  assert.ok(strokeIdx > -1 && fillIdx > strokeIdx); // shaft stroked before the head is filled
  assert.equal(ops.filter((o) => o.op === "lineTo").length, 3); // shaft tip + 2 head flanks
});

test("buildStrokeOps(circle) draws an ellipse centred on the drag bounding box", () => {
  const ops = buildStrokeOps({ type: "circle", x1: 0, y1: 0, x2: 40, y2: 20, color: "#111827", widthPx: 2 });
  const ellipse = ops.find((o) => o.op === "ellipse");
  assert.deepEqual([ellipse.x, ellipse.y, ellipse.rx, ellipse.ry], [20, 10, 20, 10]);
});

test("buildStrokeOps(pen) traces every recorded point in order", () => {
  const points = [{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 0 }];
  const ops = buildStrokeOps({ type: "pen", points, color: "#facc15", widthPx: 3 });
  assert.deepEqual(ops.find((o) => o.op === "moveTo"), { op: "moveTo", x: 0, y: 0 });
  assert.equal(ops.filter((o) => o.op === "lineTo").length, 2);
});

test("buildStrokeOps(pen) with no points yet still produces a valid (empty) path", () => {
  const ops = buildStrokeOps({ type: "pen", points: [], color: "#ef4444", widthPx: 3 });
  assert.equal(ops.some((o) => o.op === "moveTo"), false);
  assert.equal(ops.at(-1).op, "stroke");
});

test("buildStrokeOps returns an empty array for an unknown stroke type", () => {
  assert.deepEqual(buildStrokeOps({ type: "nonsense" }), []);
});

test("buildTextOps draws a high-contrast background rect behind the fillText, opposite the text colour", () => {
  const opsOnWhiteText = buildTextOps({ x: 10, y: 10, text: "Hi", color: "#ffffff", fontPx: 20 }, 12);
  const bgOp = opsOnWhiteText.find((o) => o.op === "fillRect");
  assert.ok(bgOp);
  const bgColourOp = opsOnWhiteText[opsOnWhiteText.indexOf(bgOp) - 1];
  assert.equal(bgColourOp.value, "#111827"); // dark pill behind light text

  const opsOnBlackText = buildTextOps({ x: 10, y: 10, text: "Hi", color: "#111827", fontPx: 20 }, 12);
  const bgOp2 = opsOnBlackText.find((o) => o.op === "fillRect");
  const bgColourOp2 = opsOnBlackText[opsOnBlackText.indexOf(bgOp2) - 1];
  assert.equal(bgColourOp2.value, "#ffffff"); // light pill behind dark text

  const fillTextOp = opsOnWhiteText.find((o) => o.op === "fillText");
  assert.equal(fillTextOp.text, "Hi");
});

test("buildStrokeOps(text) falls back to approxTextWidth when no measured width is supplied", () => {
  const stroke = { type: "text", x: 0, y: 0, text: "hello", color: "#ef4444", fontPx: 20 };
  const ops = buildStrokeOps(stroke);
  const bgOp = ops.find((o) => o.op === "fillRect");
  const expectedW = approxTextWidth("hello", 20) + 20 * 0.4 * 2;
  assert.ok(Math.abs(bgOp.w - expectedW) < 1e-9);
});

test("applyOps replays each op against a context by calling the matching method / setting the matching property", () => {
  const calls = [];
  const ctx = new Proxy(
    {},
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return (...args) => calls.push([prop, ...args]);
      },
      set(target, prop, value) {
        calls.push(["set:" + String(prop), value]);
        target[prop] = value;
        return true;
      },
    }
  );
  applyOps(ctx, [
    { op: "beginPath" },
    { op: "strokeStyle", value: "#ef4444" },
    { op: "moveTo", x: 1, y: 2 },
    { op: "lineTo", x: 3, y: 4 },
    { op: "stroke" },
  ]);
  assert.deepEqual(calls, [
    ["beginPath"],
    ["set:strokeStyle", "#ef4444"],
    ["moveTo", 1, 2],
    ["lineTo", 3, 4],
    ["stroke"],
  ]);
});

// ─── pure helpers: stroke stack / undo / clear ──────────────────────

test("pushStroke appends without mutating the original array", () => {
  const original = [{ type: "arrow" }];
  const next = pushStroke(original, { type: "circle" });
  assert.equal(original.length, 1);
  assert.equal(next.length, 2);
});

test("undoStrokes removes exactly the most recently added stroke", () => {
  const strokes = [{ type: "arrow" }, { type: "circle" }, { type: "pen" }];
  const next = undoStrokes(strokes);
  assert.equal(next.length, 2);
  assert.deepEqual(next, [{ type: "arrow" }, { type: "circle" }]);
  assert.deepEqual(undoStrokes([]), []); // undo on an empty stack is a no-op, not an error
});

test("clearStrokes always returns an empty stack", () => {
  assert.deepEqual(clearStrokes(), []);
});

// ─── DOM orchestration: openPhotoAnnotator() ────────────────────────

function fakeCtx() {
  return {
    calls: [],
    clearRect() {},
    drawImage() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    ellipse() {},
    stroke() {},
    fill() {},
    fillRect() {},
    fillText() {},
    measureText(text) {
      return { width: String(text || "").length * 8 };
    },
  };
}

function setupAnnotatorDom({ bitmapWidth = 400, bitmapHeight = 300, createImageBitmapImpl } = {}) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://thesiteoffice.uk/tracker/" });
  const { window } = dom;

  window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== "2d") return null;
    if (!this.__ctx) this.__ctx = fakeCtx();
    return this.__ctx;
  };
  window.HTMLCanvasElement.prototype.toBlob = function toBlob(cb, mimeType) {
    cb(new window.Blob([new Uint8Array([1, 2, 3])], { type: mimeType || "image/jpeg" }));
  };
  window.HTMLCanvasElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height };
  };

  global.window = window;
  global.document = window.document;
  global.File = window.File;
  global.Blob = window.Blob;
  global.Event = window.Event;
  global.createImageBitmap =
    createImageBitmapImpl ||
    (async () => ({ width: bitmapWidth, height: bitmapHeight, closed: false, close() { this.closed = true; } }));

  return { dom, window };
}

function teardownAnnotatorDom() {
  delete global.window;
  delete global.document;
  delete global.File;
  delete global.Blob;
  delete global.Event;
  delete global.createImageBitmap;
  delete global.fetch;
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test("openPhotoAnnotator: cancel resolves null and leaves no DOM / listeners behind", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=cancel");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file, { title: "Annotate" });
    await flushMicrotasks();

    const overlay = document.querySelector(".photo-annotator-overlay");
    assert.ok(overlay, "modal should be mounted");
    const cancelBtn = overlay.querySelector('[data-annotator-action="cancel"]');
    cancelBtn.dispatchEvent(new window.Event("click", { bubbles: true }));

    const result = await promise;
    assert.equal(result, null);
    assert.equal(document.querySelector(".photo-annotator-overlay"), null);
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: Escape key cancels and cleans up, even mid-draw", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=escape");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const result = await promise;
    assert.equal(result, null);
    assert.equal(document.querySelectorAll(".photo-annotator-overlay").length, 0);
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: never creates an <img> element (canvas-only, no blob: URLs)", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=noimg");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();
    assert.equal(document.querySelectorAll("img").length, 0);
    document.querySelector('[data-annotator-action="cancel"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    await promise;
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: sets touch-action: none on the canvas", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=touchaction");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();
    const canvas = document.querySelector(".photo-annotator-canvas");
    assert.equal(canvas.style.touchAction, "none");
    document.querySelector('[data-annotator-action="cancel"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    await promise;
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: loads the image via createImageBitmap and sizes the canvas to the bitmap's full resolution", async () => {
  setupAnnotatorDom({ bitmapWidth: 1200, bitmapHeight: 800 });
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=size");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();
    const canvas = document.querySelector(".photo-annotator-canvas");
    assert.equal(canvas.width, 1200);
    assert.equal(canvas.height, 800);
    document.querySelector('[data-annotator-action="cancel"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    await promise;
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: a signed URL string source is fetched then decoded, never put into an <img src>", async () => {
  setupAnnotatorDom();
  const fetchedUrls = [];
  global.fetch = async (url) => {
    fetchedUrls.push(url);
    return { ok: true, blob: async () => new global.Blob([new Uint8Array([1])], { type: "image/jpeg" }) };
  };
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=signedurl");
    const promise = openPhotoAnnotator("https://x.supabase.co/storage/v1/object/sign/site-photos/abc?token=1");
    await flushMicrotasks();
    assert.deepEqual(fetchedUrls, ["https://x.supabase.co/storage/v1/object/sign/site-photos/abc?token=1"]);
    assert.equal(document.querySelectorAll("img").length, 0);
    document.querySelector('[data-annotator-action="cancel"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    await promise;
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: Save flattens the drawing and resolves with a JPEG File", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=save");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    const canvas = document.querySelector(".photo-annotator-canvas");
    const rect = canvas.getBoundingClientRect();

    canvas.dispatchEvent(new window.PointerEvent("pointerdown", { clientX: rect.left + 10, clientY: rect.top + 10, pointerId: 1, bubbles: true }));
    canvas.dispatchEvent(new window.PointerEvent("pointermove", { clientX: rect.left + 100, clientY: rect.top + 100, pointerId: 1, bubbles: true }));
    canvas.dispatchEvent(new window.PointerEvent("pointerup", { clientX: rect.left + 100, clientY: rect.top + 100, pointerId: 1, bubbles: true }));

    document.querySelector('[data-annotator-action="save"]').dispatchEvent(new window.Event("click", { bubbles: true }));

    const result = await promise;
    assert.ok(result instanceof global.File);
    assert.equal(result.type, "image/jpeg");
    assert.equal(document.querySelector(".photo-annotator-overlay"), null);
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: Undo removes the last stroke, Clear all empties the stack (no throw with an empty stack)", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=undoclear");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    const canvas = document.querySelector(".photo-annotator-canvas");
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new window.PointerEvent("pointerdown", { clientX: rect.left + 5, clientY: rect.top + 5, pointerId: 1, bubbles: true }));
    canvas.dispatchEvent(new window.PointerEvent("pointerup", { clientX: rect.left + 50, clientY: rect.top + 5, pointerId: 1, bubbles: true }));

    document.querySelector('[data-annotator-action="undo"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    document.querySelector('[data-annotator-action="clear"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    document.querySelector('[data-annotator-action="clear"]').dispatchEvent(new window.Event("click", { bubbles: true })); // clearing an already-empty stack must not throw

    document.querySelector('[data-annotator-action="cancel"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    await promise;
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: switching tool / colour / stroke size marks the matching button aria-pressed", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=toolbar");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    document.querySelector('[data-annotator-tool="circle"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    assert.equal(document.querySelector('[data-annotator-tool="circle"]').getAttribute("aria-pressed"), "true");
    assert.equal(document.querySelector('[data-annotator-tool="arrow"]').getAttribute("aria-pressed"), "false");

    document.querySelector('[data-annotator-color="#facc15"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    assert.equal(document.querySelector('[data-annotator-color="#facc15"]').getAttribute("aria-pressed"), "true");

    document.querySelector('[data-annotator-size="thick"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    assert.equal(document.querySelector('[data-annotator-size="thick"]').getAttribute("aria-pressed"), "true");

    document.querySelector('[data-annotator-action="cancel"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    await promise;
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: the text tool opens an in-modal <input>, not window.prompt()", async () => {
  setupAnnotatorDom();
  const originalPrompt = global.window && global.window.prompt;
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=textinput");
    let promptCalled = false;
    window.prompt = () => {
      promptCalled = true;
      return "should not be used";
    };
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    document.querySelector('[data-annotator-tool="text"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    const canvas = document.querySelector(".photo-annotator-canvas");
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new window.PointerEvent("pointerdown", { clientX: rect.left + 20, clientY: rect.top + 20, pointerId: 1, bubbles: true }));

    assert.equal(promptCalled, false);
    const input = document.querySelector(".photo-annotator-text-input");
    assert.ok(input, "an inline text input should appear for the text tool");
    input.value = "Crack in wall";
    input.dispatchEvent(new window.Event("blur", { bubbles: true }));

    document.querySelector('[data-annotator-action="save"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    const result = await promise;
    assert.ok(result instanceof global.File);
  } finally {
    if (originalPrompt) window.prompt = originalPrompt;
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: Save is disabled while the image is still loading, and clicking it is a no-op (never exports a blank canvas) — then works normally once loaded", async () => {
  let resolveBitmap;
  const pending = new Promise((resolve) => { resolveBitmap = resolve; });
  setupAnnotatorDom({ createImageBitmapImpl: () => pending });
  const toBlobCalls = [];
  window.HTMLCanvasElement.prototype.toBlob = function toBlob(cb, mimeType) {
    toBlobCalls.push(mimeType);
    cb(new window.Blob([new Uint8Array([1, 2, 3])], { type: mimeType || "image/jpeg" }));
  };
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=saveguard");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    const saveBtn = document.querySelector('[data-annotator-action="save"]');
    assert.equal(saveBtn.disabled, true, "Save must be disabled before the bitmap has decoded");
    saveBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
    await flushMicrotasks();
    assert.equal(toBlobCalls.length, 0, "clicking Save before the image has loaded must never export the canvas");

    resolveBitmap({ width: 50, height: 40, close() {} });
    await flushMicrotasks();
    assert.equal(saveBtn.disabled, false, "Save must become enabled once the bitmap has decoded");

    saveBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
    const result = await promise;
    assert.ok(result instanceof global.File);
    assert.equal(toBlobCalls.length, 1);
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: a non-OK fetch response for a signed URL source is rejected cleanly (resolves null), never decoding a broken/empty body", async () => {
  setupAnnotatorDom();
  global.fetch = async () => ({
    ok: false,
    status: 403,
    blob: async () => { throw new Error("blob() must never be called on a non-OK response"); },
  });
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=fetchnotok");
    const result = await openPhotoAnnotator("https://x.supabase.co/storage/v1/object/sign/site-photos/abc?token=1");
    assert.equal(result, null);
    assert.equal(document.querySelectorAll(".photo-annotator-overlay").length, 0, "the modal must be cleaned up, not left stuck open");
  } finally {
    teardownAnnotatorDom();
  }
});

test("openPhotoAnnotator: pressing Escape while typing a text label cancels it without committing the typed text", async () => {
  setupAnnotatorDom();
  try {
    const { openPhotoAnnotator } = await import("../../tracker/js/photo-annotator.js?test=textescape");
    const file = new global.File([new Uint8Array([9])], "site.jpg", { type: "image/jpeg" });
    const promise = openPhotoAnnotator(file);
    await flushMicrotasks();

    document.querySelector('[data-annotator-tool="text"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    const canvas = document.querySelector(".photo-annotator-canvas");
    const ctx = canvas.getContext("2d");
    const fillTextCalls = [];
    const originalFillText = ctx.fillText.bind(ctx);
    ctx.fillText = (...args) => { fillTextCalls.push(args); return originalFillText(...args); };

    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new window.PointerEvent("pointerdown", { clientX: rect.left + 20, clientY: rect.top + 20, pointerId: 1, bubbles: true }));

    const input = document.querySelector(".photo-annotator-text-input");
    assert.ok(input, "the inline text input must appear");
    input.value = "Should not be saved";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    assert.equal(document.querySelector(".photo-annotator-text-input"), null, "the pending input must be removed on Escape");

    // jsdom (unlike a real browser) does not auto-fire blur when a focused
    // element is removed from the DOM, so this fires it manually to prove
    // the fix actually detaches the blur listener before removing the
    // input — not merely that jsdom happens not to re-trigger it here.
    input.dispatchEvent(new window.Event("blur"));
    assert.equal(fillTextCalls.length, 0, "the typed text must never be committed as a stroke, even via a blur fired after Escape removed the input");

    document.querySelector('[data-annotator-action="save"]').dispatchEvent(new window.Event("click", { bubbles: true }));
    const result = await promise;
    assert.ok(result instanceof global.File);
  } finally {
    teardownAnnotatorDom();
  }
});
