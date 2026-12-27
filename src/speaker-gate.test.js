import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeakerGate } from './speaker-gate.js';

// Fake model: a positive-DC signal is "the owner" (embeds to the voiceprint), negative is someone else.
const VP = [1, 0];
const model = { embed: async (pcm) => { let s = 0; for (const v of pcm) s += v; return Float32Array.from(s > 0 ? [1, 0] : [0, 1]); } };
const tick = () => new Promise((r) => setTimeout(r, 5));
const tone = (sec, sign) => new Float32Array(sec * 16000).fill(0.1 * sign);

async function gateWith(segments, opts = {}) {   // [[sec, sign]] → gate that has heard them, fully scored
  const g = new SpeakerGate({ voiceprint: VP, model, ...opts });
  await tick();
  for (const [sec, sign] of segments) { g.pushSent(tone(sec, sign)); await tick(); }
  return g;
}

test('window decides before a label has a score; nothing known → kept unsure, re-judged later', async () => {
  const g = await gateWith([[2, 1], [2, -1]]);
  assert.equal(g.admit({ text: ' hi', start_ms: 500, end_ms: 900, speaker: '1', is_final: false }), true);
  assert.equal(g.admit({ text: ' yo', start_ms: 3500, end_ms: 3900, speaker: '2', is_final: false }), false);
  const cold = new SpeakerGate({ voiceprint: VP, model: new Promise(() => {}) });
  assert.deepEqual(cold.verdict({ text: ' a', start_ms: 0, end_ms: 100, is_final: true }), { speaker: undefined, keep: true, unsure: true });
  // A quiet voice (window under minRms → no score) with no label score yet is not waved through either
  const quiet = await gateWith([[2, 0.05]]);
  assert.equal(quiet.windowScore(8000), undefined);
  assert.equal(quiet.admit({ text: ' psst', start_ms: 300, end_ms: 700, speaker: '2', is_final: true }), true);
  assert.equal(cold.admit({ text: ' a', start_ms: 0, end_ms: 100, is_final: false }), true);
  // Unsure → re-judged once a window covers it: another voice is retracted, the owner settles
  const late = new SpeakerGate({ voiceprint: VP, model });
  const yo = { text: ' yo', start_ms: 500, end_ms: 900, speaker: '2', is_final: true }, hi = { ...yo, text: ' hi', speaker: '1' };
  assert.equal(late.verdict(yo).unsure, true);
  await tick(); late.pushSent(tone(2, -1)); await tick();
  assert.deepEqual(late.rejudge(yo), { speaker: '2', keep: false, unsure: false });
  const own = await gateWith([[2, 1]]);
  assert.deepEqual(own.rejudge(hi), { speaker: '1', keep: true, unsure: false });
});

test('label score, optional window veto, and sub-word piece follows its word', async () => {
  const g = await gateWith([[3, 1], [3, -1]], { veto: 0.30 });
  for (let ms = 0; ms < 3000; ms += 500) g.admit({ text: ' w', start_ms: ms, end_ms: ms + 400, speaker: '1', is_final: true });
  await tick();
  assert.ok(g.state.labels['1'].score > 0.9);
  // Owner label, but explicit veto drops a word whose audio is someone else
  assert.equal(g.admit({ text: ' x', start_ms: 4500, end_ms: 4900, speaker: '1', is_final: true }), false);
  const prev = { speaker: '1', keep: true };
  assert.equal(g.admit({ text: 'ing', start_ms: 4900, end_ms: 5000, speaker: '1', is_final: true }, prev), true);
  assert.equal(g.admit({ text: 'ing', start_ms: 4900, end_ms: 5000, speaker: '2', is_final: true }, prev), false);
});

