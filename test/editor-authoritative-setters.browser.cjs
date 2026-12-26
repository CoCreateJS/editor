const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
let textChange;
before(async () => {
    ({ textChange } = await import('../src/textChange.js'));
    fixture = await startBrowser({ bundle: true });
});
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

test('concurrent same-field setters construct changed ranges from authoritative reads and converge', async () => {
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
                const nativeSetValue = element.setValue.bind(element);
                let lastRead;
                let requested;
                element.editor.getText = async (...args) => {
                    const value = await nativeGetText(...args);
                    lastRead = value;
                    reads.push({ editor: name, value });
                    return value;
                };
                element.setValue = async value => {
                    requested = String(value);
                    return nativeSetValue(value);
                };
                element.editor.updateText = async data => {
                    submissions.push({ editor: name, basis: lastRead, start: data.start,
                        length: data.length, value: data.value, requested });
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
        assert.ok(result.submissions.length <= 2,
            'each initialized setter submits at most one collaborative operation');
        for (const name of ['first', 'second'])
            assert.ok(result.submissions.filter(({ editor }) => editor === name).length <= 1,
                `${name} does not submit a corrective collaborative operation`);
        for (const submission of result.submissions) {
            assert.equal(typeof submission.basis, 'string', 'each collaborative submission has an authoritative source read');
            assert.deepEqual({ start: submission.start, length: submission.length, value: submission.value },
                textChange(submission.basis, submission.requested),
                'the single changed range is derived from the authoritative source read');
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
            const standaloneOperations = [];
            const updateStandalone = standalone.editor.updateText.bind(standalone.editor);
            standalone.editor.updateText = change => {
                standaloneOperations.push({ start: change.start, length: change.length, value: change.value });
                return updateStandalone(change);
            };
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
                standalone: standalone.editor.getSource(), standaloneOperations,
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
        assert.deepEqual(result.standaloneOperations,
            [{ start: 0, length: 'standalone'.length, value: 'standalone-updated' }]);
        assert.equal(result.initialized, 'initialized-value');
        assert.equal(result.initializedText, 'initialized-value');
    });
});

test('collaborative setters submit the existing single changed-range calculation', async () => {
    const cases = [
        { name: 'beginning insertion', before: 'abcdef', after: 'Xabcdef' },
        { name: 'middle insertion', before: 'Xabcdef', after: 'XabcYdef' },
        { name: 'end insertion', before: 'XabcYdef', after: 'XabcYdefZ' },
        { name: 'beginning deletion', before: 'XabcYdefZ', after: 'abcYdefZ' },
        { name: 'middle deletion', before: 'abcYdefZ', after: 'abcdefZ' },
        { name: 'end deletion', before: 'abcdefZ', after: 'abcdef' },
        { name: 'single character replacement', before: 'abcdef', after: 'abcXef' },
        { name: 'separated changes remain one contiguous operation', before: 'abcXef', after: 'aXcYef' },
        { name: 'unchanged value', before: 'aXcYef', after: 'aXcYef' },
        { name: 'complete replacement', before: 'abcdef', after: 'uvwxyz' },
        { name: 'empty requested value', before: 'abcdef', after: '' },
        { name: 'empty source', before: '', after: 'X' },
        { name: 'surrogate pair replacement', before: 'A😀B', after: 'A😁B' },
        { name: 'CRLF to LF', before: 'line\r\nend', after: 'line\nend' },
        { name: 'multiline source', before: 'one\ntwo', after: 'one\nthree' },
        { name: 'formatted JSON', before: '{\n  "answer": 1\n}', after: '{\n  "answer": 2\n}' },
        { name: 'Markdown source', mode: 'markdown', before: '## Alpha\ntext', after: '## Beta\ntext' },
        { name: 'DOM serialized source', mode: 'dom', before: '<p>one</p>', after: '<p>two</p>' }
    ];
    await fixture.run(async page => {
        const actual = await page.evaluate(async cases => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl077-client', frameId: 'cl077-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const accepted = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.operation?.id) accepted.push({ array: event.detail.array,
                    operation: event.detail.operation });
            });
            const result = [];
            for (let index = 0; index < cases.length; index++) {
                const scenario = cases[index], array = `cl077-range-${index}`;
                const element = document.createElement('div');
                for (const [key, value] of Object.entries({ editor: scenario.mode || 'text', collaboration: 'true', array,
                    object: 'record', key: 'body', value: scenario.before, read: 'false', realtime: 'false',
                    save: 'false', crud: 'false' })) element.setAttribute(key, value);
                element.contentEditable = 'true';
                await CoCreate.editor.initElement(element);
                const start = accepted.length;
                await element.setValue(scenario.after);
                const operations = accepted.slice(start).filter(entry => entry.array === array)
                    .map(({ operation }) => ({ start: operation.start, length: operation.length,
                        value: operation.value, id: operation.id, targets: operation.targets || [],
                        removedValue: operation.removedValue || '' }));
                result.push({ ...scenario, operations,
                    authoritative: await element.editor.getText(), rendered: element.editor.getSource() });
            }
            return result;
        }, cases);

        for (let index = 0; index < cases.length; index++) {
            const scenario = cases[index], expected = textChange(scenario.before, scenario.after);
            const operations = actual[index].operations;
            assert.equal(actual[index].authoritative, scenario.after, scenario.name);
            assert.equal(actual[index].rendered, scenario.after, scenario.name);
            assert.equal(operations.length, scenario.before === scenario.after ? 0 : 1, scenario.name);
            if (operations.length) assert.deepEqual({ start: operations[0].start,
                length: operations[0].length, value: operations[0].value }, expected, scenario.name);
        }
    });
});

