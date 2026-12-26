export * from "./editorCore.js";
export { createEditorEvents } from "./events.js";
export { bindEditorInput } from "./events.js";
export { getSelection, setSelection } from "./selection.js";
export { textChange } from "./textChange.js";

import { createEditorCore } from "./editorCore.js";
import * as editorAPI from "./editors/index.js";
import { createEditorEvents, bindEditorInput } from "./events.js";
import { getSelection, setSelection } from "./selection.js";
import { textChange } from "./textChange.js";
import observer from "@cocreate/observer";
import { attachElementMethods } from "./editors/utilities/createEditor.js";
const editorCore = createEditorCore();
const editorSelector = ":is([editor], [contenteditable], input[collaboration='true'], textarea[collaboration='true']):not([contenteditable='false']):not([editor-query])";
let inputBindingPromise;
let crdtPromise;
const crdtMethods = ["getText", "replaceText", "updateText", "undoText", "redoText",
    "updateSelection", "getSelection", "getSelections", "endRun"];
const crdtBindings = new WeakMap();
const elementSetValueBindings = new WeakMap();

function loadCRDT() {
    crdtPromise ||= import(/* webpackChunkName: "editor-crdt" */ "@cocreate/collaboration")
        .then(module => module.default || module)
        .catch(error => { crdtPromise = undefined; throw error; });
    return crdtPromise;
}

async function readSource(element) {
    if (typeof element.editor?.getSource === "function") return element.editor.getSource();
    if ((element.tagName === "INPUT" || element.tagName === "TEXTAREA") &&
        typeof element.value === "string") return element.value;
    if (typeof element.getValue === "function") {
        const value = await element.getValue();
        if (value !== undefined && value !== null) return value;
    }
    const attributeValue = await element.getAttributeAsync?.("value");
    if (attributeValue !== null && attributeValue !== undefined) return attributeValue;
    if (typeof element.value === "string") return element.value;
    if (element.tagName === "IFRAME")
        return element.contentDocument?.documentElement?.outerHTML || "";
    return element.textContent || "";
}

function editorSource(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    if (typeof value === "object") return JSON.stringify(value, null, 2);
    return String(value);
}

function waitForEditorUpdate(element, source) {
    let resolve, reject;
    const promise = new Promise((accept, decline) => { resolve = accept; reject = decline; });
    promise.catch(() => {});
    let settled = false;
    let offUpdate = () => {};
    let offDestroy = () => {};
    const onError = event => finish(event.detail?.error || new Error("Editor update failed."));
    const finish = error => {
        if (settled) return;
        settled = true;
        offUpdate();
        offDestroy();
        element.removeEventListener("editor-error", onError);
        if (error) reject(error);
        else resolve();
    };
    offUpdate = editorCore.events.on("editor-update", ({ element: target, result }) => {
        if (target === element && result?.source === source) finish();
    });
    offDestroy = editorCore.events.on("editor-destroy", ({ element: target }) => {
        if (target === element) finish();
    });
    element.addEventListener("editor-error", onError);
    return { promise, cancel: () => finish() };
}

