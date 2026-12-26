const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

test('non-realtime Text updates synchronize shared Editors and preserve scoped isolation', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
            let selectionHandler, socketSends = 0, databaseRequests = 0;
            window.CoCreate ||= {};
            window.CoCreate.socket = {
                clientId: 'shared-field-client', frameId: 'shared-field-frame',
                send() { socketSends++; },
                listen(name, callback) { if (name === 'crdt') selectionHandler = callback; }
            };
            window.CoCreate.db = { async execute() { databaseRequests++; return { object: [] }; } };
            const updates = [];
            window.addEventListener('cocreate-crdt-update', event => {
                const detail = event.detail;
                updates.push({ string: detail.string, operationId: detail.operation?.id,
                    recipients: detail.elements?.map(element => element.dataset.routeEditor) ?? null,
                    frameId: detail.frameId });
            });
            const makeEditor = (name, array, value) => {
                const element = document.createElement('div');
                for (const [key, attribute] of Object.entries({ editor: 'text', collaboration: 'true',
                    read: 'false', realtime: 'false', save: 'false', crud: 'false', array,
                    object: 'shared-record', key: 'body', value })) element.setAttribute(key, attribute);
                element.contentEditable = 'true';
                element.dataset.routeEditor = name;
                document.body.append(element);
                return element;
            };
            const first = makeEditor('first', 'shared-text', 'seed');
            const second = makeEditor('second', 'shared-text', 'seed');
            const unrelated = makeEditor('unrelated', 'other-text', 'other');
            const privateFirst = makeEditor('private-first', 'private-text', 'seed');
            const privateSecond = makeEditor('private-second', 'private-text', 'seed');
            for (const element of [first, second, unrelated, privateFirst, privateSecond])
                await CoCreate.editor.initElement(element);
            const settle = async () => {
                await pause(60);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            };
            const snapshot = async () => ({ first: first.editor.getSource(), second: second.editor.getSource(),
                unrelated: unrelated.editor.getSource(), crdt: await first.editor.getText() });
            const run = async (name, action) => {
                const start = updates.length;
                await action();
                await settle();
                return { name, events: updates.slice(start), state: await snapshot() };
            };
            const stages = [];
            stages.push(await run('setValue', () => first.setValue('alpha beta')));
            first.focus();
            const textNode = first.firstChild;
            textNode.data = textNode.data.slice(0, 5) + 'X' + textNode.data.slice(5);
            CoCreate.editor.setSelection(first, { start: 6, end: 6 });
            const inputStart = updates.length;
            first.dispatchEvent(new InputEvent('input', {
                bubbles: true, inputType: 'insertText', data: 'X'
            }));
            await settle();
            const inputSelection = first.ownerDocument.getSelection();
            const selectionRange = first.ownerDocument.createRange();
            selectionRange.selectNodeContents(first);
            selectionRange.setEnd(inputSelection.anchorNode, inputSelection.anchorOffset);
            const inputOffset = selectionRange.toString().length;
            stages.push({ name: 'local input', events: updates.slice(inputStart), state: await snapshot(),
                selection: { start: inputOffset, end: inputOffset } });
            stages.push(await run('replacement', () => first.editor.replaceText({ value: 'replacement' })));
            stages.push(await run('undo', () => first.editor.undoText()));
            stages.push(await run('redo', () => first.editor.redoText()));
            stages.push(await run('first sequential setter', () => first.setValue('queued-one')));
            stages.push(await run('second sequential setter', () => first.setValue('queued-two')));
            stages.push(await run('remote insertion', () => first.editor.updateText({ start: 0, length: 0,
                value: 'R', frameId: 'remote-frame', clientId: 'remote-client' })));
            stages.push(await run('remote deletion', () => first.editor.updateText({ start: 0, length: 1,
                value: '', frameId: 'remote-frame', clientId: 'remote-client' })));
            await privateFirst.editor.getText({ scope: 'private-draft', initialValue: 'seed' });
            const privateUpdate = await run('private scoped update', () => privateFirst.editor.updateText({
                scope: 'private-draft', start: 4, length: 0, value: '!'
            }));
            const privateState = { first: privateFirst.editor.getSource(), second: privateSecond.editor.getSource(),
                scopedText: await privateFirst.editor.getText({ scope: 'private-draft' }) };
            first.focus();
            await CoCreate.editor.setSelection(first, { start: 1, end: 1 });
            const selection = first.ownerDocument.getSelection();
            const before = { active: document.activeElement, anchorNode: selection.anchorNode,
                anchorOffset: selection.anchorOffset, focusNode: selection.focusNode, focusOffset: selection.focusOffset };
            const nativeRects = Range.prototype.getClientRects;
            let geometryCalls = 0;
            Range.prototype.getClientRects = function (...args) {
                geometryCalls++;
                return nativeRects.apply(this, args);
            };
            selectionHandler?.({ socketId: 'remote-socket', data: { type: 'selection', array: 'shared-text',
                object: 'shared-record', key: 'body', clientId: 'remote-cursor', frameId: 'remote-frame',
                selectionClock: 1, selection: { anchor: 1, head: 4 },
                presence: { userName: 'Remote', color: '#278' } } });
            await settle();
            Range.prototype.getClientRects = nativeRects;
            const after = first.ownerDocument.getSelection();
            const cursor = { overlayCount: document.querySelectorAll('[data-editor-cursors]').length,
                geometryCalls, focusUnchanged: document.activeElement === before.active,
                before: [before.anchorNode?.nodeName, before.anchorOffset, before.focusNode?.nodeName, before.focusOffset],
                after: [after.anchorNode?.nodeName, after.anchorOffset, after.focusNode?.nodeName, after.focusOffset],
                selectionUnchanged: after.anchorNode === before.anchorNode &&
                    after.anchorOffset === before.anchorOffset && after.focusNode === before.focusNode &&
                    after.focusOffset === before.focusOffset };
            return { stages, privateUpdate, privateState, cursor, socketSends, databaseRequests,
                finalState: await snapshot() };
        });
        const expected = ['alpha beta', 'alphaX beta', 'replacement', 'alphaX beta', 'replacement',
            'queued-one', 'queued-two', 'Rqueued-two', 'queued-two'];
        assert.equal(result.stages.length, expected.length);
        result.stages.forEach((stage, index) => {
            assert.equal(stage.events.length, 1, stage.name + ' dispatches one accepted operation');
            assert.equal(stage.events[0].string, expected[index]);
            assert.ok(stage.events[0].operationId);
            assert.deepEqual(stage.state, { first: expected[index], second: expected[index],
                unrelated: 'other', crdt: expected[index] }, stage.name + ' synchronizes both intended Editors');
            assert.equal(stage.events[0].recipients, null, stage.name + ' uses field-level recipients');
        });
        assert.deepEqual(result.stages[1].selection, { start: 6, end: 6 });
        assert.equal(result.privateUpdate.events.length, 1);
        assert.deepEqual(result.privateUpdate.events[0].recipients, ['private-first']);
        assert.deepEqual(result.privateState, { first: 'seed!', second: 'seed', scopedText: 'seed!' });
        assert.equal(result.cursor.overlayCount, 5);
        assert.ok(result.cursor.geometryCalls >= 2, 'both same-field attachments measure remote geometry');
        assert.equal(result.cursor.focusUnchanged, true);
        assert.deepEqual(result.cursor.after, result.cursor.before, 'remote cursor drawing leaves the native selection unchanged');
        assert.equal(result.socketSends, 0);
        assert.equal(result.databaseRequests, 0);
        assert.deepEqual(result.finalState, { first: 'queued-two', second: 'queued-two',
            unrelated: 'other', crdt: 'queued-two' });
    });
});

