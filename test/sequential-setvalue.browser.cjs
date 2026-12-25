const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

test('sequential DOM setValue calls skip their programmatic input events without losing source or selection', async () => {
    const fixture = await startBrowser({ bundle: true });
    try {
        await fixture.run(async page => {
            const initial = Array.from({ length: 124 }, (_, index) =>
                `<p data-i="${index}" title="2024-01-01">paragraph a number ${index + 1} words.</p>`).join('');
            const result = await page.evaluate(async initial => {
                window.CoCreate ||= {};
                window.CoCreate.socket = { clientId: 'sequential-setvalue', frameId: 'sequential-setvalue', listen() {}, send() {} };
                window.CoCreate.db = { async execute() { return { object: [] }; } };

                const host = document.createElement('div');
                host.contentEditable = 'true';
                for (const [name, value] of Object.entries({
                    editor: 'dom', collaboration: 'true', array: 'cl02-6-2', object: 'sequential-dom-setvalue',
                    key: 'content', read: 'false', realtime: 'false', crud: 'false', save: 'false', value: initial
                })) host.setAttribute(name, value);
                document.body.append(host);

                const operations = [];
                const events = { input: [], change: [] };
                window.addEventListener('cocreate-crdt-update', event => operations.push(event.detail));
                for (const type of Object.keys(events))
                    host.addEventListener(type, event => events[type].push({ skip: event.detail?.skip, value: event.detail?.value }));

                await CoCreate.editor.initElement(host);
                const initialOperationCount = operations.length;
                const placeCaretAtSourceEnd = () => {
                    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
                    let last;
                    while (walker.nextNode()) last = walker.currentNode;
                    const range = document.createRange();
                    range.setStart(last, last.length);
                    range.collapse(true);
                    const selection = document.getSelection();
                    selection.removeAllRanges();
                    selection.addRange(range);
                    host.focus();
                };
                const selectionAtParagraphEnd = () => {
                    const selection = document.getSelection();
                    const node = selection?.anchorNode;
                    return !!node && host.querySelector('p:last-of-type')?.contains(node) &&
                        selection.anchorOffset === (node.nodeType === Node.TEXT_NODE ? node.length : node.childNodes.length);
                };

                placeCaretAtSourceEnd();
                const appended = initial.replace(/<\/p>$/, 'x</p>');
                await host.setValue(appended);
                const appendSelectionRestored = selectionAtParagraphEnd();
                const afterAppend = {
                    requested: appended,
                    editor: host.editor.getSource(),
                    crdt: await host.editor.getText(),
                    accepted: operations.length - initialOperationCount,
                    selectionAtEnd: appendSelectionRestored
                };

                const replacement = initial.replace('paragraph a', 'paragraph Y');
                await host.setValue(replacement);
                const replacementSelectionRestored = selectionAtParagraphEnd();
                const afterReplacement = {
                    requested: replacement,
                    editor: host.editor.getSource(),
                    crdt: await host.editor.getText(),
                    accepted: operations.length - initialOperationCount - afterAppend.accepted,
                    paragraphs: host.querySelectorAll('p').length,
                    closingTags: (host.editor.getSource().match(/<\/p>/g) || []).length,
                    selectionAtEnd: replacementSelectionRestored
                };
                const beforeUnchanged = operations.length;
                await host.setValue(replacement);
                const unchanged = {
                    editor: host.editor.getSource(),
                    crdt: await host.editor.getText(),
                    accepted: operations.length - beforeUnchanged,
                    selectionAtEnd: selectionAtParagraphEnd()
                };

                return {
                    afterAppend,
                    afterReplacement,
                    unchanged,
                    inputEvents: events.input,
                    changeEvents: events.change,
                    operations: operations.map(({ start, length, value }) => ({ start, length, valueLength: value?.length }))
                };
            }, initial);

            assert.ok(result.afterAppend.editor === result.afterAppend.requested, 'append Editor source must match the requested source');
            assert.ok(result.afterAppend.crdt === result.afterAppend.requested, 'append CRDT text must match the requested source');
            assert.equal(result.afterAppend.accepted, 1);
            assert.equal(result.afterAppend.selectionAtEnd, true);
            assert.ok(result.afterReplacement.editor === result.afterReplacement.requested,
                'replacement Editor source must match the requested source');
            assert.ok(result.afterReplacement.crdt === result.afterReplacement.requested,
                'replacement CRDT text must match the requested source');
            assert.equal(result.afterReplacement.accepted, 1);
            assert.equal(result.afterReplacement.paragraphs, 124);
            assert.equal(result.afterReplacement.closingTags, 124);
            assert.equal(result.afterReplacement.selectionAtEnd, true);
            assert.equal(result.unchanged.accepted, 0);
            assert.equal(result.unchanged.editor, result.afterReplacement.requested);
            assert.equal(result.unchanged.crdt, result.afterReplacement.requested);
            assert.equal(result.unchanged.selectionAtEnd, true);
            assert.deepEqual(result.inputEvents.map(event => event.skip), [true, true, true]);
            assert.deepEqual(result.changeEvents.map(event => event.skip), [true, true, true]);

            await page.keyboard.type('!');
            const keyboardExpected = result.afterReplacement.requested.replace(/<\/p>$/, '!</p>');
            await page.waitForFunction(expected => document.querySelector('[editor="dom"]').editor.getSource() === expected,
                keyboardExpected);
            assert.deepEqual(await page.evaluate(async () => {
                const host = document.querySelector('[editor="dom"]');
                return { source: host.editor.getSource(), crdt: await host.editor.getText() };
            }), { source: keyboardExpected, crdt: keyboardExpected });
        });
    } finally {
        await fixture.close();
    }
});
