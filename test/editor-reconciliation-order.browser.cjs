const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

const modes = [
    { mode: 'text' }, { mode: 'code', language: 'javascript' }, { mode: 'markdown' }, { mode: 'dom' },
    { mode: 'input', tag: 'input' }, { mode: 'textarea', tag: 'textarea' }
];

for (const mode of modes) for (const realtime of mode.mode === 'text' ? ['false', 'true'] : ['false'])
    test(`${mode.mode} reconciles overlapping direct updates in dispatch order (realtime=${realtime})`, async () => {
        await fixture.run(async page => {
            const result = await page.evaluate(async ({ mode, language, tag, realtime }) => {
                window.CoCreate ||= {};
                window.CoCreate.socket = { clientId: 'ordering-client', frameId: 'ordering-frame', listen() {}, send() {} };
                window.CoCreate.db = { async execute() { return { object: [] }; } };
                const events = [];
                window.addEventListener('cocreate-crdt-update', event => events.push(event.detail));
                const make = (array, value) => {
                    const element = document.createElement(tag || 'div');
                    if (!tag) { element.setAttribute('editor', mode); element.contentEditable = 'true'; }
                    if (language) element.setAttribute('language', language);
                    for (const [key, data] of Object.entries({ collaboration: 'true', array,
                        object: 'ordering-record', key: 'body', value, realtime, read: 'false',
                        save: 'false', crud: 'false' })) element.setAttribute(key, data);
                    if (tag) element.value = value;
                    document.body.append(element);
                    return element;
                };
                const first = make('ordering-shared-' + mode, 'seed');
                const second = make('ordering-shared-' + mode, 'seed');
                const unrelated = make('ordering-other-' + mode, 'other');
                await Promise.all([first, second, unrelated].map(element => CoCreate.editor.initElement(element)));
                const eventStart = events.length;
                await Promise.all([
                    first.editor.updateText({ start: 4, length: 0, value: 'X' }),
                    first.editor.updateText({ start: 5, length: 0, value: 'Y' })
                ]);
                const deadline = Date.now() + 2000;
                while (Date.now() < deadline &&
                    (first.editor.getSource() !== 'seedXY' || second.editor.getSource() !== 'seedXY'))
                    await new Promise(resolve => setTimeout(resolve, 5));
                return { sources: [first.editor.getSource(), second.editor.getSource(), unrelated.editor.getSource()],
                    text: await first.editor.getText(), operations: events.slice(eventStart).map(({ start, length, value, string }) =>
                        ({ start, length, value, string })) };
            }, { ...mode, realtime });
            assert.deepEqual(result.sources, ['seedXY', 'seedXY', 'other']);
            assert.equal(result.text, 'seedXY');
            assert.deepEqual(result.operations.map(({ value }) => value), ['X', 'Y']);
            assert.deepEqual(result.operations.map(({ string }) => string), ['seedX', 'seedXY']);
        });
    });

test('concurrent replacements and same-field setters leave every Editor at the accepted Collaboration source', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'setter-client', frameId: 'setter-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const events = [];
            window.addEventListener('cocreate-crdt-update', event => events.push(event.detail));
            const make = () => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                    array: 'ordering-setters', object: 'record', key: 'body', value: 'seed',
                    read: 'false', realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true'; document.body.append(element); return element;
            };
            const first = make(), second = make();
            await Promise.all([CoCreate.editor.initElement(first), CoCreate.editor.initElement(second)]);
            const eventStart = events.length;
            const replacements = await Promise.allSettled([
                first.editor.replaceText({ value: 'alpha' }), first.editor.replaceText({ value: 'omega' })
            ]);
            await new Promise(resolve => setTimeout(resolve, 50));
            const replacementText = await first.editor.getText();
            const setterResults = await Promise.allSettled([first.setValue('setter-one'), second.setValue('setter-two')]);
            const deadline = Date.now() + 2500;
            let text;
            while (Date.now() < deadline) {
                text = await first.editor.getText();
                if (first.editor.getSource() === text && second.editor.getSource() === text) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            const sources = [first.editor.getSource(), second.editor.getSource()];
            const sameEditorSetters = await Promise.allSettled([first.setValue('same-editor-one'), first.setValue('same-editor-two')]);
            const sameEditorText = await first.editor.getText();
            return { replacementText, text, sources,
                sameEditorSetters: sameEditorSetters.map(({ status }) => status), sameEditorText,
                sameEditorSources: [first.editor.getSource(), second.editor.getSource()],
                replacements: replacements.map(({ status }) => status), setters: setterResults.map(({ status }) => status),
                submissions: events.slice(eventStart).map(({ start, length, value }) => ({ start, length, value })) };
        });
        assert.notEqual(result.replacementText, 'seed');
        assert.equal(typeof result.text, 'string');
        assert.deepEqual(result.sources, [result.text, result.text]);
        assert.equal(result.replacements.filter(status => status === 'fulfilled').length, 2);
        assert.equal(result.setters.length, 2);
        assert.deepEqual(result.sameEditorSetters, ['fulfilled', 'fulfilled']);
        assert.equal(result.sameEditorText, 'same-editor-two');
        assert.deepEqual(result.sameEditorSources, ['same-editor-two', 'same-editor-two']);
        assert.ok(result.submissions.length >= 3);
    });
});

