const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');
let fixture;

before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

test('delayed control setters serialize, preserve user changes, and recover after rejection', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.setAttribute('editor', 'dom');
        host.setAttribute('crdt', 'false');
        host.setAttribute('value', '<p title="2024-01-01">value</p>');
        document.body.append(host);
        await CoCreate.editor.initElement(host);

        const target = host.querySelector('p');
        const input = document.createElement('input');
        input.type = 'date';
        document.body.append(input);
        const calls = [];
        const originalSetValue = input.setValue.bind(input);
        input.setValue = async (value, options) => {
            calls.push(value);
            await new Promise(resolve => setTimeout(resolve,
                value === '2024-02-02' ? 35 : 4));
            if (value === '2024-04-04') throw new Error('setter rejected');
            return originalSetValue(value, options);
        };
        const errors = [];
        input.addEventListener('editor-error', event => errors.push(event.detail.error.message));
        const binding = await CoCreate.editor.initEditorInput(input, { target, attribute: 'title' });
        const refresh = value => {
            target.setAttribute('title', value);
            target.dispatchEvent(new CustomEvent('editor-details-change', { bubbles: true, detail: {} }));
        };

        refresh('2024-02-02');
        await new Promise(resolve => {
            const check = () => calls.includes('2024-02-02') ? resolve() : setTimeout(check, 1);
            check();
        });
        input.value = '2024-03-03';
        input.dispatchEvent(new Event('change'));
        await new Promise(resolve => setTimeout(resolve, 70));
        const afterUserChange = [target.getAttribute('title'), input.value];

        refresh('2024-04-04');
        await new Promise(resolve => {
            input.addEventListener('editor-error', () => resolve(), { once: true });
        });
        refresh('2024-05-05');
        await new Promise(resolve => setTimeout(resolve, 30));
        const afterRecovery = [target.getAttribute('title'), input.value];
        binding.disconnect();
        return { calls, afterUserChange, afterRecovery, errors };
    });

    assert.deepEqual(result.afterUserChange, ['2024-03-03T00:00:00.000Z', '2024-03-03']);
    assert.deepEqual(result.afterRecovery, ['2024-05-05', '2024-05-05']);
    assert.deepEqual(result.errors, ['setter rejected']);
    assert.ok(result.calls.indexOf('2024-02-02') < result.calls.indexOf('2024-03-03T00:00:00.000Z'));
}));
