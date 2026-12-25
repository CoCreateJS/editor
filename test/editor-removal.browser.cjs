const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowser } = require('./helpers/browser.cjs');

let fixture;
before(async () => { fixture = await startBrowser({ bundle: true }); });
after(async () => { await fixture?.close(); });

test('permanent direct and ancestor removal destroys collaborative editors and allows reinsertion', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            CoCreate.socket = { frameId: 'local', listen() {} };
            const settle = () => new Promise(resolve => setTimeout(resolve, 40));
            const overlays = root => root.querySelectorAll('[data-editor-cursors]').length;
            const make = async (parent, name, collaborative = true) => {
                const element = document.createElement('div');
                element.setAttribute('editor', 'text');
                if (collaborative) {
                    element.setAttribute('collaboration', 'true');
                    element.setAttribute('read', 'false');
                    element.setAttribute('array', `remove-${name}`);
                    element.setAttribute('object', 'doc');
                    element.setAttribute('key', 'body');
                }
                element.contentEditable = 'true';
                element.value = name;
                parent.append(element);
                await CoCreate.editor.initElement(element);
                return element;
            };
            const healthy = await make(document.body, 'healthy');
            const direct = await make(document.body, 'direct');
            const beforeDirectRemoval = overlays(document);
            direct.remove();
            await settle();
            const directRemoved = { overlays: overlays(document), initialized: direct.editor.initialized };
            document.body.append(direct);
            await settle();
            const reinserted = { overlays: overlays(document), initialized: direct.editor.initialized };

            const parent = document.createElement('section');
            document.body.append(parent);
            const first = await make(parent, 'ancestor-one');
            const second = await make(parent, 'ancestor-two');
            const beforeAncestorRemoval = overlays(document);
            parent.remove();
            await settle();
            const ancestorRemoved = {
                overlays: overlays(document),
                firstInitialized: first.editor.initialized,
                secondInitialized: second.editor.initialized
            };

            const plain = await make(document.body, 'plain', false);
            const beforePlainRemoval = overlays(document);
            plain.remove();
            await settle();
            const plainStillInitialized = plain.editor.initialized;
            return {
                beforeDirectRemoval, directRemoved, reinserted,
                beforeAncestorRemoval, ancestorRemoved, beforePlainRemoval,
                plainStillInitialized,
                healthyInitialized: healthy.editor.initialized,
                finalOverlays: overlays(document)
            };
        });
        assert.equal(result.beforeDirectRemoval, 2);
        assert.deepEqual(result.directRemoved, { overlays: 1, initialized: false });
        assert.deepEqual(result.reinserted, { overlays: 2, initialized: true });
        assert.equal(result.beforeAncestorRemoval, 4);
        assert.deepEqual(result.ancestorRemoved, { overlays: 2, firstInitialized: false, secondInitialized: false });
        assert.equal(result.beforePlainRemoval, 2);
        assert.equal(result.plainStillInitialized, true, 'noncollaborative removal keeps its existing lifecycle');
        assert.equal(result.healthyInitialized, true, 'unaffected collaborative editor remains active');
        assert.equal(result.finalOverlays, 2);
    });
});

test('reparenting preserves one active cursor attachment; explicit destruction and repeated removal are safe', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            CoCreate.socket = { frameId: 'local', listen() {} };
            const settle = () => new Promise(resolve => setTimeout(resolve, 40));
            const make = async parent => {
                const element = document.createElement('div');
                element.setAttribute('editor', 'text'); element.setAttribute('collaboration', 'true');
                element.setAttribute('read', 'false'); element.setAttribute('array', 'move-editor');
                element.setAttribute('object', 'doc'); element.setAttribute('key', 'body');
                element.contentEditable = 'true'; element.value = 'move'; parent.append(element);
                await CoCreate.editor.initElement(element);
                return element;
            };
            const from = document.createElement('section'), to = document.createElement('section');
            document.body.append(from, to);
            const element = await make(from);
            const count = () => document.querySelectorAll('[data-editor-cursors]').length;
            const initial = count();
            to.append(element);
            await settle();
            await CoCreate.editor.initElement(element);
            const moved = { overlays: count(), initialized: element.editor.initialized };
            await CoCreate.editor.destroyEditor(element);
            const destroyed = count();
            element.remove();
            await settle();
            const removedAfterDestroy = count();
            return { initial, moved, destroyed, removedAfterDestroy };
        });
        assert.equal(result.initial, 1);
        assert.deepEqual(result.moved, { overlays: 1, initialized: true });
        assert.equal(result.destroyed, 0);
        assert.equal(result.removedAfterDestroy, 0);
    });
});

test('iframe host removal destroys the attachment while a cursor refresh is queued', async () => {
    await fixture.run(async page => {
        const result = await page.evaluate(async () => {
            CoCreate.socket = { frameId: 'local', listen() {} };
            const settle = () => new Promise(resolve => setTimeout(resolve, 40));
            const frame = document.createElement('iframe'); document.body.append(frame);
            frame.setAttribute('editor', 'text'); frame.setAttribute('collaboration', 'true');
            frame.setAttribute('read', 'false'); frame.setAttribute('array', 'frame-removal');
            frame.setAttribute('object', 'doc'); frame.setAttribute('key', 'body');
            frame.value = 'inside frame';
            await CoCreate.editor.initElement(frame);
            const initial = document.querySelectorAll('[data-editor-cursors]').length;
            await settle();

            // A cursor refresh is queued before the host is removed.
            const nativeRequest = window.requestAnimationFrame;
            let refreshQueued = false;
            window.requestAnimationFrame = callback => {
                refreshQueued = true;
                return nativeRequest.call(window, callback);
            };
            frame.dispatchEvent(new Event('input', { bubbles: true }));
            window.requestAnimationFrame = nativeRequest;
            frame.remove();
            await settle();
            return {
                initial,
                refreshQueued,
                overlaysAfterRemoval: document.querySelectorAll('[data-editor-cursors]').length,
                initialized: frame.editor.initialized,
                detachedRefreshDoesNotRestoreOverlay: document.querySelectorAll('[data-editor-cursors]').length === 0
            };
        });
        assert.equal(result.initial, 1);
        assert.equal(result.refreshQueued, true);
        assert.equal(result.overlaysAfterRemoval, 0);
        assert.equal(result.initialized, false);
        assert.equal(result.detachedRefreshDoesNotRestoreOverlay, true);
    });
});
