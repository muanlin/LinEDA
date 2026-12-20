import assert from "node:assert/strict";
import { test } from "node:test";
import { hasVisiblePngContent } from "../../src/eda/manufacture/png-check.ts";

test("截图拒绝空白、透明及损坏 PNG，接受可见图形", () => {
  const visible = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGNgwAH+4wC41I9qGNUwDDQAAOpJfpCp6deeAAAAAElFTkSuQmCC", "base64");
  const blank = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  assert.equal(hasVisiblePngContent(visible), true);
  assert.equal(hasVisiblePngContent(blank), false);
  assert.equal(hasVisiblePngContent(visible.subarray(0, 40)), false);
  assert.equal(hasVisiblePngContent(Buffer.from("invalid")), false);
});