test('changed-range operations preserve identities outside their deletion targets', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl077-client', frameId: 'cl077-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'cl077-identities', object: 'record', key: 'body', value: '', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true';
            await CoCreate.editor.initElement(element);
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl077-identities' && event.detail.operation)
                    operations.push(event.detail.operation);
            });
            const apply = async value => {
                const before = await element.editor.getText();
                const idsBefore = identities;
                await element.setValue(value);
                const operation = operations.at(-1);
                const identitiesDeleted = operation.targets || [];
                const identitiesInserted = Array.from({ length: operation.value.length }, (_, index) =>
                    `${operation.id}:${index}`);
                const fullSourceOperation = { ...operation, start: 0, length: before.length, value,
                    targets: [...idsBefore], removedValue: before, left: null, right: null,
                    previousCharacter: '', nextCharacter: '', type: value ? 'insert' : 'delete' };
                identities = [...idsBefore.slice(0, operation.start), ...identitiesInserted,
                    ...idsBefore.slice(operation.start + operation.length)];
                return { before, after: value, operation, idsBefore, identitiesDeleted,
                    identitiesInserted, idsAfter: identities,
                    payloadBytes: new TextEncoder().encode(JSON.stringify(operation)).length,
                    fullSourcePayloadBytes: new TextEncoder().encode(JSON.stringify(fullSourceOperation)).length };
            };
            let identities = [];
            const initial = await apply('abcdefgh');
            identities = Array.from({ length: initial.operation.value.length }, (_, index) =>
                `${initial.operation.id}:${index}`);
            const insertion = await apply('abcdXefgh');
            const insertedIdentity = insertion.identitiesInserted[0];
            const deletion = await apply('abcdXfgh');
            const replacement = await apply('abcdQfgh');
            return { initial: { start: initial.operation.start, length: initial.operation.length,
                inserted: initial.identitiesInserted.length },
                insertion: { start: insertion.operation.start, length: insertion.operation.length,
                    targets: insertion.identitiesDeleted, inserted: insertion.identitiesInserted,
                    preserved: insertion.idsAfter.filter(id => insertion.idsBefore.includes(id)).length,
                    payloadBytes: insertion.payloadBytes, fullSourcePayloadBytes: insertion.fullSourcePayloadBytes },
                deletion: { start: deletion.operation.start, length: deletion.operation.length,
                    targets: deletion.identitiesDeleted, expectedTarget: insertion.idsAfter[5],
                    inserted: deletion.identitiesInserted.length, payloadBytes: deletion.payloadBytes,
                    fullSourcePayloadBytes: deletion.fullSourcePayloadBytes },
                replacement: { start: replacement.operation.start, length: replacement.operation.length,
                    targets: replacement.identitiesDeleted, expectedTarget: insertedIdentity,
                    inserted: replacement.identitiesInserted.length,
                    preserved: replacement.idsAfter.filter(id => replacement.idsBefore.includes(id)).length,
                    payloadBytes: replacement.payloadBytes, fullSourcePayloadBytes: replacement.fullSourcePayloadBytes },
                final: await element.editor.getText(), accepted: operations.length };
        });
        assert.deepEqual(result.initial, { start: 0, length: 0, inserted: 8 });
        assert.equal(result.insertion.start, 4);
        assert.equal(result.insertion.length, 0);
        assert.deepEqual(result.insertion.targets, []);
        assert.equal(result.insertion.preserved, 8);
        assert.ok(result.insertion.payloadBytes < result.insertion.fullSourcePayloadBytes);
        assert.equal(result.insertion.inserted.length, 1);
        assert.equal(result.deletion.start, 5);
        assert.equal(result.deletion.length, 1);
        assert.deepEqual(result.deletion.targets, [result.deletion.expectedTarget]);
        assert.equal(result.deletion.inserted, 0);
        assert.ok(result.deletion.payloadBytes < result.deletion.fullSourcePayloadBytes);
        assert.equal(result.replacement.start, 4);
        assert.equal(result.replacement.length, 1);
        assert.deepEqual(result.replacement.targets, [result.replacement.expectedTarget]);
        assert.equal(result.replacement.inserted, 1);
        assert.equal(result.replacement.preserved, 7);
        assert.ok(result.replacement.payloadBytes < result.replacement.fullSourcePayloadBytes);
        assert.equal(result.final, 'abcdQfgh');
        assert.equal(result.accepted, 4);
    });
});

