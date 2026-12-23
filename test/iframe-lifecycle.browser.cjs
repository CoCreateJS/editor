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
            frame.setAttribute('crdt', 'false');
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

