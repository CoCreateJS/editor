const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

test('setValue replaces the authoritative text while remote reconciliation is pending', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl076-client', frameId: 'cl076-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = () => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                    array: 'cl076-pending', object: 'record', key: 'body', value: 'seed', read: 'false',
                    realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true'; document.body.append(element); return element;
            };
            const first = make(), second = make();
            await Promise.all([CoCreate.editor.initElement(first), CoCreate.editor.initElement(second)]);
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const getAttribute = first.getAttributeAsync.bind(first);
            let arrayReads = 0;
            first.getAttributeAsync = async name => {
                if (name === 'array' && ++arrayReads === 1) await gate;
                return getAttribute(name);
            };
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl076-pending') operations.push({ start: event.detail.start,
                    length: event.detail.length, value: event.detail.value, string: event.detail.string,
                    clientId: event.detail.clientId });
            });
            await second.editor.updateText({ start: 4, length: 0, value: 'R',
                clientId: 'remote-client', frameId: 'remote-frame' });
            await new Promise(resolve => setTimeout(resolve, 30));
            const atSubmission = { rendered: first.editor.getSource(), authoritative: await second.editor.getText() };
            let setterStatus = 'pending';
            const setter = first.setValue('target').then(() => { setterStatus = 'fulfilled'; }, error => {
                setterStatus = `rejected: ${error.message}`;
            });
            await new Promise(resolve => setTimeout(resolve, 60));
            const whileHeld = { setterStatus, rendered: first.editor.getSource(),
                authoritative: await second.editor.getText() };
            release();
            await setter;
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline &&
                (first.editor.getSource() !== 'target' || second.editor.getSource() !== 'target'))
                await new Promise(resolve => setTimeout(resolve, 5));
            return { atSubmission, whileHeld, setterStatus,
                final: { first: first.editor.getSource(), second: second.editor.getSource(),
                    authoritative: await second.editor.getText() }, operations };
        });
        assert.deepEqual(result.atSubmission, { rendered: 'seed', authoritative: 'seedR' });
        assert.equal(result.whileHeld.setterStatus, 'pending');
        assert.deepEqual(result.whileHeld.authoritative, 'target');
        assert.equal(result.setterStatus, 'fulfilled');
        assert.deepEqual(result.final, { first: 'target', second: 'target', authoritative: 'target' });
        assert.deepEqual(result.operations.map(({ string }) => string), ['seedR', 'target']);
        assert.deepEqual(result.operations.filter(({ clientId }) => clientId === 'cl076-client')
            .map(({ start, length, value }) => ({ start, length, value })),
        [{ start: 0, length: 5, value: 'target' }]);
    });
});

test('an authoritative-equal setter does not submit while its Editor is behind', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl076-client', frameId: 'cl076-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = () => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                    array: 'cl076-equal', object: 'record', key: 'body', value: 'seed', read: 'false',
                    realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true'; document.body.append(element); return element;
            };
            const first = make(), second = make();
            await Promise.all([CoCreate.editor.initElement(first), CoCreate.editor.initElement(second)]);
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const getAttribute = first.getAttributeAsync.bind(first);
            let arrayReads = 0;
            first.getAttributeAsync = async name => {
                if (name === 'array' && ++arrayReads === 1) await gate;
                return getAttribute(name);
            };
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl076-equal') operations.push({ value: event.detail.value,
                    string: event.detail.string, clientId: event.detail.clientId });
            });
            await second.editor.updateText({ start: 4, length: 0, value: 'R',
                clientId: 'remote-client', frameId: 'remote-frame' });
            await new Promise(resolve => setTimeout(resolve, 30));
            let setterStatus = 'pending';
            const setter = first.setValue('seedR').then(() => { setterStatus = 'fulfilled'; }, error => {
                setterStatus = `rejected: ${error.message}`;
            });
            await new Promise(resolve => setTimeout(resolve, 60));
            const whileHeld = { setterStatus, rendered: first.editor.getSource(),
                authoritative: await second.editor.getText() };
            release();
            await setter;
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline && first.editor.getSource() !== 'seedR')
                await new Promise(resolve => setTimeout(resolve, 5));
            return { whileHeld, setterStatus, first: first.editor.getSource(),
                authoritative: await second.editor.getText(), operations };
        });
        assert.deepEqual(result.whileHeld, { setterStatus: 'fulfilled', rendered: 'seed', authoritative: 'seedR' });
        assert.equal(result.setterStatus, 'fulfilled');
        assert.equal(result.first, 'seedR');
        assert.equal(result.authoritative, 'seedR');
        assert.deepEqual(result.operations, [{ value: 'R', string: 'seedR', clientId: 'remote-client' }]);
    });
});