function bindElementSetValue(element) {
    const existing = elementSetValueBindings.get(element);
    if (existing) {
        existing.unbindRequested = false;
        return existing;
    }
    if (typeof element.setValue !== "function") return existing;

    const ownDescriptor = Object.getOwnPropertyDescriptor(element, "setValue");
    const original = element.setValue;
    const binding = { ownDescriptor, setValue: null, pendingValue: undefined, generation: 0,
        pending: 0, unbindRequested: false, queue: Promise.resolve() };
    const reconcileActiveEditor = async (element, source) => {
        const active = element.editor;
        if (!active?.initialized || typeof active.getSource !== "function" ||
            typeof active.updateText !== "function") return;
        const collaborative = crdtBindings.has(element) && typeof active.getText === "function";
        const current = collaborative
            ? editorSource(await active.getText())
            : active.getSource();
        if (typeof current === "string" && current !== source) {
            const change = collaborative ? textChange(current, source)
                : { start: 0, length: current.length, value: source };
            await active.updateText(change);
            if (element.editor !== active || !active.initialized) return;
        }
    };
    const applyValue = async function (value, dispatch) {
        if (value == null || value === "$false") return original.call(this, value, dispatch);

        const source = editorSource(value);
        if (!this.editor?.initialized) {
            const generation = ++binding.generation;
            await original.call(this, source, dispatch);
            if (generation !== binding.generation) {
                await reconcileActiveEditor(this, source);
                return;
            }
            binding.pendingValue = source;
            return;
        }

        const collaborative = crdtBindings.has(this) && typeof this.editor?.getText === "function";
        const current = collaborative
            ? editorSource(await this.editor.getText())
            : this.editor?.getSource?.();
        const change = typeof current === "string" && current !== source
            ? collaborative ? textChange(current, source)
                : { start: 0, length: current.length, value: source }
            : undefined;
        const update = change && typeof this.editor?.updateText === "function"
            ? this.editor.updateText(change)
            : undefined;

        const reconciliation = update && crdtBindings.has(this)
            ? waitForEditorUpdate(this, source)
            : undefined;
        try {
            await update;
            if (reconciliation && typeof this.editor?.getText === "function" &&
                await this.editor.getText() === source)
                await reconciliation.promise;
            else reconciliation?.cancel();
        } catch (error) {
            reconciliation?.cancel();
            throw error;
        }
        const result = await original.call(this, source, dispatch);
        if (!collaborative) await reconcileActiveEditor(this, source);
        return result;
    };
    const setValue = function (value, dispatch) {
        binding.pending++;
        const pending = binding.queue.then(() => applyValue.call(this, value, dispatch));
        binding.queue = pending.catch(() => undefined);
        return pending.finally(() => {
            binding.pending--;
            if (!binding.pending && binding.unbindRequested && !element.editor?.initialized)
                unbindElementSetValue(element);
        });
    };

    binding.setValue = setValue;
    element.setValue = setValue;
    elementSetValueBindings.set(element, binding);
    return binding;
}

function unbindElementSetValue(element) {
    const binding = elementSetValueBindings.get(element);
    if (!binding || element.setValue !== binding.setValue) return;
    if (binding.pending) {
        binding.unbindRequested = true;
        return;
    }
    if (binding.ownDescriptor) Object.defineProperty(element, "setValue", binding.ownDescriptor);
    else delete element.setValue;
    elementSetValueBindings.delete(element);
}

async function crdtOptions(element) {
    const options = {};
    for (const name of ["array", "object", "key", "realtime", "crud", "save",
        "read", "namespace", "room"])
        options[name] = await element.getAttributeAsync(name) ?? undefined;
    return options;
}

function clearCRDTAPI(element) {
    const binding = crdtBindings.get(element);
    if (!binding) return;
    binding.cursor?.destroy?.();
    for (const [name, installed] of Object.entries(binding.installed)) {
        if (element.editor?.[name] !== installed) continue;
        const previous = binding.previous[name];
        if (previous === undefined) delete element.editor[name];
        else element.editor[name] = previous;
    }
    crdtBindings.delete(element);
}

function attachCRDTAPI(element, engine) {
    clearCRDTAPI(element);
    const api = element.editor;
    const installed = {}, previous = {};
    for (const name of crdtMethods) {
        if (typeof engine[name] !== "function") continue;
        previous[name] = api[name];
        installed[name] = async data => {
            return engine[name]({
                ...(data || {}), ...await crdtOptions(element), element
            });
        };
        api[name] = installed[name];
    }
    const binding = { installed, previous, data: null, cursor: null };
    crdtBindings.set(element, binding);
    return binding;
}

function attachCRDTCursors(element, binding, engine) {
    if (crdtBindings.get(element) !== binding || binding.cursor ||
        typeof engine.attachEditorCursors !== "function") return;
    binding.cursor = engine.attachEditorCursors(
        element, binding.data,
        (target, start, end) => editorCore.getRange(target, start, end)
    );
}

