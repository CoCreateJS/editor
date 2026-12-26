import { createEditorEvents, bindEditorInput } from "./events.js";
import { getSelection } from "./selection.js";
import { updateStoredEditorDetails, getStoredEditorDetails, deleteStoredEditorDetails,
    createDOMEditor, createMarkdownEditor,
    createCodeEditor, storeEditorDetails, loadEditor, updateEditorDetails } from "./editors/index.js";
import { attachElementMethods } from "./editors/utilities/createEditor.js";

function readSource(element, external = true) {
    if (typeof element.editor?.getSource === "function") return element.editor.getSource();
    if (typeof element.value === "string") return element.value;
    if (external && typeof element.getValue === "function") return element.getValue();
    if (element.tagName === "IFRAME")
        return element.contentDocument?.documentElement?.outerHTML || "";
    return element.textContent || "";
}

async function modeFor(element, requested) {
    if (requested) return requested;
    const type = (await element.getAttributeAsync?.("editor"))?.trim().toLowerCase();
    if (["dom", "markdown", "code"].includes(type)) return type;
    return "text";
}

function mapOffset(offset, start, deletedLength, insertedLength) {
    if (offset < start) return offset;
    if (offset >= start + deletedLength) return offset + insertedLength - deletedLength;
    return start + insertedLength;
}

function dispatch(element, type, detail) {
    const EventConstructor = element.ownerDocument?.defaultView?.CustomEvent || globalThis.CustomEvent;
    if (EventConstructor) element.dispatchEvent(new EventConstructor(type, { bubbles: true, detail }));
}

