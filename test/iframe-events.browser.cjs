const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');
let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

test('iframe host listener cancels the original relayed beforeinput and processes one source edit', () =>
    fixture.run(async page => {
        await page.evaluate(async () => {
            const frame = document.createElement('iframe');
            frame.srcdoc = '<p>ab</p>';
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
            frame.editor = { element: frame, liveNode: frame.contentDocument.body };
            frame.contentDocument.body.contentEditable = 'true';
            window.frame = frame;
            window.core = await CoCreate.editor.createEditorCore();
            window.updates = 0;
            core.events.on('text-update', () => updates++);
            await core.initEditor(frame, { mode: 'dom', source: '<p>ab</p>' });
            const text = frame.contentDocument.querySelector('p').firstChild;
            const range = frame.contentDocument.createRange();
            range.setStart(text, 1);
            range.collapse(true);
            const selection = frame.contentWindow.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            window.prevented = null;
            frame.contentDocument.addEventListener('beforeinput', event => {
                if (event.inputType === 'insertParagraph') prevented = event.defaultPrevented;
            }, true);
            window.nativeInput = new frame.contentWindow.InputEvent('beforeinput', {
                bubbles: true, cancelable: true, inputType: 'insertParagraph'
            });
            frame.contentDocument.body.dispatchEvent(nativeInput);
        });
        await page.waitForFunction(() => updates === 1);
        assert.deepEqual(await page.evaluate(() => ({
            prevented: nativeInput.defaultPrevented,
            observedPrevented: prevented,
            updates,
            source: core.getEditorDetails(frame).map(detail => detail.value).join('')
        })), {
            prevented: true,
            observedPrevented: true,
            updates: 1,
            source: '<p>a<br>b</p>'
        });
    }));
