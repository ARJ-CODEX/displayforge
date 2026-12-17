// Permanent-test audit regression tests by A.R.J (2026-12-17, group D).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const { createEngine } = require('../engine.js');

test('xrandr output/mode caps are counted as truncated, not silent', () => {
  const lines = ['Screen 0: minimum 8 x 8, current 1920 x 1080, maximum 32767 x 32767'];
  for (let i = 0; i < core.MAX_OUTPUTS + 2; i++) {
    lines.push(`DP-${i + 1} connected 1920x1080+0+0 normal (normal left inverted right) 520mm x 290mm`);
    lines.push('   1920x1080     60.03*+');
  }
  const parsed = core.parseXrandr(lines.join('\n'));
  assert.equal(parsed.outputs.length, core.MAX_OUTPUTS);
  assert.equal(parsed.truncatedOutputs, 2);

  const modeLines = ['Screen 0: minimum 8 x 8, current 1920 x 1080, maximum 32767 x 32767',
    'DP-1 connected 1920x1080+0+0 normal (normal left inverted right) 520mm x 290mm'];
  for (let i = 0; i < core.MAX_MODES_PER_OUTPUT + 3; i++) {
    modeLines.push(`   ${1000 + i}x${700 + i}     60.00`);
  }
  const p2 = core.parseXrandr(modeLines.join('\n'));
  assert.equal(p2.outputs[0].modes.length, core.MAX_MODES_PER_OUTPUT);
  assert.equal(p2.truncatedModes, 3);
});

test('snapshot carries truncated fields (mock path)', async () => {
  const engine = createEngine({ mock: true });
  const snap = await engine.snapshot([]);
  assert.equal(snap.truncatedOutputs, 0);
  assert.equal(snap.truncatedModes, 0);
  assert.equal(snap.drmTruncated, false);
  assert.ok(snap.drmTotalConnectors >= snap.drm.length);
});