test('concurrent same-field setters construct full ranges from authoritative reads and converge', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl076-client', frameId: 'cl076-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = () => {
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                    array: 'cl076-concurrent', object: 'record', key: 'body', value: 'seed', read: 'false',
                    realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true'; document.body.append(element); return element;
            };
            const first = make(), second = make();
            await Promise.all([CoCreate.editor.initElement(first), CoCreate.editor.initElement(second)]);
            const reads = [], submissions = [], operations = [];
            for (const [name, element] of [['first', first], ['second', second]]) {
                const nativeGetText = element.editor.getText.bind(element.editor);
                const nativeUpdateText = element.editor.updateText.bind(element.editor);
                let lastRead;
                element.editor.getText = async (...args) => {
                    const value = await nativeGetText(...args);
                    lastRead = value;
                    reads.push({ editor: name, value });
                    return value;
                };
                element.editor.updateText = async data => {
                    submissions.push({ editor: name, basis: lastRead, start: data.start,
                        length: data.length, value: data.value });
                    return nativeUpdateText(data);
                };
            }
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl076-concurrent') operations.push({ start: event.detail.start,
                    length: event.detail.length, value: event.detail.value, string: event.detail.string,
                    clientId: event.detail.clientId });
            });
            const setters = await Promise.allSettled([first.setValue('alpha'), second.setValue('omega')]);
            const deadline = Date.now() + 2000;
            let authoritative;
            while (Date.now() < deadline) {
                authoritative = await first.editor.getText();
                if (first.editor.getSource() === authoritative && second.editor.getSource() === authoritative) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            return { reads, submissions, operations,
                setters: setters.map(({ status, reason }) => ({ status, reason: reason?.message })),
                authoritative, sources: [first.editor.getSource(), second.editor.getSource()] };
        });
        assert.ok(result.reads.some(({ value }) => value === 'seed'));
        assert.ok(result.submissions.length > 0);
        for (const submission of result.submissions) {
            assert.equal(typeof submission.basis, 'string', 'each collaborative submission has an authoritative source read');
            assert.equal(submission.start, 0);
            assert.equal(submission.length, submission.basis.length,
                'the full replacement range uses the authoritative source length');
        }
        assert.ok(result.operations.length > 0, 'at least one concurrent setter operation is accepted');
        assert.equal(typeof result.authoritative, 'string');
        assert.deepEqual(result.sources, [result.authoritative, result.authoritative]);
    });
});

test('empty, object, primitive, standalone, and initialization-racing values retain setter semantics', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl076-client', frameId: 'cl076-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const make = (field, value, collaborative = true, append = true) => {
                const element = document.createElement('div');
                for (const [key, attribute] of Object.entries({ editor: 'text', value,
                    ...(collaborative ? { collaboration: 'true', array: field, object: 'record', key: 'body',
                        read: 'false', realtime: 'false', save: 'false', crud: 'false' } : {}) }))
                    element.setAttribute(key, attribute);
                element.contentEditable = 'true';
                if (append) document.body.append(element);
                return element;
            };
            const empty = make('cl076-empty', '');
            await CoCreate.editor.initElement(empty);
            const emptyOperations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl076-empty') emptyOperations.push(event.detail);
            });
            await empty.setValue('');
            const emptyCount = emptyOperations.length;
            const objectValue = { answer: 42 };
            const normalizedObject = JSON.stringify(objectValue, null, 2);
            await empty.setValue(objectValue);
            const afterObject = await empty.editor.getText();
            await empty.setValue(7);
            const afterPrimitive = await empty.editor.getText();

            const standalone = make('unused', 'standalone', false);
            await CoCreate.editor.initElement(standalone);
            await standalone.setValue('standalone-updated');

            const racing = make('cl076-init-race', 'seed', true, false);
            let release, reached;
            const gate = new Promise(resolve => { release = resolve; });
            const collaborationRead = new Promise(resolve => { reached = resolve; });
            const getAttribute = racing.getAttributeAsync.bind(racing);
            racing.getAttributeAsync = async name => {
                if (name === 'collaboration') { reached(); await gate; }
                return getAttribute(name);
            };
            const initialization = CoCreate.editor.initElement(racing);
            await collaborationRead;
            const racingSetter = racing.setValue('initialized-value');
            release();
            await Promise.all([initialization, racingSetter]);

            return { emptyCount,
                afterObject, afterPrimitive, normalizedObject, emptySource: empty.editor.getSource(),
                standalone: standalone.editor.getSource(),
                initialized: racing.editor.getSource(), initializedText: await racing.editor.getText(),
                operations: emptyOperations.map(({ start, length, value }) => ({ start, length, value })) };
        });
        assert.equal(result.emptyCount, 0, 'an empty authoritative source equals an empty requested value');
        assert.deepEqual(result.operations, [
            { start: 0, length: 0, value: '{\n  "answer": 42\n}' },
            { start: 0, length: result.normalizedObject.length, value: '7' }
        ]);
        assert.equal(result.afterObject, '{\n  "answer": 42\n}');
        assert.equal(result.afterPrimitive, '7');
        assert.equal(result.emptySource, '7');
        assert.equal(result.standalone, 'standalone-updated');
        assert.equal(result.initialized, 'initialized-value');
        assert.equal(result.initializedText, 'initialized-value');
    });
});
