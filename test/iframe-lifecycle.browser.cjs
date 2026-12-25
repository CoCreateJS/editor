const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');
let fixture;

before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

async function initializeFrame(setup) {
    return fixture.run(async page => {
        const result = await page.evaluate(async setupSource => {
            const frame = document.createElement('iframe');
            frame.setAttribute('collaboration', 'false');
            if (setupSource === 'fragment')
                frame.setAttribute('srcdoc', '<p class=\"inside\">frame</p>');
            else frame.setAttribute('srcdoc', '<!doctype html><html><head><title>source</title></head><body><p class=\"inside\">frame</p></body></html>');
            const loaded = new Promise(resolve => {
                const check = () => frame.contentDocument?.URL === 'about:srcdoc'
                    ? resolve() : frame.addEventListener('load', check, { once: true });
                frame.addEventListener('load', check, { once: true });
            });
            document.body.append(frame);
            await loaded;
            const relayKey = Symbol.for('CoCreate.utils.iframeRelay');
            await new Promise(resolve => {
                const check = () => frame[relayKey]?.documents.has(frame.contentDocument)
                    ? resolve() : requestAnimationFrame(check);
                check();
            });
            const source = setupSource === 'full'
                ? '<!doctype html><html><head><title>source</title></head><body><p class="inside">frame</p></body></html>'
                : '<p class="inside">frame</p>';
            frame.editor = { element: frame, liveNode: frame.contentDocument.body };
            const core = await CoCreate.editor.createEditorCore();
            await core.initEditor(frame, { mode: 'dom', source });
            const live = frame.contentDocument.querySelector('p');
            const detail = core.getEditorDetails(frame).find(item => item.kind === 'element' && item.tag === 'p');
            return {
                count: frame.contentDocument.querySelectorAll('p').length,
                liveMatchesDetail: detail?.liveNode === live,
                nodeUsesDetail: live?.editor === detail,
                detailUsesHost: detail?.element === frame,
                methods: [
                    typeof live?.getAttributeAsync === 'function',
                    typeof live?.getValue === 'function',
                    typeof live?.setValue === 'function'
                ],
                editorHost: frame.editor.element === frame,
                liveBody: frame.editor.liveNode === frame.contentDocument.body,
                frameCoCreate: typeof frame.contentWindow.CoCreate
            };
        }, setup.toString());
        assert.deepEqual(result.methods, [true, true, true]);
        assert.equal(result.count, 1);
        assert.equal(result.liveMatchesDetail, true);
        assert.equal(result.nodeUsesDetail, true);
        assert.equal(result.detailUsesHost, true);
        assert.equal(result.editorHost, true);
        assert.equal(result.liveBody, true);
        assert.equal(result.frameCoCreate, 'undefined');
    });
}

test('full-document iframe render clears reused head and body contents once', () =>
    initializeFrame('full'));

test('fragment srcdoc keeps the final rendered paragraph associated with the iframe host', () =>
    initializeFrame('fragment'));

test('initElement renders each standalone mode without a redundant host setter or initialization input', () =>
    fixture.run(async page => {
        const results = await page.evaluate(async () => {
            const modes = ['text', 'code', 'markdown', 'dom'];
            const output = [];
            for (const mode of modes) {
                for (const source of ['', mode === 'dom' ? '<p>value</p>' : 'value']) {
                    const host = document.createElement('div');
                    host.setAttribute('editor', mode);
                    host.setAttribute('collaboration', 'false');
                    host.setAttribute('value', source);
                    let setterCalls = 0, inputs = 0, changes = 0, ready = 0;
                    const setter = host.setValue.bind(host);
                    host.setValue = (...args) => { setterCalls++; return setter(...args); };
                    host.addEventListener('input', () => inputs++);
                    host.addEventListener('change', () => changes++);
                    host.addEventListener('editor-ready', () => ready++);
                    document.body.append(host);
                    await CoCreate.editor.initElement(host);
                    const value = await host.getValue();
                    output.push({mode, source, editorSource: host.editor.getSource(), value,
                        setterCalls, inputs, changes, ready,
                        detailsOwned: mode !== 'dom' || host.editor.nodes.filter(node => node.kind === 'element')
                            .every(node => node.liveNode?.editor === node && node.element === host)});
                }
            }
            const input = document.createElement('input');
            input.setAttribute('editor', 'text');
            input.setAttribute('collaboration', 'false');
            input.value = 'native';
            document.body.append(input);
            await CoCreate.editor.initElement(input);
            output.push({mode: 'native input', editorSource: input.editor.getSource(), value: await input.getValue(),
                nativeValue: input.value});
            return output;
        });
        assert.equal(results.length, 9);
        for (const result of results.slice(0, 8)) {
            assert.equal(result.editorSource, result.source);
            assert.equal(result.value, result.source);
            assert.equal(result.setterCalls, 0);
            assert.equal(result.inputs, 0);
            assert.equal(result.changes, 0);
            assert.equal(result.ready, 1);
            assert.equal(result.detailsOwned, true);
        }
        assert.equal(results[8].editorSource, 'native');
        assert.equal(results[8].value, 'native');
        assert.equal(results[8].nativeValue, 'native');
    }));