test('relative labelMargin: normal mode drops labels lagging by ≥0.12; strict mode keeps only the top label', async () => {
  const w = (speaker) => ({ text: ' szia', start_ms: 1000, end_ms: 1200, speaker, is_final: false });
  // Normal mode (default): labelMargin = 0.12, no veto
  const normal = await gateWith([[2, 1]]);
  normal.labels.set('1', { segs: [], sec: 4, scoredSec: 4, score: 0.68 });
  normal.labels.set('2', { segs: [], sec: 4, scoredSec: 4, score: 0.52 });   // twin/similar voice: ≥0.48 alone, but 0.16 behind S1 → dropped
  normal.labels.set('3', { segs: [], sec: 4, scoredSec: 4, score: 0.60 });   // over-split owner: only 0.08 behind S1 → kept
  normal.windowScore = () => 0.25;   // no veto by default: owner label is kept even on a noisy window
  assert.equal(normal.admit(w('1')), true);
  assert.equal(normal.admit(w('2')), false);
  assert.equal(normal.admit(w('3')), true);

  // Strict mode: labelMargin = 0 → only the top-scoring label passes (as long as ≥0.35)
  const strict = await gateWith([[2, 1]], { mode: 'strict' });
  strict.labels.set('1', { segs: [], sec: 4, scoredSec: 4, score: 0.68 });
  strict.labels.set('2', { segs: [], sec: 4, scoredSec: 4, score: 0.60 });
  strict.windowScore = () => 0.70;
  assert.equal(strict.admit(w('1')), true);
  assert.equal(strict.admit(w('2')), false);
  // Strict still rejects a sole label below labelReject (0.35)
  strict.labels.delete('1');
  strict.labels.get('2').score = 0.30;
  assert.equal(strict.admit(w('2')), false);
});

test('resetStream drops labels and windows', async () => {
  const g = await gateWith([[2, 1]]);
  g.admit({ text: ' a', start_ms: 0, end_ms: 1500, speaker: '1', is_final: true });
  g.resetStream();
  assert.deepEqual(g.state.labels, {});
  assert.equal(g.windowScore(8000), undefined);
});

test('onStreamLog captures PCM, per-token verdicts/reasons, windows, labels, and turns on endStream', async () => {
  const logs = [];
  const g = new SpeakerGate({ voiceprint: VP, model, onStreamLog: (d) => logs.push(d) });
  await tick();
  g.pushSent(tone(2, 1)); await tick();
  g.pushSent(tone(2, -1)); await tick();
  assert.equal(g.admit({ text: ' szia', start_ms: 400, end_ms: 800, speaker: '1', is_final: true }), true);
  assert.equal(g.admit({ text: ' mas', start_ms: 3200, end_ms: 3600, speaker: '2', is_final: true }), false);
  g.logTurn('<end>', 'szia');
  g.endStream('close');
  g.endStream('close');   // idempotent: second call does not duplicate
  assert.equal(logs.length, 1);
  assert.equal(logs[0].pcm.length, 4 * 16000);
  assert.equal(logs[0].tokens.length, 2);
  assert.equal(logs[0].tokens[0].reason, 'win_ok');
  assert.equal(logs[0].tokens[1].reason, 'win_low');
  assert.ok(logs[0].windows.length >= 2);
  assert.equal(logs[0].turns.length, 1);
  assert.equal(logs[0].turns[0].emittedText, 'szia');
  assert.equal(logs[0].meta.endReason, 'close');
  assert.equal(logs[0].meta.dropped, 1);
});

test('label pool: padded token stamps, short same-voice gaps bridged into one span', async () => {
  const g = await gateWith([[4, 1]]);
  // Soniox-style 60 ms stamps, 200 ms apart: pooled as ONE continuous span, not 60 ms crumbs
  for (let ms = 300; ms < 2000; ms += 200) g.admit({ text: ' w', start_ms: ms, end_ms: ms + 60, speaker: '1', is_final: true });
  const lab = g.labels.get('1');
  assert.equal(lab.segs.length, 1);
  assert.ok(lab.sec > 1.7, `pooled ${lab.sec}s`);
  // A gap past poolGapMs starts a new span; another label never extends this one
  g.admit({ text: ' x', start_ms: 3000, end_ms: 3060, speaker: '1', is_final: true });
  assert.equal(lab.segs.length, 2);
  g.admit({ text: ' y', start_ms: 3100, end_ms: 3160, speaker: '2', is_final: true });
  g.admit({ text: ' z', start_ms: 3200, end_ms: 3260, speaker: '1', is_final: true });
  assert.equal(lab.segs.length, 3);
});

test('unscored silence tail follows kept same-speaker word; scored low window drops', async () => {
  const g = await gateWith([[2, 1]]);
  const w = { text: ' vége', start_ms: 1000, end_ms: 1060, speaker: '1', is_final: false };
  const kept = { speaker: '1', keep: true };
  g.windowScore = () => undefined;                 // trailing silence: no window
  assert.equal(g.admit(w, kept), true);
  assert.deepEqual(g.verdict(w), { speaker: '1', keep: true, unsure: true });   // nothing known → kept, unsure
  assert.equal(g.verdict(w, { speaker: '2', keep: true }).unsure, true);
  g.windowScore = () => 0.25;                      // scored window below windowThreshold (0.30) → drops
  assert.equal(g.admit(w, kept), false);
  g.labels.set('1', { segs: [], sec: 3, scoredSec: 3, score: 0.44 });
  g.windowScore = () => 0.31;                      // unsure label (0.35..0.48) + window ≥ 0.30 → kept
  assert.equal(g.admit(w), true);
  g.windowScore = () => 0.28;                      // unsure label + window < 0.30 → dropped
  assert.equal(g.admit(w, kept), false);
  g.labels.get('1').score = 0.2;                   // clearly someone else's label
  g.windowScore = () => 0.7;
  assert.equal(g.admit(w, kept), false);
});

