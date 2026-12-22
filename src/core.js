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
const editorCore = createEditorCore();
const editorSelector = ":is([editor], [contenteditable], input[crdt='true'], textarea[crdt='true']):not([contenteditable='false']):not([editor-query])";
let inputBindingPromise;
let crdtPromise;
const crdtMethods = ["getText", "replaceText", "updateText", "undoText", "redoText",
    "updateSelection", "getSelection", "getSelections", "endRun"];
const crdtBindings = new WeakMap();
const elementSetValueBindings = new WeakMap();

function loadCRDT() {
    crdtPromise ||= import(/* webpackChunkName: "editor-crdt" */ "@cocreate/crdt")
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
    const attributeValue = element.getAttribute?.("value");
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

function bindElementSetValue(element) {
    if (elementSetValueBindings.has(element) || typeof element.setValue !== "function") return;

    const ownDescriptor = Object.getOwnPropertyDescriptor(element, "setValue");
    const original = element.setValue;
    const binding = { ownDescriptor, original, setValue: null, hasPending: false, pendingValue: undefined, generation: 0 };
    const setValue = function (value, dispatch) {
        if (value == null || value === "$false") return original.call(this, value, dispatch);

        const source = editorSource(value);
        if (!this.editor?.initialized) {
            const generation = ++binding.generation;
            original.call(this, source, dispatch);
            if (generation !== binding.generation) return;
            binding.pendingValue = source;
            binding.hasPending = true;
            return (async () => {
                const current = typeof this.getValue === "function" ? await this.getValue() : this.value;
                if (generation !== binding.generation || !binding.hasPending) return;
                binding.pendingValue = editorSource(current ?? source);
            })();
        }

        const current = this.editor?.getSource?.();
        const update = typeof current === "string" && current !== source &&
            typeof this.editor?.updateText === "function"
            ? this.editor.updateText({ start: 0, length: current.length, value: source })
            : undefined;

        if (update && typeof update.then === "function") {
            return update.then(() => original.call(this, source, dispatch));
        }
        original.call(this, source, dispatch);
        return update;
    };

    binding.setValue = setValue;
    element.setValue = setValue;
    elementSetValueBindings.set(element, binding);
    return binding;
}

function unbindElementSetValue(element) {
    const binding = elementSetValueBindings.get(element);
    if (!binding || element.setValue !== binding.setValue) return;
    if (binding.ownDescriptor) Object.defineProperty(element, "setValue", binding.ownDescriptor);
    else delete element.setValue;
    elementSetValueBindings.delete(element);
}

function crdtOptions(element) {
    return Object.fromEntries(["array", "object", "key", "realtime", "crud", "save",
        "read", "namespace", "room"].map(name => [name, element.getAttribute(name) ?? undefined]));
}

function clearCRDTAPI(element) {
    const binding = crdtBindings.get(element);
    if (!binding) return;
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
        installed[name] = data => {
            return engine[name]({
                ...(data || {}), ...crdtOptions(element), element
            });
        };
        api[name] = installed[name];
    }
    crdtBindings.set(element, { installed, previous });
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
        setterBinding.hasPending = false;
        setterBinding.pendingValue = undefined;
    }
    const loading = (async () => {
        const initialSource = editorSource(await readSource(element));
        if (element.editor.loading !== loading) return;
        if (element.tagName !== "INPUT" && element.tagName !== "TEXTAREA" &&
            element.tagName !== "SELECT") {
            element.value = setterBinding?.hasPending ? setterBinding.pendingValue : initialSource;
        }
        const crdtEnabled = element.getAttribute("crdt") === "true";
        let source;
        let hasCRDTValue = false;
        if (crdtEnabled) {
            const engine = await loadCRDT();
            if (element.editor.loading !== loading) return;
            attachCRDTAPI(element, engine);
            const fallback = setterBinding?.hasPending
                ? setterBinding.pendingValue : initialSource;
            const data = crdtOptions(element);
            const localSeed = data.read === "false" && fallback
                ? { ...data, read: "true", newObject: fallback }
                : data;
            const response = await engine.getText({ ...localSeed, element });
            if (element.editor.loading !== loading) return;
            hasCRDTValue = response !== undefined && response !== null;
            source = response ?? fallback;
            source = editorSource(source);
        } else {
            clearCRDTAPI(element);
            source = setterBinding?.hasPending
                ? setterBinding.pendingValue : initialSource;
        }
        let details = await editorCore.initEditor(element, { force, source });
        if (element.editor.loading !== loading) return;
        if (setterBinding?.hasPending && (!crdtEnabled || !hasCRDTValue)) {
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
        // Keep Elements Prototype value reads aligned with the editor's source,
        // including hosts whose native value property does not exist.
        source = editorSource(source);
        if (setterBinding) {
            setterBinding.hasPending = false;
            setterBinding.pendingValue = undefined;
        }
        element.editor.initialized = true;
        if (typeof element.setValue === "function") await element.setValue(source);
        else if (element.tagName !== "INPUT" && element.tagName !== "TEXTAREA" &&
            element.tagName !== "SELECT") element.value = source;
        if (element.editor.loading !== loading) return;
        emit(element, "editor-ready", { details, mode: element.getAttribute("editor") || "text" });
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
        attributeFilter: ["editor", "language", "contenteditable", "crdt",
            "realtime", "read", "save", "crud", "namespace", "room"],
        selector: editorSelector,
        callback: mutation => initElement(mutation.target, { force: true })
    }
]);

export default editor;

init().catch(error => {
    console.error("CoCreate editor initialization failed", error);
});