test('back-to-back remote operations and a remote operation during setValue reconcile in order', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'remote-order-client', frameId: 'remote-order-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = (array = 'ordering-remote') => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                    array, object: 'record', key: 'body', value: 'seed',
                    read: 'false', realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true'; document.body.append(element); return element;
            };
            const element = make(); await CoCreate.editor.initElement(element);
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => operations.push({
                start: event.detail.start, length: event.detail.length, value: event.detail.value,
                string: event.detail.string
            }));
            await Promise.all([
                element.editor.updateText({ start: 4, length: 0, value: 'X', clientId: 'remote-client', frameId: 'remote-frame' }),
                element.editor.updateText({ start: 5, length: 0, value: 'Y', clientId: 'remote-client', frameId: 'remote-frame' })
            ]);
            const waitFor = async value => {
                const deadline = Date.now() + 2000;
                while (Date.now() < deadline && element.editor.getSource() !== value)
                    await new Promise(resolve => setTimeout(resolve, 5));
                return element.editor.getSource();
            };
            const remoteResult = await waitFor('seedXY');
            const second = make('ordering-during-setter'); await CoCreate.editor.initElement(second);
            const beforeSetter = { source: second.editor.getSource(), text: await second.editor.getText() };
            let localUpdate;
            const operationStart = operations.length;
            const localEvent = new Promise(resolve => window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail?.array === 'ordering-during-setter') resolve(event.detail);
            }, { once: true }));
            const setter = second.setValue('seedX');
            localUpdate = await localEvent;
            await second.editor.updateText({ start: 5, length: 0, value: 'Y',
                clientId: 'remote-client', frameId: 'remote-frame' });
            await setter;
            const text = await second.editor.getText();
            const duringSetter = await (async () => {
                const deadline = Date.now() + 2000;
                while (Date.now() < deadline && second.editor.getSource() !== text)
                    await new Promise(resolve => setTimeout(resolve, 5));
                return second.editor.getSource();
            })();
            return { remoteResult, beforeSetter, duringSetter, operations: operations.slice(operationStart),
                localRange: [localUpdate.start, localUpdate.length, localUpdate.value, localUpdate.string],
                text };
        });
        assert.equal(result.remoteResult, 'seedXY');
        assert.equal(result.duringSetter, result.text);
        assert.equal(result.text, 'seedX', 'the setter completes after the remote edit and its existing reconciliation remains authoritative');
        assert.equal(result.localRange[2], 'X');
        assert.equal(result.localRange[3], 'seedX');
        assert.deepEqual(result.operations.slice(-2).map(operation => operation.string), ['seedXY', 'seedX']);
    });
});