function loadInputBinding() {
    inputBindingPromise ||= import(/* webpackChunkName: "editor-input-binding" */ "./inputBinding.js")
        .catch(error => { inputBindingPromise = undefined; throw error; });
    return inputBindingPromise;
}

export async function initEditorInput(input, options) {
    const module = await loadInputBinding();
    return module.initEditorInput(input, options);
}

export async function uninitEditorInput(input) {
    const module = await loadInputBinding();
    return module.uninitEditorInput(input);
}

export async function initEditorQuery(element, options) {
    const module = await loadInputBinding();
    return module.initEditorQuery(element, options);
}

export async function uninitEditorQuery(element) {
    const module = await loadInputBinding();
    return module.uninitEditorQuery(element);
}

function emit(element, type, detail) {
    const EventConstructor = element.ownerDocument?.defaultView?.CustomEvent || globalThis.CustomEvent;
    if (EventConstructor) element.dispatchEvent(new EventConstructor(type, { bubbles: true, detail }));
}

export function initElement(element, { force = false } = {}) {
    if (!element) return Promise.reject(new TypeError("An editor element is required."));
    element.editor ||= {};
    element.editor.element = element;
    if (element.tagName === "IFRAME") {
        const document = element.contentDocument;
        if (document?.body) {
            element.editor.liveNode = document.body;
            if (document.documentElement?.contentEditable !== "false" &&
                document.body.contentEditable !== "false")
                document.body.contentEditable = "true";
        }
    }
    attachEditorAPI(element);
    if (element.editor.loading) {
        if (!force) return element.editor.loading;
        delete element.editor.loading;
        editorCore.destroyEditor(element);
        clearCRDTAPI(element);
    }
    if (element.editor.initialized && !force) return Promise.resolve(editorCore.getEditorDetails(element));
    element.editor.initialized = false;
    const setterBinding = bindElementSetValue(element);
    if (setterBinding) {
        setterBinding.generation++;
        setterBinding.pendingValue = undefined;
    }
    const loading = (async () => {
        // Let host writes already queued at initialization begin finish before
        // reading the source used to construct the new active editor.
        if (setterBinding) await setterBinding.queue;
        const initialSource = editorSource(await readSource(element));
        if (element.editor.loading !== loading) return;
        const nativeValue = element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.tagName === "SELECT";
        if (!nativeValue) element.value = setterBinding?.pendingValue ?? initialSource;
        const crdtEnabled = await element.getAttributeAsync("collaboration") === "true";
        if (element.editor.loading !== loading) return;
        let source;
        let hasCRDTValue = false;
        let collaborationBinding;
        let collaborationEngine;
        if (crdtEnabled) {
            const engine = collaborationEngine = await loadCRDT();
            if (element.editor.loading !== loading) return;
            collaborationBinding = attachCRDTAPI(element, engine);
            const data = await crdtOptions(element);
            if (element.editor.loading !== loading) return;
            collaborationBinding.data = data;
            const fallback = setterBinding?.pendingValue ?? initialSource;
            const localSeed = data.read === "false" && fallback
                ? { ...data, read: "true", newObject: fallback }
                : data;
            const response = await engine.getText({ ...localSeed, element });
            if (element.editor.loading !== loading) return;
            hasCRDTValue = response != null;
            source = editorSource(response ?? fallback);
        } else {
            clearCRDTAPI(element);
            source = setterBinding?.pendingValue ?? initialSource;
        }
        let details = await editorCore.initEditor(element, { force, source });
        if (element.editor.loading !== loading) return;
        if (setterBinding?.pendingValue !== undefined && !hasCRDTValue) {
            const pendingSource = setterBinding.pendingValue;
            const renderedSource = element.editor.getSource?.();
            if (typeof renderedSource === "string" && renderedSource !== pendingSource &&
                typeof element.editor.updateText === "function") {
                await element.editor.updateText({ start: 0, length: renderedSource.length, value: pendingSource });
                if (element.editor.loading !== loading) return;
            }
            source = pendingSource;
            details = editorCore.getEditorDetails(element) || details;
        }
        if (setterBinding) setterBinding.pendingValue = undefined;
        element.editor.initialized = true;
        if (element.editor.loading !== loading) return;
        if (collaborationBinding) attachCRDTCursors(element, collaborationBinding, collaborationEngine);
        const mode = await element.getAttributeAsync("editor") || "text";
        if (element.editor.loading !== loading) return;
        emit(element, "editor-ready", { details, mode });
        return details;
    })().catch(error => {
        if (element.editor.loading !== loading) return;
        element.editor.initialized = false;
        emit(element, "editor-error", { error });
        throw error;
    }).finally(() => {
        if (element.editor.loading === loading) delete element.editor.loading;
    });
    element.editor.loading = loading;
    return loading;
}