const modeCases = [
    { mode: 'code', initial: 'const value = 1;', next: 'const value = 2;', language: 'javascript' },
    { mode: 'markdown', initial: '# Seed', next: '# Updated' },
    { mode: 'dom', initial: '<p>seed</p>', next: '<p>updated</p>' },
    { mode: 'input', initial: 'seed', next: 'updated' },
    { mode: 'textarea', initial: 'seed', next: 'updated' }
];

for (const scenario of modeCases) test(scenario.mode + ' shared-field update reconciles each matching surface once', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async scenario => {
            const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
            let databaseRequests = 0;
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'mode-client', frameId: 'mode-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { databaseRequests++; return { object: [] }; } };
            const updates = [];
            window.addEventListener('cocreate-crdt-update', event => updates.push(event.detail));
            const make = (name, array, value) => {
                const control = scenario.mode === 'input' || scenario.mode === 'textarea';
                const element = document.createElement(control ? scenario.mode : 'div');
                if (!control) {
                    element.setAttribute('editor', scenario.mode);
                    element.contentEditable = 'true';
                }
                if (scenario.language) element.setAttribute('language', scenario.language);
                for (const [key, attribute] of Object.entries({ collaboration: 'true', read: 'false',
                    realtime: 'false', save: 'false', crud: 'false', array, object: 'mode-record',
                    key: 'body', value })) element.setAttribute(key, attribute);
                if (control) element.value = value;
                element.dataset.modeEditor = name;
                document.body.append(element);
                return element;
            };
            const first = make('first', 'mode-' + scenario.mode, scenario.initial);
            const second = make('second', 'mode-' + scenario.mode, scenario.initial);
            const unrelated = make('unrelated', 'unrelated-' + scenario.mode, 'other');
            const detailCounts = new Map([[first, 0], [second, 0], [unrelated, 0]]);
            for (const element of detailCounts.keys())
                element.addEventListener('editor-details-change', () =>
                    detailCounts.set(element, detailCounts.get(element) + 1));
            for (const element of detailCounts.keys()) await CoCreate.editor.initElement(element);
            const start = updates.length;
            await first.setValue(scenario.next);
            await pause(80);
            const sources = [first, second, unrelated].map(element => element.editor.getSource());
            return { updates: updates.slice(start).map(detail => ({ string: detail.string,
                recipients: detail.elements?.map(element => element.dataset.modeEditor) ?? null })),
                sources, text: await first.editor.getText(), details: [first, second, unrelated]
                    .map(element => detailCounts.get(element)), values: [first.value, second.value], databaseRequests };
        }, scenario);
        assert.equal(result.updates.length, 1);
        assert.equal(result.updates[0].string, scenario.next);
        assert.deepEqual(result.sources, [scenario.next, scenario.next, 'other']);
        assert.equal(result.updates[0].recipients, null);
        assert.equal(result.text, scenario.next);
        assert.equal(result.databaseRequests, 0);
        if (['code', 'markdown', 'dom'].includes(scenario.mode))
            assert.deepEqual(result.details, [1, 1, 0]);
        if (scenario.mode === 'input' || scenario.mode === 'textarea')
            assert.deepEqual(result.values, [scenario.next, scenario.next]);
    });
});
