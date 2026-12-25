const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

const sources = {
    text: 'alpha 😀 beta gamma',
    code: '<p>alpha 😀 <strong>beta</strong></p>',
    markdown: '# Alpha 😀\n\n**beta** gamma',
    dom: '<p>alpha 😀 <strong>beta</strong></p>'
};

// Browser objects cannot be returned through Playwright; scenarios keep their
// elements in the page and return only assertions and measurements.
test('collaborative modes attach one overlay and render collapsed and expanded remote ranges', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async sources => {
            let listenCount = 0, selectionHandler;
            CoCreate.socket = {
                frameId: 'editor-frame',
                listen(name, callback) { if (name === 'crdt') { listenCount++; selectionHandler = callback; } }
            };
            const elements = [];
            for (const mode of ['text', 'code', 'markdown', 'dom']) {
                const element = document.createElement('div');
                element.setAttribute('editor', mode);
                element.setAttribute('collaboration', 'true');
                element.setAttribute('read', 'false');
                element.setAttribute('array', `cursor-${mode}`);
                element.setAttribute('object', 'document');
                element.setAttribute('key', 'body');
                if (mode === 'code') element.setAttribute('language', 'html');
                element.contentEditable = 'true';
                element.value = sources[mode];
                document.body.append(element);
                await CoCreate.editor.initElement(element);
                await CoCreate.editor.initElement(element);
                elements.push({ mode, element, count: document.querySelectorAll('[data-editor-cursors]').length });
            }
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const overlays = elements.map(({ mode, count }) => ({ mode, count }));
            const text = elements[0].element;
            text.focus();
            await CoCreate.editor.setSelection(text, { start: 1, end: 4 });
            const selection = text.ownerDocument.getSelection();
            const before = [document.activeElement, selection.anchorNode, selection.anchorOffset,
                selection.focusNode, selection.focusOffset];
            const native = Range.prototype.getClientRects;
            let rectCalls = 0;
            Range.prototype.getClientRects = function (...args) { rectCalls++; return native.apply(this, args); };
            const send = (mode, clock, anchor, head) => selectionHandler({ socketId: 'remote-socket', data: {
                type: 'selection', array: `cursor-${mode}`, object: 'document', key: 'body',
                clientId: 'remote-client', frameId: 'remote-frame', selectionClock: clock,
                selection: { anchor, head }, presence: { userName: 'Remote', color: '#258' }
            } });
            const remoteRendering = [];
            for (const mode of ['text', 'code', 'markdown', 'dom']) {
                const beforeCollapsed = rectCalls;
                send(mode, 1, 7, 7);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const collapsedCalls = rectCalls - beforeCollapsed;
                const beforeExpanded = rectCalls;
                send(mode, 2, 2, 12);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                remoteRendering.push({ mode, collapsedCalls,
                    expandedCalls: rectCalls - beforeExpanded });
            }
            const unchanged = {
                active: document.activeElement === before[0],
                anchorNode: selection.anchorNode === before[1], anchorOffset: selection.anchorOffset === before[2],
                focusNode: selection.focusNode === before[3], focusOffset: selection.focusOffset === before[4],
                beforeActiveIsEditor: before[0] === text,
                beforeAnchor: before[2], beforeFocus: before[4],
                afterAnchor: selection.anchorOffset, afterFocus: selection.focusOffset
            };
            Range.prototype.getClientRects = native;
            return { overlays, listenCount, remoteRendering, unchanged };
        }, sources);
        assert.deepEqual(result.overlays.map(x => x.count), [1, 2, 3, 4]);
        assert.equal(result.listenCount, 1, 'all editor bindings reuse the loaded Collaboration module');
        assert.deepEqual(result.remoteRendering.map(x => x.mode), ['text', 'code', 'markdown', 'dom']);
        for (const rendered of result.remoteRendering) {
            assert.ok(rendered.collapsedCalls > 0, `${rendered.mode} collapsed selection measures caret geometry`);
            assert.ok(rendered.expandedCalls > 0, `${rendered.mode} expanded selection measures range and caret geometry`);
        }
        assert.deepEqual(result.unchanged, { active: true, anchorNode: true, anchorOffset: true, focusNode: true, focusOffset: true, beforeActiveIsEditor: true, beforeAnchor: 1, beforeFocus: 4, afterAnchor: 1, afterFocus: 4 }, 'remote cursor rendering leaves local focus and selection untouched');
    });
});