test('changed-range insertion, deletion, and replacement remain one-operation undo/redo units', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl077-client', frameId: 'cl077-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'cl077-history', object: 'record', key: 'body', value: 'abcdef', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true';
            document.body.append(element);
            await CoCreate.editor.initElement(element);
            element.focus();
            await CoCreate.editor.setSelection(element, { start: 6, end: 6 });
            await element.editor.updateText({ start: 6, length: 0, value: 'R',
                clientId: 'remote-client', frameId: 'remote-frame' });
            const remoteDeadline = Date.now() + 1000;
            while (Date.now() < remoteDeadline && element.editor.getSource() !== 'abcdefR')
                await new Promise(resolve => setTimeout(resolve, 5));
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl077-history' && event.detail.operation)
                    operations.push(event.detail.operation);
            });
            const waitFor = async source => {
                const deadline = Date.now() + 1000;
                while (Date.now() < deadline &&
                    (await element.editor.getText() !== source || element.editor.getSource() !== source))
                    await new Promise(resolve => setTimeout(resolve, 5));
            };
            const cycles = [];
            for (const [next, previous] of [['abcXdefR', 'abcdefR'], ['abcdefR', 'abcXdefR'],
                ['abcdeYR', 'abcdefR']]) {
                const start = operations.length;
                await element.setValue(next);
                await waitFor(next);
                const submitted = operations.slice(start);
                await element.editor.endRun();
                await element.editor.undoText();
                await waitFor(previous);
                const undone = await element.editor.getText();
                await element.editor.redoText();
                await waitFor(next);
                cycles.push({ submitted: submitted.map(({ start, length, value }) => ({ start, length, value })),
                    undone, redone: await element.editor.getText() });
            }
            await element.editor.endRun();
            const sequentialStart = operations.length;
            await element.setValue('abcdeYZR');
            await waitFor('abcdeYZR');
            const firstSequential = operations.slice(sequentialStart)
                .map(({ start, length, value }) => ({ start, length, value }));
            await element.editor.endRun();
            const secondStart = operations.length;
            await element.setValue('abcdeYZ!R');
            await waitFor('abcdeYZ!R');
            const secondSequential = operations.slice(secondStart)
                .map(({ start, length, value }) => ({ start, length, value }));
            await element.editor.endRun();
            await element.editor.undoText();
            await waitFor('abcdeYZR');
            const sequentialUndone = await element.editor.getText();
            await element.editor.redoText();
            await waitFor('abcdeYZ!R');
            const sequentialRedone = await element.editor.getText();
            const nativeSelection = document.getSelection();
            const offset = (node, position) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                range.setEnd(node, position);
                return range.toString().length;
            };
            return { cycles, sequential: { first: firstSequential, second: secondSequential,
                undone: sequentialUndone, redone: sequentialRedone },
                focused: document.activeElement === element,
                selection: nativeSelection?.rangeCount ? {
                    anchor: offset(nativeSelection.anchorNode, nativeSelection.anchorOffset),
                    head: offset(nativeSelection.focusNode, nativeSelection.focusOffset)
                } : null, final: await element.editor.getText() };
        });
        assert.deepEqual(result.cycles, [
            { submitted: [{ start: 3, length: 0, value: 'X' }], undone: 'abcdefR', redone: 'abcXdefR' },
            { submitted: [{ start: 3, length: 1, value: '' }], undone: 'abcXdefR', redone: 'abcdefR' },
            { submitted: [{ start: 5, length: 1, value: 'Y' }], undone: 'abcdefR', redone: 'abcdeYR' }
        ]);
        assert.deepEqual(result.sequential, {
            first: [{ start: 6, length: 0, value: 'Z' }],
            second: [{ start: 7, length: 0, value: '!' }],
            undone: 'abcdeYZR', redone: 'abcdeYZ!R'
        });
        assert.equal(result.focused, true);
        assert.deepEqual(result.selection, { anchor: 9, head: 9 });
        assert.equal(result.final, 'abcdeYZ!R');
    });
});