test('initElement keeps the live full-document iframe and emits ready once', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const frame = document.createElement('iframe');
        frame.setAttribute('editor', 'dom');
        frame.setAttribute('collaboration', 'false');
        frame.srcdoc = '<!doctype html><html><head><title>source</title></head><body><p>value</p></body></html>';
        let loads = 0, ready = 0, setterCalls = 0;
        frame.addEventListener('load', () => loads++);
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
        document.body.append(frame);
        await loaded;
        const doc = frame.contentDocument, head = doc.head, body = doc.body;
        const setter = frame.setValue.bind(frame);
        frame.setValue = (...args) => { setterCalls++; return setter(...args); };
        frame.addEventListener('editor-ready', () => ready++);
        await CoCreate.editor.initElement(frame);
        const detail = frame.editor.nodes.find(node => node.kind === 'element' && node.tag === 'p');
        return {sameDocument: frame.contentDocument === doc, sameHead: doc.head === head, sameBody: doc.body === body,
            paragraphs: doc.querySelectorAll('p').length, detailMatches: detail?.liveNode === doc.querySelector('p'),
            detailOwned: detail?.element === frame, setterCalls, ready, loads,
            source: frame.editor.getSource(), value: await frame.getValue()};
    });
    assert.deepEqual(result, {sameDocument: true, sameHead: true, sameBody: true, paragraphs: 1,
        detailMatches: true, detailOwned: true, setterCalls: 0, ready: 1, loads: 1,
        source: '<!doctype html><html><head><title>source</title></head><body><p>value</p></body></html>',
        value: '<!doctype html><html><head><title>source</title></head><body><p>value</p></body></html>'});
}));

test('destroy and reinitialize keeps Editor-only caret placeholders out of DOM source', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const outputs = [];
        for (const kind of ['dom', 'iframe']) {
            const host = kind === 'dom' ? document.createElement('div') : document.createElement('iframe');
            host.setAttribute('editor', 'dom');
            host.setAttribute('collaboration', 'false');
            if (kind === 'dom') host.setAttribute('value', '<p>start</p>');
            else host.srcdoc = '<p>start</p>';
            const loaded = kind === 'iframe'
                ? new Promise(resolve => host.addEventListener('load', resolve, { once: true })) : null;
            document.body.append(host);
            if (loaded) await loaded;
            await CoCreate.editor.initElement(host);
            const first = host.editor.getSource();
            CoCreate.editor.destroyEditor(host);
            const afterDestroy = host.editor.getSource();
            await CoCreate.editor.initElement(host);
            const detail = host.editor.nodes.find(node => node.kind === 'element' && node.tag === 'p');
            const live = kind === 'iframe' ? host.contentDocument.querySelector('p') : host.querySelector('p');
            outputs.push({
                kind, first, afterDestroy, afterReinit: host.editor.getSource(),
                details: host.editor.nodes.filter(node => node.kind === 'element' && node.tag === 'p').length,
                detailMatches: detail?.liveNode === live
            });
            CoCreate.editor.destroyEditor(host);
            host.remove();
        }
        return outputs;
    });
    for (const value of result) {
        assert.equal(value.first, '<p>start</p>');
        assert.equal(value.afterDestroy, '<p>start</p>');
        assert.equal(value.afterReinit, '<p>start</p>');
        assert.equal(value.details, 1);
        assert.equal(value.detailMatches, true);
    }
}));