test('independent fields reconcile concurrently and unrelated updates do not change source', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'independent-client', frameId: 'independent-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = array => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true', array,
                    object: 'record', key: 'body', value: 'seed', read: 'false', realtime: 'false',
                    save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true'; document.body.append(element); return element;
            };
            const slow = make('slow-field'), fast = make('fast-field'), unrelated = make('unrelated-field');
            await Promise.all([slow, fast, unrelated].map(element => CoCreate.editor.initElement(element)));
            let release;
            const delay = new Promise(resolve => { release = resolve; });
            const getAttributeAsync = slow.getAttributeAsync.bind(slow);
            slow.getAttributeAsync = async name => { if (name === 'array') await delay; return getAttributeAsync(name); };
            window.dispatchEvent(new CustomEvent('cocreate-crdt-update', { detail: { array: 'fast-field',
                object: 'record', key: 'body', start: 4, length: 0, value: 'F' } }));
            await new Promise(resolve => setTimeout(resolve, 60));
            const beforeRelease = [slow.editor.getSource(), fast.editor.getSource(), unrelated.editor.getSource()];
            release();
            await new Promise(resolve => setTimeout(resolve, 80));
            return { beforeRelease, after: [slow.editor.getSource(), fast.editor.getSource(), unrelated.editor.getSource()] };
        });
        assert.deepEqual(result.beforeRelease, ['seed', 'seedF', 'seed']);
        assert.deepEqual(result.after, ['seed', 'seedF', 'seed']);
    });
});

test('a rejected update does not poison later reconciliation; destruction and replacement discard queued work', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'lifecycle-client', frameId: 'lifecycle-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true', array: 'recovery-field',
                object: 'record', key: 'body', value: 'seed', read: 'false', realtime: 'false', save: 'false', crud: 'false' }))
                element.setAttribute(key, value);
            element.contentEditable = 'true'; document.body.append(element); await CoCreate.editor.initElement(element);
            const dispatch = (start, value) => window.dispatchEvent(new CustomEvent('cocreate-crdt-update', { detail: {
                elements: [element], start, length: 0, value
            } }));
            const dispatchMatching = (start, value) => window.dispatchEvent(new CustomEvent('cocreate-crdt-update', { detail: {
                array: 'recovery-field', object: 'record', key: 'body', start, length: 0, value
            } }));
            dispatch(99, 'bad'); dispatch(4, 'Z');
            const waitFor = async (expected, target = element) => {
                const deadline = Date.now() + 1200;
                while (Date.now() < deadline && target.editor.getSource() !== expected)
                    await new Promise(resolve => setTimeout(resolve, 5));
                return target.editor.getSource();
            };
            const recovered = await waitFor('seedZ');

            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const nativeGet = element.getAttributeAsync.bind(element);
            element.getAttributeAsync = async name => { if (name === 'array') await gate; return nativeGet(name); };
            dispatchMatching(5, 'Q');
            await new Promise(resolve => setTimeout(resolve, 5));
            const replacement = CoCreate.editor.initElement(element, { force: true });
            release(); await replacement;
            await new Promise(resolve => setTimeout(resolve, 50));
            const afterReplacement = element.editor.getSource();
            dispatch(4, 'R');
            const afterValid = await waitFor('seedR');
            return { recovered, afterReplacement, afterValid };
        });
        assert.equal(result.recovered, 'seedZ');
        assert.equal(result.afterReplacement, 'seed');
        assert.equal(result.afterValid, 'seedR');
    });
});

test('ordering is preserved for an iframe-hosted Editor without an iframe runtime', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'iframe-order-client', frameId: 'iframe-order-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const frame = document.createElement('iframe'); document.body.append(frame);
            frame.srcdoc = '<!doctype html><body></body>';
            await new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
            const element = frame.contentDocument.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true', array: 'iframe-order',
                object: 'record', key: 'body', value: 'seed', read: 'false', realtime: 'false', save: 'false', crud: 'false' }))
                element.setAttribute(key, value);
            element.contentEditable = 'true'; frame.contentDocument.body.append(element);
            await CoCreate.editor.initElement(element);
            await Promise.all([element.editor.updateText({ start: 4, length: 0, value: 'X' }),
                element.editor.updateText({ start: 5, length: 0, value: 'Y' })]);
            await new Promise(resolve => setTimeout(resolve, 60));
            return { source: element.editor.getSource(), text: await element.editor.getText(),
                iframeRuntime: !!frame.contentWindow.CoCreate };
        });
        assert.deepEqual(result, { source: 'seedXY', text: 'seedXY', iframeRuntime: false });
    });
});
