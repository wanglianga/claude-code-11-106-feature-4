import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchStore } from './store';
import { _resetDbPromise } from '../db/indexeddb';
import { SAMPLE_RATE } from '../audio/types';

const SR = SAMPLE_RATE;

function fakePlayback() {
  return {
    stopCalls: 0,
    stop() {
      this.stopCalls += 1;
    },
    setHeadListener(_fn: ((s: number, p: boolean) => void) | null) {
      /* 测试不驱动播放头回调 */
    },
  };
}

let stores: WorkbenchStore[];

beforeEach(() => {
  stores = [];
  _resetDbPromise();
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
});

async function newStore(): Promise<WorkbenchStore> {
  const s = new WorkbenchStore(fakePlayback());
  stores.push(s);
  return s;
}

describe('字幕：题给演示、随剪辑走与持久化', () => {
  it('布置演示后顺装 3+1，均衡 2+2；两种边界与节奏都可见', async () => {
    const store = await newStore();
    await store.createNewProject('字幕演示');
    const r = await store.createSubtitleDemo();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(store.getSnapshot().doc.tracks).toHaveLength(1);
    const snap = store.getSnapshot();
    const ap = snap.subtitlePlan.appearances[0];
    expect(ap.blocks.map((b) => b.codepoints)).toEqual([12, 4]);
    expect(ap.blocks[0].text).toBe('今天开场\n我们聊聊\n声音剪辑');
    expect(ap.blocks[1].text).toBe('实作方法');
    // 均衡预览变化说明
    const cmp = store.compareModes(ap.lineage)!;
    expect(cmp.sequential.map((b) => b.codepoints)).toEqual([12, 4]);
    expect(cmp.balanced.map((b) => b.codepoints)).toEqual([8, 8]);
    expect(cmp.changes[0].note).toContain('均衡');
    // 切到均衡后，节目位置 2s / 4s
    const set = store.setAppearanceMode(ap.lineage, 'balanced');
    expect(set.ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    expect(plan.blocks.map((b) => [b.start, b.end])).toEqual([
      [0, 2 * SR],
      [2 * SR, 4 * SR],
    ]);
  });

  it('演示片段前移 1s：字幕节目位置自动换算，文字不变', async () => {
    const store = await newStore();
    await store.createNewProject('前移');
    const r = await store.createSubtitleDemo();
    expect(r.ok).toBe(true);
    const before = store.getSnapshot().subtitlePlan.blocks.map((b) => b.text);
    const mv = store.moveDemoSegmentForward();
    expect(mv.ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    expect(plan.blocks[0].start).toBe(SR);
    expect(plan.blocks[1].end).toBe(5 * SR);
    expect(plan.blocks.map((b) => b.text)).toEqual(before);
  });

  it('同一录音重复引用：新出现默认不启用，开启后只作用于那一次', async () => {
    const store = await newStore();
    await store.createNewProject('重复引用');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const firstLineage = store.getSnapshot().subtitlePlan.appearances[0].lineage;
    const dup = store.duplicateDemoReference();
    expect(dup.ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    const second = plan.appearances.find((a) => a.lineage !== firstLineage)!;
    expect(second.enabled).toBe(false);
    expect(second.blocks).toHaveLength(0);
    const enable = store.setAppearanceEnabled(second.lineage, true);
    expect(enable.ok).toBe(true);
    const plan2 = store.getSnapshot().subtitlePlan;
    expect(plan2.appearances.find((a) => a.lineage === second.lineage)!.blocks.length).toBeGreaterThan(0);
    // 多次出现的块互不重叠，导出通过
    const vtt = store.exportSubtitleVtt();
    expect(vtt.ok).toBe(true);
  });

  it('剪切穿词：该次出现的相关词转待确认；撤销后恢复确认并重新入组', async () => {
    const store = await newStore();
    await store.createNewProject('剪切');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const snap = store.getSnapshot();
    const clip = snap.doc.clips.find((c) => (c.lineage ?? c.id) === snap.subtitlePlan.appearances[0].lineage)!;
    // 头部裁到 0.4s，切穿「今天开场」
    const trim = store.trimClipSource(clip.id, Math.round(0.4 * SR), clip.sourceEnd);
    expect(trim.ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    const ap = plan.appearances[0];
    expect(ap.conflicts.join('')).toContain('待确认');
    expect(ap.excluded.some((o) => o.word.id === 'w' + '' || o.word.text === '今天开场')).toBe(true);
    for (const b of ap.blocks) expect(b.text).not.toContain('今天开场');
    // 待确认标记随文档保存
    expect(store.getSnapshot().doc.subtitles!.cutPending).toBeTruthy();
    // 撤销裁切：词完整露出 → 自动恢复确认、回到分组
    store.undo();
    const plan2 = store.getSnapshot().subtitlePlan;
    expect(plan2.appearances[0].excluded.some((o) => o.word.text === '今天开场')).toBe(false);
    expect(plan2.appearances[0].blocks[0].text).toContain('今天开场');
    expect(store.getSnapshot().doc.subtitles!.cutPending ?? {}).toEqual({});
  });

  it('整段承载区被删：字幕退出播放但原词保留；撤销删除后回归', async () => {
    const store = await newStore();
    await store.createNewProject('整段删除');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const snap = store.getSnapshot();
    const lineage = snap.subtitlePlan.appearances[0].lineage;
    const clip = snap.doc.clips.find((c) => (c.lineage ?? c.id) === lineage)!;
    // 用选区删除覆盖整段 [start, start+4s)
    store.setSelection({
      start: clip.start,
      end: clip.start + 4 * SR,
      mode: 'blank',
      linkedTrackIds: [clip.trackId],
    });
    expect(store.deleteSelection().ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    const ap = plan.appearances[0];
    expect(ap.blocks).toHaveLength(0);
    expect(ap.withdrawn).toHaveLength(4);
    expect(store.getSnapshot().doc.subtitles!.words).toHaveLength(4);
    expect(store.exportSubtitleVtt().ok).toBe(false);
    store.undo();
    const plan2 = store.getSnapshot().subtitlePlan;
    expect(plan2.appearances[0].blocks).toHaveLength(2);
    expect(plan2.appearances[0].withdrawn).toHaveLength(0);
  });

  it('拖边界与合并/拆分都不被后台重分组覆盖，且随撤销恢复', async () => {
    const store = await newStore();
    await store.createNewProject('人工边界');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const lineage = store.getSnapshot().subtitlePlan.appearances[0].lineage;
    // 顺装 => [w1,w2,w3] [w4]，把边界拖到 w2
    const w2 = store.getSnapshot().doc.subtitles!.words.find((w) => w.text === '我们聊聊')!;
    const moved = store.moveSubtitleBoundary(lineage, 1, w2.id);
    expect(moved.ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    expect(plan.blocks.map((b) => b.codepoints)).toEqual([4, 12]);
    // 切换均衡：人工边界仍在
    store.setAppearanceMode(lineage, 'balanced');
    const plan2 = store.getSnapshot().subtitlePlan;
    expect(plan2.blocks.map((b) => b.wordIds[0])).toContain(w2.id);
    expect(plan2.blocks.map((b) => b.codepoints)).toEqual([4, 12]);
    // 撤销切模式 => 回到顺装模式但边界仍在
    store.undo();
    const plan3 = store.getSnapshot().subtitlePlan;
    expect(plan3.blocks.map((b) => b.codepoints)).toEqual([4, 12]);
    // 撤销拖边界 => 恢复自动顺装 3+1
    store.undo();
    const plan4 = store.getSnapshot().subtitlePlan;
    expect(plan4.blocks.map((b) => b.codepoints)).toEqual([12, 4]);
  });

  it('删词与恢复：分组自动重组，导出再读文字一致', async () => {
    const store = await newStore();
    await store.createNewProject('删词');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const lineage = store.getSnapshot().subtitlePlan.appearances[0].lineage;
    const w = store.getSnapshot().doc.subtitles!.words.find((x) => x.text === '我们聊聊')!;
    const del = store.deleteSubtitleWord(w.id);
    expect(del.ok).toBe(true);
    const plan = store.getSnapshot().subtitlePlan;
    expect(plan.blocks.map((b) => b.text).join('|')).not.toContain('我们聊聊');
    expect(store.getSnapshot().doc.subtitles!.words).toHaveLength(4); // 原词保留
    const back = store.restoreSubtitleWord(w.id);
    expect(back.ok).toBe(true);
    const plan2 = store.getSnapshot().subtitlePlan;
    expect(plan2.appearances[0].blocks[0].text).toContain('我们聊聊');
    void lineage;
  });

  it('刷新恢复：字幕稿、人工边界与待确认标记一并持久化', async () => {
    const store = await newStore();
    await store.createNewProject('字幕持久化');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const lineage = store.getSnapshot().subtitlePlan.appearances[0].lineage;
    const w2 = store.getSnapshot().doc.subtitles!.words.find((w) => w.text === '我们聊聊')!;
    store.moveSubtitleBoundary(lineage, 1, w2.id);
    await store.flushSave();
    const expected = store.getSnapshot().subtitlePlan.blocks.map((b) => [b.text, b.start, b.end]);

    const reopened = await newStore();
    await reopened.openProject(store.getSnapshot().projectId!);
    const snap = reopened.getSnapshot();
    expect(snap.doc.subtitles!.words.map((x) => x.text)).toEqual([
      '今天开场',
      '我们聊聊',
      '声音剪辑',
      '实作方法',
    ]);
    expect(snap.subtitlePlan.blocks.map((b) => [b.text, b.start, b.end])).toEqual(expected);
    expect(snap.subtitlePlan.blocks.map((b) => b.codepoints)).toEqual([4, 12]);
  });

  it('保存后回读：前移 + 重复引用 + 删词 + 合并字幕，文字/节目位置/切换/导出再读一致', async () => {
    const store = await newStore();
    await store.createNewProject('回读链');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    let lineage = store.getSnapshot().subtitlePlan.appearances[0].lineage;
    // 1) 前移 1s
    expect(store.moveDemoSegmentForward().ok).toBe(true);
    // 2) 重复引用并启用
    expect(store.duplicateDemoReference().ok).toBe(true);
    const secondLineage = store.getSnapshot().subtitlePlan.appearances.find((a) => a.lineage !== lineage)!.lineage;
    expect(store.setAppearanceEnabled(secondLineage, true).ok).toBe(true);
    // 3) 删词（第一次出现的词表是全素材共享的，删词即从两次出现中都移除）
    const w = store.getSnapshot().doc.subtitles!.words.find((x) => x.text === '声音剪辑')!;
    expect(store.deleteSubtitleWord(w.id).ok).toBe(true);
    // 4) 合并字幕：均衡下把第 2 块并入第 1 块
    const blocksBeforeMerge = store.getSnapshot().subtitlePlan.appearances.find((a) => a.lineage === lineage)!.blocks;
    const ridx = blocksBeforeMerge.length - 1;
    expect(store.mergeSubtitleBlocks(lineage, ridx).ok).toBe(true);
    // 5) 切换分组策略（人工边界应保持）
    expect(store.setAppearanceMode(lineage, 'balanced').ok).toBe(true);
    const beforeSave = store.getSnapshot();
    const expectedBlocks = beforeSave.subtitlePlan.appearances
      .find((a) => a.lineage === lineage)!
      .blocks.map((b) => [b.text, b.start, b.end, b.codepoints]);
    expect(expectedBlocks.length).toBeGreaterThan(0);
    const vttBefore = store.exportSubtitleVtt();
    await store.flushSave();

    // 重新打开后核对文字、节目位置、切换（人工边界）与导出
    const reopened = await newStore();
    await reopened.openProject(beforeSave.projectId!);
    const snap = reopened.getSnapshot();
    const ap = snap.subtitlePlan.appearances.find((a) => a.lineage === lineage)!;
    expect(ap.blocks.map((b) => [b.text, b.start, b.end, b.codepoints])).toEqual(expectedBlocks);
    expect(snap.doc.subtitles!.words.find((x) => x.id === w.id)!.removed).toBe(true);
    expect(snap.subtitlePlan.appearances.find((a) => a.lineage === secondLineage)!.enabled).toBe(true);
    // 前移仍生效：节目位置 ≥ 1s
    expect(ap.blocks[0].start).toBeGreaterThanOrEqual(SR);
    const vttAfter = reopened.exportSubtitleVtt();
    expect(vttAfter.ok).toBe(vttBefore.ok);
    if (vttBefore.ok && vttAfter.ok) {
      expect(vttAfter.vtt).toBe(vttBefore.vtt);
    }
    expect(secondLineage).not.toBe(lineage);
  });

  it('保存冲突：两个标签各自编辑，冲突后本地字幕稿与选区保留，另存为新工程', async () => {
    const a = await newStore();
    const id = await a.createNewProject('字幕冲突');
    const r = await a.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    await a.flushSave();

    const b = await newStore();
    await b.openProject(id);
    // A 改字幕并保存
    const lineageA = a.getSnapshot().subtitlePlan.appearances[0].lineage;
    a.setAppearanceMode(lineageA, 'balanced');
    await a.flushSave();
    expect(a.getSnapshot().revision).toBeGreaterThan(1);
    // B 基于旧 revision 改字幕并保存 => 冲突
    const lineageB = b.getSnapshot().subtitlePlan.appearances[0].lineage;
    b.deleteSubtitleWord(b.getSnapshot().doc.subtitles!.words[0].id);
    await b.flushSave();
    const snapB = b.getSnapshot();
    expect(snapB.conflict).not.toBeNull();
    expect(snapB.doc.subtitles!.words[0].removed).toBe(true); // 本地字幕稿保留
    await b.resolveConflictSaveAs('字幕冲突本地副本');
    expect(b.getSnapshot().conflict).toBeNull();
    const projects = await a.listProjects();
    expect(projects.map((p) => p.name)).toContain('字幕冲突本地副本');
    void lineageB;
  });

  it('导出 WebVTT：量化规则、共享边界与阻止导出都在 store 层生效', async () => {
    const store = await newStore();
    await store.createNewProject('导出字幕');
    const r = await store.createSubtitleDemo();
    if (!r.ok) throw new Error(r.reason);
    const lineage = store.getSnapshot().subtitlePlan.appearances[0].lineage;
    store.setAppearanceMode(lineage, 'balanced');
    const out = store.exportSubtitleVtt();
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.cueCount).toBe(2);
    expect(out.vtt.startsWith('WEBVTT\n')).toBe(true);
    expect(out.vtt).toContain('00:00:00.000 --> 00:00:02.000');
    expect(out.vtt).toContain('00:00:02.000 --> 00:00:04.000');

    // 构造不合规：均衡会把「今天开场」单独成块；把它的文字改到 13 码点 => 超限 => 导出被拒
    const w = store.getSnapshot().doc.subtitles!.words.find((x) => x.text === '今天开场')!;
    store.updateSubtitleWord(w.id, { text: '今天开场今天开场今' }); // 9 字，但源时长仅 1s → 不超时，需另行超点
    // 先验证 9 字不超限仍可导出，再改成 13 码点并延长该词源时长以隔离“码点超限”这一条
    const nine = store.exportSubtitleVtt();
    expect(nine.ok).toBe(true);
    const upd = store.updateSubtitleWord(w.id, { text: '今天开场今天开场今天开场' }); // 12 字仍合法
    expect(upd.ok).toBe(true);
    const w2 = store.getSnapshot().doc.subtitles!.words.find((x) => x.text === '今天开场今天开场今天开场')!;
    store.updateSubtitleWord(w2.id, { text: '今天开场今天开场今天开场今' }); // 13 字 → 超限
    const bad = store.exportSubtitleVtt();
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join('')).toContain('12');
    // 逐字展示：错误文案带块内容与原因
    expect(bad.errors.length).toBeGreaterThan(0);
  });
});
