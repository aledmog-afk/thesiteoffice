// Printed snag-list pins were going grey. The PDF is the browser's
// "Print / Save as PDF" of snag-list-view.html (and the same markup
// on snagging-report.html): numbered pins are HTML `.pin.pin-numbered`
// dots whose fill is a CSS background. Browsers drop backgrounds when
// printing unless told not to, leaving a grey shadow. The @media print
// rule must ask the browser to keep the fill, and give the pins a
// bright fill, a dark outline and bold dark numbers so they still
// stand out if a printer drops colour.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const CSS = fs.readFileSync(new URL("../../tracker/css/app.css", import.meta.url), "utf8");

function printBlock() {
  const start = CSS.indexOf("@media print");
  assert.ok(start >= 0, "expected an @media print block in app.css");
  return CSS.slice(start);
}

function pinPrintRule() {
  const block = printBlock();
  const match = block.match(/\.pin\s*,\s*\.pin-numbered\s*\{([^}]+)\}/);
  assert.ok(match, "expected a @media print rule for .pin, .pin-numbered");
  return match[1];
}

test("print pins: @media print keeps the fill with print-color-adjust: exact", () => {
  const body = pinPrintRule();
  assert.match(body, /-webkit-print-color-adjust:\s*exact/);
  assert.match(body, /(?<!-webkit-)print-color-adjust:\s*exact/);
});

test("print pins: bright fill, dark outline and bold dark numbers", () => {
  const body = pinPrintRule();
  assert.match(body, /background:\s*#[0-9a-fA-F]{3,8}/, "print pins need an explicit bright fill, not a theme variable");
  assert.match(body, /border:\s*[^;]*#(?:111|000|0f1117)\b/i, "print pins need a dark outline");
  assert.match(body, /color:\s*#(?:111|000|0f1117)\b/i, "print pin numbers need a dark colour");
  assert.match(body, /font-weight:\s*(?:800|bold|bolder|700)/, "print pin numbers need to be bold");
});