test('changed-range edits preserve anchored remote selections and local focus', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            let selectionHandler;
            window.CoCreate.socket = { clientId: 'cl077-client', frameId: 'cl077-frame', send() {},
                listen(name, callback) { if (name === 'crdt') selectionHandler = callback; } };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const element = document.createElement('div');
            for (const [key, value] of Object.entries({ editor: 'text', collaboration: 'true',
                array: 'cl077-selection', object: 'record', key: 'body', value: 'abcdef', read: 'false',
                realtime: 'false', save: 'false', crud: 'false' })) element.setAttribute(key, value);
            element.contentEditable = 'true'; document.body.append(element);
            await CoCreate.editor.initElement(element);
            element.focus();
            await CoCreate.editor.setSelection(element, { start: 6, end: 6 });
            const nativeSelection = document.getSelection();
            const localBefore = { anchorNode: nativeSelection.anchorNode, anchorOffset: nativeSelection.anchorOffset,
                focusNode: nativeSelection.focusNode, focusOffset: nativeSelection.focusOffset };
            const sendSelection = (clientId, clock, anchor, head) => selectionHandler({ socketId: `socket-${clientId}`,
                data: { type: 'selection', array: 'cl077-selection', object: 'record', key: 'body',
                    clientId, frameId: `frame-${clientId}`, selectionClock: clock, selection: { anchor, head },
                    presence: { userName: clientId, color: '#258' } } });
            sendSelection('before', 1, 1, 1);
            sendSelection('after', 1, 6, 6);
            sendSelection('intersect', 1, 2, 4);
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl077-selection' && event.detail.operation)
                    operations.push(event.detail.operation);
            });
            await element.setValue('abcXdef');
            const anchoredSelections = await element.editor.getSelections();
            const nativeRects = Range.prototype.getClientRects;
            let geometryCalls = 0;
            Range.prototype.getClientRects = function (...args) {
                geometryCalls++;
                return nativeRects.apply(this, args);
            };
            for (const entry of anchoredSelections) selectionHandler({ socketId: `socket-${entry.clientId}`,
                data: { type: 'selection', array: 'cl077-selection', object: 'record', key: 'body',
                    clientId: entry.clientId, frameId: entry.frameId, selectionClock: 2,
                    selection: entry.selection, presence: { userName: entry.clientId, color: '#259' } } });
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            Range.prototype.getClientRects = nativeRects;
            const selections = await element.editor.getSelections();
            const localAfter = document.getSelection();
            return { selections: selections.map(({ clientId, resolved }) => ({ clientId, resolved }))
                .sort((first, second) => first.clientId.localeCompare(second.clientId)),
                operation: operations.map(({ start, length, value }) => ({ start, length, value })),
                geometryCalls,
                focusPreserved: document.activeElement === element,
                selection: { anchor: localAfter.anchorOffset, head: localAfter.focusOffset,
                    sameNode: localAfter.anchorNode === localBefore.anchorNode &&
                        localAfter.focusNode === localBefore.focusNode },
                source: element.editor.getSource(), text: await element.editor.getText() };
        });
        assert.deepEqual(result.operation, [{ start: 3, length: 0, value: 'X' }]);
        assert.deepEqual(result.selections, [
            { clientId: 'after', resolved: { anchor: 7, head: 7, start: 7, end: 7 } },
            { clientId: 'before', resolved: { anchor: 1, head: 1, start: 1, end: 1 } },
            { clientId: 'intersect', resolved: { anchor: 2, head: 5, start: 2, end: 5 } }
        ]);
        assert.equal(result.focusPreserved, true);
        assert.deepEqual(result.selection, { anchor: 7, head: 7, sameNode: true });
        assert.ok(result.geometryCalls > 0, 'cursor geometry resolves the preserved anchored selections');
        assert.equal(result.source, 'abcXdef');
        assert.equal(result.text, 'abcXdef');
    });
});

