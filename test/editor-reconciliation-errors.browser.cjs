const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

test('a field-matched reconciliation failure dispatches one editor-error and rejects setValue', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'failure-client', frameId: 'failure-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'field-failure', object: 'record', key: 'body', value: 'seed', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true';
            document.body.append(element);
            await CoCreate.editor.initElement(element);

            const operations = [], errors = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail?.array === 'field-failure') operations.push(event.detail.operation);
            });
            element.addEventListener('editor-error', event => errors.push(event.detail?.error));
            const getAttributeAsync = element.getAttributeAsync.bind(element);
            let arrayReads = 0;
            element.getAttributeAsync = async name => {
                // The setter reads authoritative text and writes once before the event handler runs.
                if (name === 'array' && ++arrayReads === 3)
                    throw new Error('forced field-matched reconciliation failure');
                return getAttributeAsync(name);
            };

            let status = 'pending';
            const setter = element.setValue('seedX').then(
                () => { status = 'fulfilled'; },
                error => { status = `rejected:${error.message}`; }
            );
            await setter;
            return { status, arrayReads, editor: element.editor.getSource(),
                collaboration: await element.editor.getText(), operations: operations.length,
                operation: operations[0], errors: errors.map(error => error?.message) };
        });
        assert.equal(result.status, 'rejected:forced field-matched reconciliation failure');
        assert.equal(result.editor, 'seed');
        assert.equal(result.collaboration, 'seedX');
        assert.equal(result.operations, 1);
        assert.deepEqual({ start: result.operation.start, length: result.operation.length,
            value: result.operation.value }, { start: 4, length: 0, value: 'X' });
        assert.deepEqual(result.errors, ['forced field-matched reconciliation failure']);
    });
});

test('explicitly targeted failures notify only the failing Editor once', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'target-client', frameId: 'target-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'target-failure', object: 'record', key: 'body', value: 'seed', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true';
            document.body.append(element);
            await CoCreate.editor.initElement(element);
            const errors = [];
            element.addEventListener('editor-error', event => errors.push(event.detail?.error));
            window.dispatchEvent(new CustomEvent('cocreate-crdt-update', { detail: {
                elements: [element], start: 99, length: 0, value: 'invalid'
            } }));
            await new Promise(resolve => setTimeout(resolve, 30));
            return { errors: errors.map(error => error?.message), source: element.editor.getSource(),
                collaboration: await element.editor.getText() };
        });
        assert.equal(result.errors.length, 1);
        assert.match(result.errors[0], /valid source range/);
        assert.equal(result.source, 'seed');
        assert.equal(result.collaboration, 'seed');
    });
});

test('same-field and independent Editors are isolated, and the reconciliation tail recovers', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'isolation-client', frameId: 'isolation-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = async array => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                    array, object: 'record', key: 'body', value: array === 'independent' ? 'other' : 'seed',
                    read: 'false', realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true';
                document.body.append(element);
                await CoCreate.editor.initElement(element);
                return element;
            };
            const failed = await make('shared'), healthy = await make('shared'), independent = await make('independent');
            const errors = [[], [], []];
            [failed, healthy, independent].forEach((element, index) =>
                element.addEventListener('editor-error', event => errors[index].push(event.detail?.error?.message)));
            const nativeGetAttributeAsync = failed.getAttributeAsync.bind(failed);
            let arrayReads = 0;
            failed.getAttributeAsync = async name => {
                if (name === 'array' && ++arrayReads === 2) throw new Error('one Editor failed');
                return nativeGetAttributeAsync(name);
            };
            await failed.editor.updateText({ start: 4, length: 0, value: 'X' });
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline && healthy.editor.getSource() !== 'seedX')
                await new Promise(resolve => setTimeout(resolve, 5));
            const afterFailure = [failed.editor.getSource(), healthy.editor.getSource(), independent.editor.getSource()];
            failed.getAttributeAsync = nativeGetAttributeAsync;
            window.dispatchEvent(new CustomEvent('cocreate-crdt-update', { detail: {
                elements: [failed], start: 0, length: 1, value: 'S', string: 'Seed'
            } }));
            await new Promise(resolve => setTimeout(resolve, 30));
            return { errors, afterFailure, afterRecovery: [failed.editor.getSource(),
                healthy.editor.getSource(), independent.editor.getSource()], collaboration: await failed.editor.getText() };
        });
        assert.deepEqual(result.errors, [['one Editor failed'], [], []]);
        assert.deepEqual(result.afterFailure, ['seed', 'seedX', 'other']);
        assert.deepEqual(result.afterRecovery, ['Seed', 'seedX', 'other']);
        assert.equal(result.collaboration, 'seedX');
    });
});

test('destruction while a setter waits for reconciliation releases the waiter', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'destroy-client', frameId: 'destroy-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'destroy-pending', object: 'record', key: 'body', value: 'seed', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true';
            document.body.append(element);
            await CoCreate.editor.initElement(element);
            let release, blockedResolve, arrayReads = 0, errors = 0, operations = 0, status = 'pending';
            const gate = new Promise(resolve => { release = resolve; });
            const blocked = new Promise(resolve => { blockedResolve = resolve; });
            const getAttributeAsync = element.getAttributeAsync.bind(element);
            element.getAttributeAsync = async name => {
                if (name === 'array' && ++arrayReads === 2) { blockedResolve(); await gate; }
                return getAttributeAsync(name);
            };
            element.addEventListener('editor-error', () => errors++);
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail?.array === 'destroy-pending') operations++;
            });
            const setter = element.setValue('seedX').then(() => { status = 'fulfilled'; }, error => {
                status = `rejected:${error.message}`;
            });
            await blocked;
            await new Promise(resolve => setTimeout(resolve, 20));
            const beforeDestroy = status;
            CoCreate.editor.destroyEditor(element);
            release();
            await setter;
            return { beforeDestroy, status, errors, operations };
        });
        assert.equal(result.beforeDestroy, 'pending');
        assert.equal(result.status, 'fulfilled');
        assert.equal(result.errors, 0);
        assert.equal(result.operations, 1);
    });
});

test('replacement while reconciliation is pending discards the old Editor job', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'replace-client', frameId: 'replace-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'replace-pending', object: 'record', key: 'body', value: 'seed', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true';
            document.body.append(element);
            await CoCreate.editor.initElement(element);
            let release, blockedResolve, arrayReads = 0, errors = 0;
            const gate = new Promise(resolve => { release = resolve; });
            const blocked = new Promise(resolve => { blockedResolve = resolve; });
            const getAttributeAsync = element.getAttributeAsync.bind(element);
            element.getAttributeAsync = async name => {
                if (name === 'array' && ++arrayReads === 2) { blockedResolve(); await gate; }
                return getAttributeAsync(name);
            };
            element.addEventListener('editor-error', () => errors++);
            const update = element.editor.updateText({ start: 4, length: 0, value: 'X' });
            await blocked;
            await CoCreate.editor.initElement(element, { force: true });
            const afterReplacement = element.editor.getSource();
            release();
            await update;
            await new Promise(resolve => setTimeout(resolve, 30));
            return { afterReplacement, afterOldJob: element.editor.getSource(), errors };
        });
        assert.equal(result.afterReplacement, 'seedX');
        assert.equal(result.afterOldJob, 'seedX');
        assert.equal(result.errors, 0);
    });
});
