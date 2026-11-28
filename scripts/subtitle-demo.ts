/**
 * 字幕验收演示（不依赖浏览器/DOM）：
 *   node_modules/.bin/vite-node scripts/subtitle-demo.ts
 *
 * 覆盖题给要求：
 * 1) 四词「今天开场/我们聊聊/声音剪辑/实作方法」各 4 字 1s：顺装 3+1 与均衡 2+2 的边界/节奏
 * 2) 移动、裁切穿词（转待确认、不猜字）、整段删除（退出播放、原词保留、撤销回归）
 * 3) 同一录音重复引用：只给其中一次加字幕
 * 4) 人工边界不被后台重分组覆盖
 * 5) WebVTT 量化（四舍五入/中点进 1/共享边界一次）与阻止导出
 */
import { SAMPLE_RATE as SR, type TimelineDoc, type Clip } from '../src/audio/types';
import {
  buildSubtitlePlan,
  buildVtt,
  compareModes,
  computeCutWords,
  mergeBlocks,
  moveBoundary,
  sampleToMs,
  sequentialGroupLengths,
  balancedGroupLengths,
  deriveOccurrences,
} from '../src/subtitles/engine';
import type { SubtitleDoc } from '../src/subtitles/types';

const line = (s = '') => console.log(s);
const src = (s: number) => `${(s / SR).toFixed(3)}s`;

const words = ['今天开场', '我们聊聊', '声音剪辑', '实作方法'].map((text, i) => ({
  id: `w${i + 1}`,
  materialId: 'rec',
  text,
  sourceStart: i * SR,
  sourceEnd: (i + 1) * SR,
  review: 'confirmed' as const,
}));

function docWith(clips: Clip[]): TimelineDoc {
  return {
    programName: '字幕演示',
    tracks: [{ id: 't1', name: '主轨', locked: false, color: '#4f8cff' }],
    clips,
    materials: [{ id: 'rec', name: '录音', kind: 'voice', sampleCount: 4 * SR, createdAt: 1 }],
  };
}

const fullClip: Clip = {
  id: 'c1',
  lineage: 'app1',
  trackId: 't1',
  materialId: 'rec',
  sourceStart: 0,
  sourceEnd: 4 * SR,
  start: 0,
  gain: 1,
};

function subsWith(mode: 'sequential' | 'balanced', extra: Partial<SubtitleDoc> = {}): SubtitleDoc {
  return {
    words,
    appearances: [{ lineage: 'app1', materialId: 'rec', enabled: true, mode, breaks: null }],
    ...extra,
  };
}

line('=== 1. 题给四词：顺装 vs 均衡 ===');
for (const mode of ['sequential', 'balanced'] as const) {
  const occ = deriveOccurrences(docWith([fullClip]), words, subsWith(mode).appearances[0]);
  const lengths = mode === 'sequential' ? sequentialGroupLengths(occ) : balancedGroupLengths(occ);
  const plan = buildSubtitlePlan(docWith([fullClip]), subsWith(mode));
  line(
    `${mode === 'sequential' ? '顺装' : '均衡'}：块长 ${lengths.join('+')} => ` +
      plan.blocks
        .map((b) => `「${b.text.replace(/\n/g, '|')}」${b.codepoints}字/${((b.end - b.start) / SR).toFixed(1)}s [${src(b.start)}→${src(b.end)}]`)
        .join('，'),
  );
}
const changes = compareModes(docWith([fullClip]), subsWith('sequential'), 'app1').changes;
line('变化说明：');
for (const c of changes) line(`  ${c.before} → ${c.after}（${c.note}）`);