function attachEditorAPI(element) {
    attachElementMethods(element);
    const api = element.editor;
    const nodesDescriptor = Object.getOwnPropertyDescriptor(api, "nodes");
    if (!nodesDescriptor || nodesDescriptor.configurable) {
        Object.defineProperty(api, "nodes", {
            configurable: true,
            enumerable: true,
            get: () => editorCore.getEditorDetails(element) || []
        });
    }
    if (typeof api.init !== "function") api.init = options => {
        const settings = options || {};
        const input = settings.input || element;
        const target = settings.target || (!settings.query && element.getAttributeNode
            ? element : undefined);
        return initEditorInput(input, {
            context: settings.context || element,
            target,
            query: settings.query,
            attribute: settings.attribute,
            part: settings.part
        });
    };
    if (typeof api.uninit !== "function") api.uninit = input =>
        uninitEditorInput(input || element);
    return api;
}

export function initElements(elements) {
    return Promise.all([...elements].map(element => initElement(element)));
}

export async function init(root = globalThis.document) {
    if (!root?.querySelectorAll) return [];
    const elements = [...root.querySelectorAll(editorSelector)];
    if (root.matches?.(editorSelector)) elements.unshift(root);
    return initElements(elements);
}

const editor = {
    createCore: createEditorCore,
    createEditorCore,
    init,
    initElements,
    initElement,
    destroyEditor: element => {
        const loading = element.editor?.loading;
        if (element.editor) {
            delete element.editor.loading;
            element.editor.initialized = false;
        }
        clearCRDTAPI(element);
        unbindElementSetValue(element);
        return editorCore.destroyEditor(element) || !!loading;
    },
    ...editorAPI,
    createEditorEvents,
    bindEditorInput,
    initEditorInput,
    uninitEditorInput,
    initEditorQuery,
    uninitEditorQuery,
    getSelection,
    setSelection,
    textChange
};

observer.init([
    {
        name: "CoCreateEditorAddedNodes",
        types: ["addedNodes"],
        selector: editorSelector,
        callback: mutation => initElement(mutation.target)
    },
    {
        name: "CoCreateEditorAttributes",
        types: ["attributes"],
        attributeFilter: ["editor", "language", "contenteditable", "collaboration",
            "realtime", "read", "save", "crud", "namespace", "room"],
        selector: editorSelector,
        callback: mutation => initElement(mutation.target, { force: true })
    },
    {
        name: "CoCreateEditorRemovedNodes",
        types: ["removedNodes"],
        selector: editorSelector,
        callback: mutation => {
            const element = mutation.target;
            const document = mutation.mutationOrigin.ownerDocument || mutation.mutationOrigin;
            if (mutation.move || (element.isConnected && element.ownerDocument === document) ||
                !crdtBindings.has(element)) return;
            editor.destroyEditor(element);
        }
    }
]);

export default editor;

init().catch(error => {
    console.error("CoCreate editor initialization failed", error);
});