test('noncollaborative editors and cursors=false preserve cursor suppression; native controls use Utils geometry', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            let selectionHandler;
            CoCreate.socket = { frameId: 'editor-frame', listen(name, callback) {
                if (name === 'crdt') selectionHandler = callback;
            } };
            const plain = document.createElement('div');
            plain.setAttribute('editor', 'text'); plain.contentEditable = 'true'; plain.value = 'plain';
            document.body.append(plain); await CoCreate.editor.initElement(plain);
            const plainOverlayCount = document.querySelectorAll('[data-editor-cursors]').length;

            const disabled = document.createElement('div');
            disabled.setAttribute('editor', 'text'); disabled.setAttribute('collaboration', 'true');
            disabled.setAttribute('read', 'false'); disabled.setAttribute('cursors', 'false');
            disabled.setAttribute('array', 'cursor-disabled'); disabled.setAttribute('object', 'doc');
            disabled.setAttribute('key', 'body'); disabled.contentEditable = 'true'; disabled.value = 'disabled cursor';
            document.body.append(disabled); await CoCreate.editor.initElement(disabled);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const disabledOverlayCount = document.querySelectorAll('[data-editor-cursors]').length;
            let rangeCalls = 0; const native = Range.prototype.getClientRects;
            Range.prototype.getClientRects = function (...args) { rangeCalls++; return native.apply(this, args); };
            selectionHandler({ socketId: 'remote-socket', data: { type: 'selection', array: 'cursor-disabled',
                object: 'doc', key: 'body', clientId: 'remote-client', frameId: 'remote-frame',
                selectionClock: 1, selection: { anchor: 1, head: 5 } } });
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const suppressedRangeCalls = rangeCalls;
            Range.prototype.getClientRects = native;

            const controls = [];
            for (const tag of ['input', 'textarea']) {
                const control = document.createElement(tag); control.value = 'native control';
                control.setAttribute('collaboration', 'true'); control.setAttribute('read', 'false');
                control.setAttribute('array', `cursor-${tag}`); control.setAttribute('object', 'doc');
                control.setAttribute('key', 'body'); document.body.append(control);
                await CoCreate.editor.initElement(control);
                controls.push({ tag, attached: control.editor.initialized });
            }
            const controlOverlayCount = document.querySelectorAll('[data-editor-cursors]').length;
            return {
                plainOverlayCount, disabledOverlayCount, controlOverlayCount,
                suppressedRangeCalls, controls
            };
        });
        assert.equal(result.plainOverlayCount, 0, 'noncollaborative editors do not attach cursors');
        assert.equal(result.disabledOverlayCount, 1, 'the attachment remains available for later cursors attribute changes');
        assert.equal(result.suppressedRangeCalls, 0, 'cursors=false prevents remote geometry rendering');
        assert.deepEqual(result.controls, [{ tag: 'input', attached: true }, { tag: 'textarea', attached: true }]);
        assert.equal(result.controlOverlayCount, 3, 'each collaborative native control is attached');
    });
});

test('iframe-backed editors attach in their owner document without a second CoCreate runtime', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            CoCreate.socket = { frameId: 'editor-frame', listen() {} };
            const frame = document.createElement('iframe'); document.body.append(frame);
            const element = frame.contentDocument.createElement('div');
            element.setAttribute('editor', 'text'); element.setAttribute('collaboration', 'true');
            element.setAttribute('read', 'false'); element.setAttribute('array', 'cursor-frame');
            element.setAttribute('object', 'doc'); element.setAttribute('key', 'body');
            element.contentEditable = 'true'; element.value = 'iframe source';
            frame.contentDocument.body.append(element);
            await CoCreate.editor.initElement(element);
            await new Promise(resolve => frame.contentWindow.requestAnimationFrame(() =>
                frame.contentWindow.requestAnimationFrame(resolve)));
            return {
                overlayCount: frame.contentDocument.querySelectorAll('[data-editor-cursors]').length,
                editorOwnerDocument: element.ownerDocument === frame.contentDocument,
                frameRuntime: typeof frame.contentWindow.CoCreate
            };
        });
        assert.equal(result.overlayCount, 1);
        assert.equal(result.editorOwnerDocument, true);
        assert.equal(result.frameRuntime, 'undefined');
    });
});

test('force reinitialization replaces one cursor attachment and destroy or disable removes it', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            CoCreate.socket = { frameId: 'editor-frame', listen() {} };
            const element = document.createElement('div');
            element.setAttribute('editor', 'text'); element.setAttribute('collaboration', 'true');
            element.setAttribute('read', 'false'); element.setAttribute('array', 'cursor-lifecycle');
            element.setAttribute('object', 'doc'); element.setAttribute('key', 'body');
            element.contentEditable = 'true'; element.value = 'lifecycle'; document.body.append(element);
            const overlays = () => document.querySelectorAll('[data-editor-cursors]').length;
            await CoCreate.editor.initElement(element);
            const initial = overlays();
            element.setAttribute('key', 'replacement-body');
            await CoCreate.editor.initElement(element, { force: true });
            const replaced = overlays();
            element.setAttribute('collaboration', 'false');
            await CoCreate.editor.initElement(element, { force: true });
            const disabled = overlays();
            element.setAttribute('collaboration', 'true');
            await CoCreate.editor.initElement(element, { force: true });
            const restored = overlays();
            await CoCreate.editor.destroyEditor(element);
            return { initial, replaced, disabled, restored, destroyed: overlays() };
        });
        assert.deepEqual(result, { initial: 1, replaced: 1, disabled: 0, restored: 1, destroyed: 0 });
    });
});