test('direct iframe Editors submit changed ranges through their parent-owned binding', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            window.CoCreate ||= {};
            window.CoCreate.socket = { clientId: 'cl077-client', frameId: 'cl077-frame', listen() {}, send() {} };
            window.CoCreate.db = { async execute() { return { object: [] }; } };
            const frame = document.createElement('iframe');
            for (const [key, value] of Object.entries({ editor: 'dom', collaboration: 'true',
                array: 'cl077-iframe', object: 'record', key: 'body', read: 'false', realtime: 'false',
                save: 'false', crud: 'false' })) frame.setAttribute(key, value);
            frame.srcdoc = '<p>one</p>';
            const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
            document.body.append(frame);
            await loaded;
            await CoCreate.editor.initElement(frame);
            const operations = [];
            window.addEventListener('cocreate-crdt-update', event => {
                if (event.detail.array === 'cl077-iframe' && event.detail.operation)
                    operations.push(event.detail.operation);
            });
            await frame.setValue('<p>two</p>');
            return { source: frame.editor.getSource(), text: await frame.editor.getText(),
                rendered: frame.contentDocument.body.innerHTML.replace(/<br data-cocreate-dom-break="[^"]+">/g, ''),
                iframeRuntime: typeof frame.contentWindow.CoCreate,
                operations: operations.map(({ start, length, value }) => ({ start, length, value })) };
        });
        assert.deepEqual(result, { source: '<p>two</p>', text: '<p>two</p>', rendered: '<p>two</p>',
            iframeRuntime: 'undefined', operations: [{ start: 3, length: 3, value: 'two' }] });
    });
});
