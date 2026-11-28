import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkbenchStore } from '../state/store';
import { _resetDbPromise } from '../db/indexeddb';
import { SubtitlesPage } from './SubtitlesPage';

function fakePlayback() {
  return { stop() {}, setHeadListener() {} };
}

describe('字幕页渲染冒烟（无浏览器）', () => {
  it('演示铺设后渲染出顺装/均衡对照、块列表、VTT 徽标与字幕轨', async () => {
    _resetDbPromise();
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
    const store = new WorkbenchStore(fakePlayback());
    await store.createNewProject('渲染冒烟');
    const r = await store.createSubtitleDemo();
    expect(r.ok).toBe(true);
    const html = renderToStaticMarkup(createElement(SubtitlesPage, { store, onBack: () => undefined }));
    expect(html).toContain('字幕编排与校准');
    expect(html).toContain('顺装');
    expect(html).toContain('均衡');
    expect(html).toContain('今天开场');
    expect(html).toContain('实作方法');
    expect(html).toContain('试听此块');
    expect(html).toContain('VTT 00:00:00.000');
    expect(html).toContain('字幕轨');
    expect(html).not.toContain('NaN');
  });
});
