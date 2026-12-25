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
        host.setAttribute('collaboration', 'false');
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

test('overlapping host setValue calls preserve invocation order', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.setAttribute('editor', 'text');
        host.setAttribute('collaboration', 'false');
        host.setAttribute('value', 'initial');
        document.body.append(host);
        let delaySetters = false;
        const completed = [];
        const original = host.setValue.bind(host);
        host.setValue = async (value, dispatch) => {
            if (delaySetters) await new Promise(resolve => setTimeout(resolve, value === 'first' ? 35 : 4));
            completed.push(value);
            return original(value, dispatch);
        };
        await CoCreate.editor.initElement(host);
        delaySetters = true;
        const first = host.setValue('first');
        const second = host.setValue('second');
        await Promise.all([first, second]);
        return { completed, source: host.editor.getSource(), value: await host.getValue() };
    });

    assert.deepEqual(result.completed.filter(value => value !== 'initial'), ['first', 'second']);
    assert.equal(result.source, 'second');
    assert.equal(result.value, 'second');
}));

test('a host setter completing across destruction and reinitialization reconciles the active editor', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.setAttribute('editor', 'text');
        host.setAttribute('collaboration', 'false');
        host.setAttribute('value', 'initial');
        document.body.append(host);
        const original = host.setValue.bind(host);
        let delay = false;
        let started;
        const startedPromise = new Promise(resolve => { started = resolve; });
        host.setValue = async (value, dispatch) => {
            if (delay && value === 'pending') {
                started();
                await new Promise(resolve => setTimeout(resolve, 35));
            }
            return original(value, dispatch);
        };
        await CoCreate.editor.initElement(host);

        delay = true;
        const pending = host.setValue('pending');
        await startedPromise;
        CoCreate.editor.destroyEditor(host);
        await CoCreate.editor.initElement(host);
        const reinitialized = host.editor;
        await pending;
        await new Promise(resolve => setTimeout(resolve, 0));
        return {
            source: host.editor.getSource(),
            value: await host.getValue(),
            initialized: host.editor.initialized,
            activeEditorPreserved: host.editor === reinitialized
        };
    });

    assert.deepEqual(result, {
        source: 'pending', value: 'pending', initialized: true, activeEditorPreserved: true
    });
}));

test('multiple pending host setters reconcile the reinitialized editor in invocation order', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.setAttribute('editor', 'text');
        host.setAttribute('collaboration', 'false');
        host.setAttribute('value', 'initial');
        document.body.append(host);
        const original = host.setValue.bind(host);
        const completed = [];
        let delay = false;
        host.setValue = async (value, dispatch) => {
            if (delay && (value === 'first' || value === 'second'))
                await new Promise(resolve => setTimeout(resolve, value === 'first' ? 35 : 4));
            const result = await original(value, dispatch);
            completed.push(value);
            return result;
        };
        await CoCreate.editor.initElement(host);
        delay = true;
        const first = host.setValue('first');
        const second = host.setValue('second');
        await new Promise(resolve => setTimeout(resolve, 5));
        CoCreate.editor.destroyEditor(host);
        await CoCreate.editor.initElement(host);
        await Promise.all([first, second]);
        return { source: host.editor.getSource(), value: await host.getValue(), completed };
    });

    assert.equal(result.source, 'second');
    assert.equal(result.value, 'second');
    assert.ok(result.completed.indexOf('first') < result.completed.indexOf('second'));
}));

test('a delayed control setter cannot overwrite the value after rebinding to another target', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const makeHost = (date, id) => {
            const host = document.createElement('div');
            host.id = id;
            host.setAttribute('editor', 'dom');
            host.setAttribute('collaboration', 'false');
            host.setAttribute('value', `<p title="${date}">value</p>`);
            document.body.append(host);
            return host;
        };
        const first = makeHost('2024-01-01', 'first');
        const second = makeHost('2024-03-03', 'second');
        await Promise.all([CoCreate.editor.initElement(first), CoCreate.editor.initElement(second)]);
        const input = document.createElement('input');
        input.type = 'date';
        document.body.append(input);
        const original = input.setValue.bind(input);
        const calls = [];
        let started;
        const delayedStarted = new Promise(resolve => { started = resolve; });
        input.setValue = async (value, options) => {
            calls.push(value);
            if (value === '2024-02-02') {
                started();
                await new Promise(resolve => setTimeout(resolve, 80));
            }
            return original(value, options);
        };
        const oldBinding = await CoCreate.editor.initEditorInput(input, {
            target: first.querySelector('p'), attribute: 'title'
        });
        const firstTarget = first.querySelector('p');
        firstTarget.setAttribute('title', '2024-02-02');
        firstTarget.dispatchEvent(new CustomEvent('editor-details-change', { bubbles: true, detail: {} }));
        await delayedStarted;
        oldBinding.disconnect();
        await CoCreate.editor.initEditorInput(input, {
            target: second.querySelector('p'), attribute: 'title'
        });
        await new Promise(resolve => setTimeout(resolve, 120));
        return { value: input.value, calls,
            first: await firstTarget.getAttributeAsync('title'),
            second: await second.querySelector('p').getAttributeAsync('title') };
    });

    assert.deepEqual(result, {
        value: '2024-03-03', calls: ['2024-01-01', '2024-02-02', '2024-03-03'],
        first: '2024-02-02', second: '2024-03-03'
    });
}));

test('a pending programmatic control setter finishes harmlessly after disconnection', () => fixture.run(async page => {
    const result = await page.evaluate(async () => {
        const host = document.createElement('div');
        host.setAttribute('editor', 'dom');
        host.setAttribute('collaboration', 'false');
        host.setAttribute('value', '<p title="2024-01-01">value</p>');
        document.body.append(host);
        await CoCreate.editor.initElement(host);
        const input = document.createElement('input');
        input.type = 'date';
        document.body.append(input);
        const original = input.setValue.bind(input);
        let started;
        const setterStarted = new Promise(resolve => { started = resolve; });
        input.setValue = async (value, options) => {
            if (value === '2024-02-02') {
                started();
                await new Promise(resolve => setTimeout(resolve, 60));
            }
            return original(value, options);
        };
        const target = host.querySelector('p');
        const binding = await CoCreate.editor.initEditorInput(input, { target, attribute: 'title' });
        target.setAttribute('title', '2024-02-02');
        target.dispatchEvent(new CustomEvent('editor-details-change', { bubbles: true, detail: {} }));
        await setterStarted;
        binding.disconnect();
        await new Promise(resolve => setTimeout(resolve, 100));
        return { control: input.value, target: await target.getAttributeAsync('title') };
    });

    assert.deepEqual(result, { control: '2024-02-02', target: '2024-02-02' });
}));