test('several voiceprints: any allowed voice passes, and allowed people never outscore each other', async () => {
  const g = await gateWith([[2, 1], [2, -1]], { voiceprints: [[1, 0], [0, 1]], voiceprint: undefined, mode: 'strict' });
  assert.equal(g.admit({ text: ' hi', start_ms: 500, end_ms: 900, speaker: '1', is_final: false }), true);
  assert.equal(g.admit({ text: ' yo', start_ms: 3500, end_ms: 3900, speaker: '2', is_final: false }), true);
  const w = (speaker) => ({ text: ' szia', start_ms: 1000, end_ms: 1200, speaker, is_final: false });
  g.labels.set('1', { segs: [], sec: 4, scoredSec: 4, score: 0.70, who: 0 });
  g.labels.set('2', { segs: [], sec: 4, scoredSec: 4, score: 0.55, who: 1 });   // the other allowed person: strict keeps it
  g.labels.set('3', { segs: [], sec: 4, scoredSec: 4, score: 0.60, who: 0 });   // a lookalike of print 0: strict drops it
  assert.equal(g.admit(w('2')), true);
  assert.equal(g.admit(w('3')), false);
});

test('enabled flips live: off passes every word settled, on judges again', async () => {
  const g = await gateWith([[2, -1]], { enabled: false });
  const yo = { text: ' yo', start_ms: 500, end_ms: 900, speaker: '2', is_final: false };
  assert.deepEqual(g.verdict(yo), { speaker: '2', keep: true, unsure: false });
  g.enabled = true;
  assert.equal(g.admit(yo), false);
});

test('blocked voiceprint: the nearer print wins, a close window waits for the label', async () => {
  // Twins: prints 0.8 alike, so each passes the other's absolute threshold.
  const me = [1, 0], twin = [0.8, 0.6];
  const twins = { embed: async (pcm) => { let s = 0; for (const v of pcm) s += v; return Float32Array.from(s > 0 ? me : twin); } };
  const opts = { voiceprint: me, model: twins };
  const word = (ms, speaker, is_final = false) => ({ text: ' szia', start_ms: ms, end_ms: ms + 400, speaker, is_final });
  const without = await gateWith([[3, 1], [3, -1]], opts);
  assert.equal(without.admit(word(5000, '2')), true);   // without the blocked print the twin passes
  const g = await gateWith([[3, 1], [3, -1]], { ...opts, blockedVoiceprints: [twin] });
  assert.equal(g.verdict(word(5000, '2')).unsure, true);   // later windows may still show another speaker
  g.pushSent(tone(1, -1)); await tick();
  assert.equal(g.admit(word(1000, '1')), true);
  assert.equal(g.admit(word(5000, '2')), false);        // window alone
  for (let ms = 3200; ms < 5600; ms += 400) g.admit(word(ms, '2', true));
  await tick();
  g.windowScore = () => undefined;
  assert.equal(g.admit(word(5000, '2')), false);        // label
  // A blocked label scoring above the owner's never outscores the owner
  g.labels.set('1', { segs: [], sec: 4, scoredSec: 4, score: 0.60, rival: 0.50, who: 0 });
  g.labels.set('2', { segs: [], sec: 4, scoredSec: 4, score: 0.75, rival: 0.85, who: 0 });
  assert.equal(g.admit(word(1000, '1')), true);
  assert.equal(g.admit(word(5000, '2')), false);
  // Too close to call on a window: kept but unsure, so the label settles it
  g.windowScore = (m, key) => (key === 'rival' ? 0.62 : 0.60);
  assert.deepEqual(g.verdict(word(1000, '3')), { speaker: '3', keep: true, unsure: true });
  g.labels.set('3', { segs: [], sec: 4, scoredSec: 4, score: 0.55, rival: 0.65, who: 0 });
  assert.equal(g.rejudge(word(1000, '3')).keep, false);
});