line();
line('=== 2. 随剪辑走 ===');
const moved = docWith([{ ...fullClip, start: SR }]);
line(`前移 1s：首块 ${src(buildSubtitlePlan(moved, subsWith('sequential')).blocks[0].start)}（期望1.000s），文字不变`);
const trimmed = docWith([{ ...fullClip, sourceStart: Math.round(0.4 * SR) }]);
const cutPlan = buildSubtitlePlan(trimmed, subsWith('sequential'));
line(`裁到 0.4s 起：待确认词 ${cutPlan.appearances[0].excluded.map((o) => o.word.text).join('、')}`);
line(`  冲突：${cutPlan.appearances[0].conflicts.join('；')}`);
line(`  行块：${cutPlan.blocks.map((b) => b.text.replace(/\n/g, '|')).join(' / ')}`);
const cutMap = computeCutWords(trimmed, subsWith('sequential'));
line(`  cutPending 持久化标记：${JSON.stringify(cutMap)}`);
const deleted = docWith([]);
const delPlan = buildSubtitlePlan(deleted, subsWith('sequential'));
line(
  `整段删除：块数 ${delPlan.blocks.length}，退出播放 occurrence ${delPlan.appearances[0].withdrawn.length} 条，` +
    `原词仍保留 ${subsWith('sequential').words.length} 条`,
);
line(`删除后导出：${buildVtt(delPlan).ok ? '通过' : '被阻止 -> ' + buildVtt(delPlan).errors.join('；')}`);

line();
line('=== 3. 同一录音重复引用：只给其中一次加字幕 ===');
const twoRefs = docWith([
  fullClip,
  { ...fullClip, id: 'c2', lineage: 'app2', start: 5 * SR },
]);
const onlyFirst: SubtitleDoc = {
  words,
  appearances: [
    { lineage: 'app1', materialId: 'rec', enabled: true, mode: 'sequential', breaks: null },
    { lineage: 'app2', materialId: 'rec', enabled: false, mode: 'sequential', breaks: null },
  ],
};
const refPlan = buildSubtitlePlan(twoRefs, onlyFirst);
line(
  `第一次出现块数 ${refPlan.appearances[0].blocks.length}，第二次出现块数 ${refPlan.appearances[1].blocks.length}（未启用）`,
);
const bothEnabled = { ...onlyFirst, appearances: onlyFirst.appearances.map((a) => ({ ...a, enabled: true })) };
const bothPlan = buildSubtitlePlan(twoRefs, bothEnabled);
line(`两次都启用后：块数 ${bothPlan.blocks.length}，第二次首块起点 ${src(bothPlan.blocks[2].start)}（期望5.000s）`);

line();
line('=== 4. 人工边界不被后台重分组覆盖 ===');
let s4 = subsWith('balanced');
const initial = buildSubtitlePlan(docWith([fullClip]), s4).blocks;
s4 = { ...s4, appearances: [{ ...s4.appearances[0], breaks: initial.map((b) => b.wordIds[0]).slice(1) }] };
s4.appearances[0].mode = 'sequential';
const kept = buildSubtitlePlan(docWith([fullClip]), s4).blocks;
line(`均衡钉住 2+2 后切回顺装：块 ${kept.map((b) => b.codepoints + '字').join('/')}（人工边界仍在）`);
const merged = mergeBlocks(docWith([fullClip]), s4, 'app1', 1);
if (merged.ok) {
  const m = buildSubtitlePlan(docWith([fullClip]), merged.subtitles).blocks;
  line(`合并第 2 块到上一块：${m.map((b) => b.text.replace(/\n/g, '|')).join(' / ')}`);
}
const moved2 = moveBoundary(docWith([fullClip]), subsWith('sequential'), 'app1', 1, 'w2');
if (moved2.ok) {
  line(`拖边界到 w2：${buildSubtitlePlan(docWith([fullClip]), moved2.subtitles).blocks.map((b) => b.codepoints).join('/')} 字`);
}

line();
line('=== 5. WebVTT 量化与阻止 ===');
line(`sampleToMs：24 样本=${sampleToMs(24)}ms（期望1，中点进1），23 样本=${sampleToMs(23)}ms（期望0），1s=${sampleToMs(SR)}ms`);
const vtt = buildVtt(buildSubtitlePlan(docWith([fullClip]), subsWith('balanced')));
line(`均衡导出：${vtt.ok ? '通过' : '阻止'}，${vtt.cues.length} 条 cue；相邻共享边界 ${vtt.cues[0]?.endMs}==${vtt.cues[1]?.startMs}`);
line(vtt.vtt.replace(/\n/g, ' ⏎ '));
const overlapDoc = docWith([fullClip, { ...fullClip, id: 'c2', lineage: 'app2', start: 2 * SR }]);
const overlapVtt = buildVtt(buildSubtitlePlan(overlapDoc, bothEnabled));
line(`两次出现节目重叠：${overlapVtt.ok ? '错误通过' : '阻止 -> ' + overlapVtt.errors.join('；')}`);