/** Connect source input, selection/diff helpers, and editor-detail updates. */
export function createEditorCore({ updateText, eventTarget = globalThis.window } = {}) {
    const events = createEditorEvents();
    const activeEditors = new Map();
    const pendingConfigurations = new Map();

    async function initEditor(element, options = {}) {
        if (!element || (typeof element !== "object" && typeof element !== "function"))
            throw new TypeError("An editor element is required.");
        attachElementMethods(element);
        const request = {};
        pendingConfigurations.set(element, request);
        let mode, language;
        try {
            mode = await modeFor(element, options.mode);
            if (pendingConfigurations.get(element) !== request) return;
            language = options.language ?? await element.getAttributeAsync?.("language") ?? "text";
            if (pendingConfigurations.get(element) !== request) return;
        } finally {
            if (pendingConfigurations.get(element) === request)
                pendingConfigurations.delete(element);
        }
        const current = activeEditors.get(element);
        if (current && !options.force && current.mode === mode && current.language === language)
            return current.ready;
        current?.input?.disconnect?.();
        const initialSource = options.source ?? readSource(element);
        current?.module?.destroyEditor?.(element);
        if (current?.localUpdateText && element.editor?.updateText === current.localUpdateText)
            delete element.editor.updateText;
        if (mode === "text") deleteStoredEditorDetails(element);
        const modulePromise = loadEditor(mode);
        const state = { element, mode, language, source: null, details: null, input: null, ready: null,
            module: null, pending: [], reconciliation: Promise.resolve() };
        activeEditors.set(element, state);
        state.ready = (async () => {
            const source = String(await initialSource);
            if (activeEditors.get(element) !== state) return;
            state.source = source;
            const detailsPromise = mode === "dom" ? createDOMEditor(source, element)
                : mode === "markdown" ? createMarkdownEditor(source, element)
                    : mode === "code" ? createCodeEditor(source, language, element)
                        : undefined;
            const [module, parsed] = await Promise.all([modulePromise, detailsPromise]);
            if (activeEditors.get(element) !== state) return;
            const details = parsed ? storeEditorDetails(element, parsed) : undefined;
            state.module = module;
            state.details = details;
            if (element.ownerDocument) {
                await module.renderEditor?.(element, source, details,
                    () => activeEditors.get(element) === state);
                if (activeEditors.get(element) !== state) return;
            }
            element.editor ||= {};
            element.editor.element = element;
            if (element.ownerDocument && module.getSource)
                element.editor.getSource = () => module.getSource(element);
            if (typeof element.editor.updateText !== "function") {
                state.localUpdateText = async update => {
                    const start = update?.start;
                    const length = update?.length ?? (update?.end - start);
                    if (!Number.isInteger(start) || !Number.isInteger(length) ||
                        start < 0 || length < 0 || typeof update?.value !== "string")
                        throw new TypeError("Local editor updates require start, length, and a string value.");
                    const previous = state.source;
                    const source = previous.slice(0, start) + update.value + previous.slice(start + length);
                    const result = await receiveUpdate({ ...update, elements: [element], start, length,
                        string: source, local: true });
                    if (activeEditors.get(element) !== state) return result;
                    events.emit("text-update", { element, ...update, string: source });
                    dispatch(element, "editor-source-change", { before: previous, value: source });
                    return result;
                };
                element.editor.updateText = state.localUpdateText;
            }
            const inputDocument = element.editor?.liveNode?.ownerDocument || element.ownerDocument;
            state.input = bindEditorInput(element, {
                readValue: options.readValue || ((event, selection) => element.ownerDocument
                    ? (module.readInputSource?.(element, event, selection) ?? module.getSource?.(element, event, selection)) ?? readSource(element, false)
                    : readSource(element, false)),
                mapSelection: mode === "text" || !!module.getSelection,
                getSelection: event => {
                    const selection = module.getSelection?.(element, event?.getTargetRanges?.()[0]);
                    if (mode === "dom") return selection.then(value => value ?? getSelection(element));
                    return selection ?? getSelection(element);
                },
                clearSelection: () => module.clearSelection?.(element),
                beforeInput: (event, selection) => module.beforeInput?.(element, event, selection),
                keyDown: (event, selection) => module.keyDown?.(element, event, selection),
                onUpdate: async change => {
                    const submit = options.updateText || updateText || element.editor?.updateText;
                    if (typeof submit !== "function") {
                        const previous = state.source;
                        const source = previous.slice(0, change.start) + change.value +
                            previous.slice(change.start + change.length);
                        const result = await receiveUpdate({ elements: [element], ...change, string: source, local: true });
                        if (activeEditors.get(element) !== state) return result;
                        events.emit("text-update", { element, ...change, string: source });
                        dispatch(element, "editor-source-change", { before: previous, value: source });
                        return result;
                    }
                    const pending = module.getSelection && { ...change, selection: await module.getSelection(element) };
                    if (activeEditors.get(element) !== state) return;
                    if (pending) state.pending.push(pending);
                    try {
                        return Promise.resolve(submit({ element, start: change.start, length: change.length, value: change.value }))
                            .catch(error => {
                                const index = state.pending.indexOf(pending);
                                if (index >= 0) state.pending.splice(index, 1);
                                throw error;
                            });
                    } catch (error) {
                        const index = state.pending.indexOf(pending);
                        if (index >= 0) state.pending.splice(index, 1);
                        throw error;
                    }
                },
                onSelection: async selection => {
                    if (selection && module.setSelection &&
                        !inputDocument?.getSelection()?.rangeCount)
                        await module.setSelection(element, selection);
                    if (activeEditors.get(element) !== state) return;
                    events.emit("selection-change", { element, selection });
                    if (selection && element.editor?.updateSelection &&
                        (Number.isInteger(selection.anchor ?? selection.start)) &&
                        (Number.isInteger(selection.head ?? selection.end))) {
                        Promise.resolve(element.editor.updateSelection({ selection: {
                            anchor: selection.anchor ?? selection.start,
                            head: selection.head ?? selection.end
                        } })).catch(error => dispatch(element, "editor-error", { error }));
                    }
                }
            });
            state.input.setValue(source);
            events.emit("editor-init", { element, mode, language, details });
            return details;
        })().catch(error => {
            if (activeEditors.get(element) === state) activeEditors.delete(element);
            throw error;
        });
        return state.ready;
    }

    async function receiveUpdate(update) {
        return reconcileUpdate(update);
    }

    async function reconcileUpdate(update, onEditorError) {
        if (!update || typeof update !== "object")
            throw new TypeError("A CRDT update object is required.");
        const explicit = update.elements ? [...update.elements] : [];
        const explicitTargets = explicit.length > 0;
        const targets = explicitTargets
            ? explicit.map(element => [element, activeEditors.get(element)])
            : [...activeEditors];
        // Reserve each Editor's dispatch slot before any field lookup or mode work can await.
        const reconciliations = targets.map(([element, state]) => {
            if (!state) return Promise.resolve([]);
            const reconcile = async () => {
                if (activeEditors.get(element) !== state) return [];
                if (!explicitTargets &&
                    ((update.array && await element.getAttributeAsync?.("array") !== update.array) ||
                        (update.object && await element.getAttributeAsync?.("object") !== update.object) ||
                        (update.key && await element.getAttributeAsync?.("key") !== update.key) ||
                        activeEditors.get(element) !== state)) return [];
                if (!state.module || (state.mode !== "text" && !getStoredEditorDetails(element))) return [];
                const pending = state.pending[0];
                const echo = pending && pending.start === update.start && pending.value === update.value &&
                    pending.length === (update.length ?? update.end - update.start) ? state.pending.shift() : null;
                const selection = echo?.selection || await state.module.getSelection?.(element);
                if (activeEditors.get(element) !== state) return [];
                let result;
                if (state.mode === "text") result = await state.module.updateEditor(element, update, state.source);
                else {
                    result = await updateStoredEditorDetails(element,
                        update.local || echo ? { ...update, local: true } : update,
                        () => activeEditors.get(element) === state);
                }
                if (activeEditors.get(element) !== state) return [];
                state.source = result.source;
                state.input?.setValue(result.source);
                state.details = result.editorDetails;
                if (selection && state.module?.setSelection) {
                    const length = update.length ?? update.end - update.start;
                    const next = update.local || echo ? selection : Object.fromEntries(
                        Object.entries(selection).map(([key, offset]) => [key, mapOffset(offset, update.start, length, update.value.length)]));
                    await state.module.setSelection(element, next);
                }
                if (activeEditors.get(element) !== state) return [];
                const output = state.mode === "text" ? result :
                    { ...result, editorDetails: state.details || result.editorDetails };
                events.emit("editor-update", { element, update, result: output });
                if (state.mode !== "text") dispatch(element, "editor-details-change", { update, result: output });
                return [output];
            };
            const result = state.reconciliation.then(reconcile, reconcile).catch(error => {
                onEditorError?.(element, error);
                throw error;
            });
            state.reconciliation = result.then(() => undefined, () => undefined);
            return result;
        });
        return (await Promise.all(reconciliations)).flat();
    }

    async function init(root = globalThis.document) {
        if (!root?.querySelectorAll) return [];
        const selector = ":is([editor], [contenteditable], input[collaboration='true'], textarea[collaboration='true']):not([contenteditable='false']):not([editor-query])";
        const elements = [];
        for (const element of root.querySelectorAll(selector)) {
            if (element.tagName !== "INPUT" || ["", "text", "search", "tel", "url", "email"]
                .includes((element.getAttribute("type"))?.toLowerCase() || ""))
                elements.push(element);
        }
        return Promise.all(elements.map(element => initEditor(element)));
    }

    function destroyEditor(element) {
        const pending = pendingConfigurations.delete(element);
        const state = activeEditors.get(element);
        if (!state) return pending;
        state.input?.disconnect();
        state.module?.destroyEditor?.(element);
        if (state.localUpdateText && element.editor?.updateText === state.localUpdateText)
            delete element.editor.updateText;
        activeEditors.delete(element);
        deleteStoredEditorDetails(element);
        events.emit("editor-destroy", { element });
        return true;
    }

    function getRange(element, start, end) {
        return activeEditors.get(element)?.module?.getRange?.(element, start, end);
    }

    const onCRDTUpdate = event => reconcileUpdate(event.detail,
        (element, error) => dispatch(element, "editor-error", { error })).catch(() => {});
    eventTarget?.addEventListener?.("cocreate-crdt-update", onCRDTUpdate);

    return {
        events,
        init,
        initEditor,
        receiveUpdate,
        destroyEditor,
        getRange,
        updateEditorDetails,
        getEditorDetails: getStoredEditorDetails,
        getSelection,
        disconnect() {
            eventTarget?.removeEventListener?.("cocreate-crdt-update", onCRDTUpdate);
            pendingConfigurations.clear();
            for (const element of activeEditors.keys()) destroyEditor(element);
            events.clear();
        }
    };
}

export * from "./editors/index.js";
export default createEditorCore;
