import { bindEditorInput } from "./events.js";
import { getSelection, setSelection } from "./selection.js";
import observer from "@cocreate/observer";
import { queryElement, queryElements } from "@cocreate/utils/queryElements";
import { attachElementMethods } from "./editors/utilities/createEditor.js";

const bindings = new WeakMap();
const controlQueues = new WeakMap();
const syncingControls = new WeakSet();
const queryBindings = new WeakMap();
const pendingInputs = new WeakMap();
const pendingQueries = new WeakMap();
const projectionSelector = "[editor-query], [editor-attribute], [editor-property]";

function attributeRange(editor, part) {
    const source = editor.value;
    if (part === "name") {
        const end = source.search(/[\t\n\f\r ]|=/);
        return { start: 0, end: end < 0 ? source.length : end };
    }
    const equals = source.indexOf("=");
    if (equals < 0) return { start: source.length, end: source.length };
    let start = equals + 1;
    while (/[\t\n\f\r ]/.test(source[start] || "")) start++;
    const quote = source[start] === "\"" || source[start] === "'" ? source[start++] : "";
    if (quote) {
        const close = source.indexOf(quote, start);
        return { start, end: close < 0 ? source.length : close };
    }
    let end = start;
    while (end < source.length && !/[\t\n\f\r >]/.test(source[end])) end++;
    return { start, end };
}

function getAttributeEditor(target, name) {
    const native = target?.getAttributeNode?.(name);
    return native?.editor || target?.editor?.getAttribute?.(name) || null;
}

function getTextEditor(target) {
    const targetEditor = target?.editor;
    if (targetEditor?.kind === "text") return targetEditor;
    if (targetEditor?.kind !== "element") return null;
    const details = targetEditor.element?.editor?.nodes;
    if (!Array.isArray(details)) return null;
    for (const detail of details) {
        if (detail.kind !== "text" || detail.sourceOnly) continue;
        for (let parent = detail.parentNode; parent; parent = parent.parentNode)
            if (parent === targetEditor) return detail;
    }
    return null;
}

function readPart(detail, part) {
    if (!detail) return "";
    const range = attributeRange(detail, part);
    return detail.value.slice(range.start, range.end);
}

function readStyleProperty(detail, property) {
    const name = property?.toLowerCase();
    return (detail?.getStyles?.().find(style => style.property.toLowerCase() === name)?.value || "")
        .replace(/\s*!important\s*$/i, "").trim();
}

function editorAttribute(input) {
    for (const attribute of input.attributes || []) {
        if (attribute.name.startsWith("editor.") && attribute.name !== "editor.query")
            return attribute.name.slice(7);
    }
    return null;
}

function isStateControl(input) {
    return ["checkbox", "radio", "date", "datetime", "datetime-local", "file", "month", "time", "week"]
        .includes(input.type?.toLowerCase());
}

function readElementTag(target) {
    return target?.editor?.tag || target?.editor?.liveNode?.localName || target?.localName || "";
}

function reportControlUpdate(input, update) {
    try {
        return Promise.resolve(typeof update === "function" ? update() : update).catch(error => {
            const EventConstructor = input.ownerDocument?.defaultView?.CustomEvent || CustomEvent;
            input.dispatchEvent(new EventConstructor("editor-error", { bubbles: true, detail: { error } }));
        });
    } catch (error) {
        const EventConstructor = input.ownerDocument?.defaultView?.CustomEvent || CustomEvent;
        input.dispatchEvent(new EventConstructor("editor-error", { bubbles: true, detail: { error } }));
        return Promise.resolve();
    }
}

async function findTarget(context, selector) {
    if (!selector) return null;
    return queryElement({ element: context, selector });
}

/** Bind a small input to one live DOM attribute through its editor detail. */
export async function initEditorInput(input, { context = input?.ownerDocument, query,
    target: initialTarget, attribute, part = "value" } = {}) {
    if (!input?.addEventListener) throw new TypeError("An input element is required.");
    attachElementMethods(input);
    const request = {};
    pendingInputs.set(input, request);
    const descriptor = typeof attribute === "string" ? { name: attribute } : attribute;
    let name, editorType, property;
    try {
        name = descriptor?.name || await input.getAttributeAsync("editor-attribute") || editorAttribute(input);
        editorType = await input.getAttributeAsync("editor-type") || (name ? "attribute" : "text");
        part = descriptor?.part || await input.getAttributeAsync("editor-attribute-part") || part;
        property = await input.getAttributeAsync("editor-property") || descriptor?.property || null;
        query ||= await input.getAttributeAsync("editor-query");
        if (pendingInputs.get(input) !== request) return;
    } finally {
        if (pendingInputs.get(input) === request) pendingInputs.delete(input);
    }
    const control = isStateControl(input);
    const mode = editorType === "attribute" || (name && editorType !== "element") ? "attribute"
        : editorType === "element" ? "element" : "text";
    if (mode === "attribute" && !name)
        throw new TypeError('Attribute controls require an editor.<name> attribute or editor-attribute.');
    if (mode === "attribute" && part !== "name" && part !== "value")
        throw new TypeError('Attribute part must be "name" or "value".');
    if (property && (mode !== "attribute" || name.toLowerCase() !== "style"))
        throw new TypeError('editor-property requires editor-attribute="style".');

    bindings.get(input)?.disconnect();
    const controller = new AbortController();
    let target = null;
    let detail = null;
    let inputBinding = null;
    let syncingControl = false;
    let writingMissingAttribute = false;
    let queuedAttributeValue = null;

    const readTargetValue = async () => {
        if (mode === "attribute") {
            attachElementMethods(target);
            return await target?.getAttributeAsync?.(name) ?? "";
        }
        return mode === "element" ? readElementTag(target) : detail?.value || "";
    };

    const syncControl = async value => {
        if (!control) return;
        const targetGeneration = generation;
        const writeGeneration = controlGeneration;
        const pending = (controlQueues.get(input) || Promise.resolve()).then(async () => {
            if (controller.signal.aborted || targetGeneration !== generation ||
                writeGeneration !== controlGeneration) return;
            syncingControl = true;
            syncingControls.add(input);
            try { await input.setValue(value); }
            finally {
                syncingControl = false;
                syncingControls.delete(input);
            }
        });
        controlQueues.set(input, pending.catch(() => {}));
        await pending;
    };

    let generation = 0;
    let controlGeneration = 0;
    let syncGeneration = 0;
    const refreshControl = async () => {
        const current = ++syncGeneration;
        const targetGeneration = generation;
        const writeGeneration = controlGeneration;
        const value = await readTargetValue();
        if (!controller.signal.aborted && current === syncGeneration &&
            targetGeneration === generation && writeGeneration === controlGeneration)
            await syncControl(value);
    };
    const writeControl = event => {
        if ((syncingControl || syncingControls.has(input)) && event?.detail?.skip) return;
        if (!target?.editor || !control) return;
        const currentTarget = target;
        const currentGeneration = generation;
        const currentControlGeneration = ++controlGeneration;
        return reportControlUpdate(input, async () => {
            const value = await input.getValue();
            if (controller.signal.aborted || currentTarget !== target ||
                currentGeneration !== generation || currentControlGeneration !== controlGeneration) return;
            const editor = target.editor;
            if (!editor) return;
            if (mode === "attribute" && property)
                return getAttributeEditor(target, name)?.setStyle(property, value);
            if (mode === "attribute")
                return editor.setAttribute?.(name, value);
            if (mode === "element")
                return editor.setTagName?.(value);
            if (mode === "text")
                return getTextEditor(target)?.setValue(String(value ?? ""));
        });
    };

    const resolve = async () => {
        const currentGeneration = ++generation;
        const nextTarget = initialTarget || await findTarget(context, query);
        if (currentGeneration !== generation || controller.signal.aborted) return;
        target = nextTarget;
        detail = mode === "attribute" ? getAttributeEditor(target, name)
            : mode === "element" ? target?.editor : getTextEditor(target);
        const value = property ? readStyleProperty(detail, property)
            : mode === "attribute" ? readPart(detail, part)
            : mode === "element" ? readElementTag(target) : detail?.value || "";
        if (control) await refreshControl();
        if (currentGeneration !== generation || controller.signal.aborted) return;
        if (!control && typeof input.value === "string") input.value = value;
        inputBinding?.setValue(value);
    };

    const getCurrentDetail = () => target ? mode === "attribute"
        ? getAttributeEditor(target, name) : mode === "element" ? target.editor : getTextEditor(target) : detail;
    const write = change => {
        const current = getCurrentDetail();
        if (current) {
            if (property) return change.string
                ? current.setStyle(property, change.string)
                : current.removeStyle(property);
            const range = mode === "attribute" ? attributeRange(current, part)
                : { start: 0, end: current.length };
            return current.updateText({ start: range.start + change.start,
                length: change.length, value: change.value });
        }
        if (property && mode === "attribute" && target?.editor?.setAttribute) {
            return reportControlUpdate(input, () => change.string
                ? target.editor.setAttribute(name, `${property}: ${change.string}`)
                : target.editor.removeAttribute(name));
        }
        if (mode === "attribute" && target?.editor?.setAttribute) {
            queuedAttributeValue = change.string;
            if (!writingMissingAttribute) {
                const flush = () => {
                    const value = queuedAttributeValue;
                    queuedAttributeValue = null;
                    writingMissingAttribute = true;
                    reportControlUpdate(input, () => target?.editor?.setAttribute(name, value)).finally(() => {
                        if (queuedAttributeValue !== null) flush();
                        else writingMissingAttribute = false;
                    });
                };
                flush();
            }
            return;
        }
        if (mode !== "text" || target?.editor?.kind !== "element") return;
        const point = target.editor.getInsertionPoint("afterbegin");
        if (!point) return;
        const start = point.offset + change.start;
        if (start + change.length <= point.editor.length)
            return point.editor.updateText({ start, length: change.length, value: change.value });
        const root = target.editor.element;
        if (typeof root?.editor?.updateText === "function")
            return root.editor.updateText({ start: point.editor.getStart() + start,
                length: change.length, value: change.value });
    };

    if (control) input.addEventListener("change", writeControl, { signal: controller.signal });
    else inputBinding = bindEditorInput(input, {
        readValue: () => input.value,
        mapSelection: false,
        onUpdate: write
    });
    const onDetailsChange = event => {
        if (event.target !== target && !event.target?.contains?.(target)) return;
        const current = mode === "element" ? target?.editor : getCurrentDetail();
        if (!current) {
            if (control) {
                syncGeneration++;
                reportControlUpdate(input, () => syncControl(""));
            }
            if (!control && typeof input.value === "string") input.value = "";
            inputBinding?.setValue("");
            detail = null;
            return;
        }
        const update = event.detail?.update;
        const selection = getSelection(input);
        const oldRange = detail && mode !== "element" && !property ? mode === "attribute" ? attributeRange(detail, part)
            : { start: 0, end: detail.length } : null;
        let oldStart = null;
        try { if (detail && oldRange) oldStart = detail.getStart() + oldRange.start; } catch {}
        const value = property ? readStyleProperty(current, property)
            : mode === "attribute" ? readPart(current, part)
            : mode === "element" ? readElementTag(target) : current.value;
        const nextRange = mode === "element" || property ? null : mode === "attribute" ? attributeRange(current, part)
            : { start: 0, end: current.length };
        const nextStart = nextRange ? current.getStart() + nextRange.start : 0;
        if (control) reportControlUpdate(input, refreshControl);
        if (!control && typeof input.value === "string" && input.value !== value) input.value = value;
        inputBinding?.setValue(value);
        if (!control && selection && update && Number.isInteger(oldStart) && nextRange) {
            const delta = update.value.length - (update.length ?? update.end - update.start);
            const shiftedStart = update.start + (update.length ?? update.end - update.start) <= oldStart
                ? oldStart + delta : oldStart;
            const map = offset => offset < update.start ? offset
                : offset >= update.start + (update.length ?? update.end - update.start)
                    ? offset + delta : update.start + update.value.length;
            setSelection(input, {
                start: Math.max(0, Math.min(value.length, map(shiftedStart + selection.start) - nextStart)),
                end: Math.max(0, Math.min(value.length, map(shiftedStart + selection.end) - nextStart))
            });
        }
        detail = current;
    };
    const binding = {
        input,
        get target() { return target; },
        get detail() { return getCurrentDetail(); },
        refresh: resolve,
        disconnect() {
            controller.abort();
            inputBinding?.disconnect();
            if (bindings.get(input) === binding) bindings.delete(input);
        }
    };
    bindings.set(input, binding);
    await resolve();
    const targetDocument = target?.ownerDocument;
    targetDocument?.addEventListener?.("editor-details-change", onDetailsChange, { signal: controller.signal });
    return binding;
}

async function editorProjection(receiver, editor) {
    if (Array.isArray(editor)) return editor;
    if (editor?.kind === "attribute") {
        const name = await receiver.getAttributeAsync?.("editor-attribute");
        return !name?.trim() || editor.name?.toLowerCase() === name.trim().toLowerCase() ? editor : null;
    }
    const attributeName = await receiver.getAttributeAsync?.("editor-attribute");
    if (attributeName?.trim())
        return editor?.getAttribute?.(attributeName.trim()) || null;
    if (receiver.hasAttribute?.("editor-attributes"))
        return editor?.getAttributes?.() || [];
    if (receiver.hasAttribute?.("editor-nodes"))
        return editor?.nodes || [];
    return editor;
}

function isEditorHost(element) {
    const editor = element?.editor;
    return Boolean(editor && editor.element === element && Array.isArray(editor.nodes) &&
        typeof editor.init === "function");
}

function clickedEditorSource(receiver, event) {
    const node = event.detail?.target || event.target;
    if (!node?.nodeType) return null;

    const requiresElementEditor = receiver.hasAttribute?.("editor-attribute") ||
        receiver.hasAttribute?.("editor-attributes");
    const requiresAttributeCollection = receiver.hasAttribute?.("editor-attributes");
    for (let current = node; current; current = current.parentNode) {
        const editor = current.editor;
        if (editor && (!requiresElementEditor || typeof editor.getAttribute === "function") &&
            (!requiresAttributeCollection || typeof editor.getAttributes === "function"))
            return { target: current, editor };
    }
    return null;
}

/** Resolve an editor query or use the editor object already assigned by a renderer. */
export async function initEditorQuery(receiver, { context = receiver?.ownerDocument, query } = {}) {
    attachElementMethods(receiver);
    if (!receiver?.addEventListener) throw new TypeError("An editor query receiver is required.");
    const request = {};
    pendingQueries.set(receiver, request);
    try {
        query ??= await receiver.getAttributeAsync("editor-query");
        if (pendingQueries.get(receiver) !== request) return;
    } finally {
        if (pendingQueries.get(receiver) === request) pendingQueries.delete(receiver);
    }
    if (typeof query === "string" && !query.trim()) query = "";

    const previousBinding = queryBindings.get(receiver);
    const switchedToDirectEditor = previousBinding?.query && !query;
    const assignedEditor = switchedToDirectEditor
        ? receiver.editor || null : previousBinding?.sourceEditor || receiver.editor || null;
    previousBinding?.disconnect({ preserveEditor: true });
    const controller = new AbortController();
    let target = null, queryTarget = null, currentEditor = null, sourceEditor = assignedEditor;
    let clickGeneration = 0;
    let ownsInputBinding = false;
    let projectionGeneration = 0;
    const isInput = receiver.matches?.("input, textarea, select");
    const setEditor = async (nextTarget, nextSourceEditor, {
        render = true, forceInit = false, initializeInput = false
    } = {}) => {
        const currentGeneration = ++projectionGeneration;
        const nextEditor = await editorProjection(receiver, nextSourceEditor);
        if (controller.signal.aborted || currentGeneration !== projectionGeneration) return;
        target = nextTarget;
        sourceEditor = nextSourceEditor;
        const changed = currentEditor !== nextEditor;
        if ((changed || forceInit) && ownsInputBinding)
            currentEditor?.uninit?.(receiver);
        if (changed || forceInit) ownsInputBinding = false;
        currentEditor = nextEditor;
        receiver.editor = nextEditor;

        if (!nextEditor) return;
        if (receiver.hasAttribute?.("editor-attributes") || receiver.hasAttribute?.("editor-nodes")) {
            if (typeof receiver.renderValue !== "function")
                throw new TypeError("Editor attribute and node projections require renderValue().");
            if (render) await receiver.renderValue(nextEditor);
        } else if (isInput && (changed || forceInit) && typeof nextEditor.init === "function") {
            const projected = (await receiver.getAttributeAsync?.("editor-attribute"))?.trim() ||
                (await receiver.getAttributeAsync?.("editor-property"))?.trim();
            if (controller.signal.aborted || currentGeneration !== projectionGeneration) return;
            if (projected ? nextEditor.kind === "attribute"
                : initializeInput && !receiver.hasAttribute?.("editor-attribute") &&
                    !receiver.hasAttribute?.("editor-property")) {
                await nextEditor.init({ input: receiver, context, target });
                if (!controller.signal.aborted && currentGeneration === projectionGeneration)
                    ownsInputBinding = true;
            }
        }
    };
    let generation = 0;
    const resolve = async () => {
        const currentGeneration = ++generation;
        const nextTarget = query ? await findTarget(context, query)
            : (sourceEditor?.kind === "attribute" ? sourceEditor.parentNode?.liveNode
                : sourceEditor?.liveNode) || sourceEditor?.element || null;
        if (currentGeneration !== generation || controller.signal.aborted) return;
        if (query) queryTarget = nextTarget;
        const nextSourceEditor = query ? nextTarget?.editor || null : sourceEditor;
        await setEditor(nextTarget, nextSourceEditor);
    };
    const refreshProjection = async () => {
        if (controller.signal.aborted) return;
        if (!target) return resolve();
        await setEditor(target, query ? target.editor || sourceEditor : sourceEditor, { forceInit: true });
    };
    const holdClearedAttributeProjection = async () => query && currentEditor?.kind === "attribute" &&
        !(await receiver.getAttributeAsync?.("editor-attribute"))?.trim();
    const binding = {
        receiver,
        query,
        get sourceEditor() { return sourceEditor; },
        get target() { return target; },
        get queryTarget() { return queryTarget; },
        get value() { return currentEditor; },
        refresh: resolve,
        refreshProjection,
        disconnect({ preserveEditor = false } = {}) {
            controller.abort();
            clickGeneration++;
            if (ownsInputBinding) currentEditor?.uninit?.(receiver);
            if (!preserveEditor && receiver.editor === currentEditor) receiver.editor = null;
            if (queryBindings.get(receiver) === binding) queryBindings.delete(receiver);
        }
    };
    queryBindings.set(receiver, binding);
    const document = context?.nodeType === 9 ? context
        : context?.ownerDocument || context?.document || receiver.ownerDocument;
    let clickHost = null;
    const attachHostClick = () => {
        if (!queryTarget || receiver.hasAttribute?.("editor-nodes") ||
            !isEditorHost(queryTarget) || clickHost === queryTarget) return;
        clickHost = queryTarget;
        queryTarget.addEventListener("click", onHostClick, { signal: controller.signal });
    };
    const onHostClick = event => {
        const selected = clickedEditorSource(receiver, event);
        if (!selected) return;
        const currentGeneration = ++clickGeneration;
        const previousEditor = currentEditor;
        Promise.resolve().then(() => typeof previousEditor?.uninit === "function"
            ? previousEditor.uninit(receiver) : undefined).then(() => {
            if (currentGeneration !== clickGeneration || controller.signal.aborted) return;
            ownsInputBinding = false;
            return setEditor(selected.target, selected.editor, {
                forceInit: true,
                initializeInput: true
            });
        }).catch(error => {
            const EventConstructor = receiver.ownerDocument?.defaultView?.CustomEvent || globalThis.CustomEvent;
            if (EventConstructor) receiver.dispatchEvent(new EventConstructor("editor-error", {
                bubbles: true, detail: { error }
            }));
        });
    };
    const onEditorReady = event => {
        if (query && (!queryTarget || !currentEditor)) {
            resolve().then(attachHostClick).catch(error => reportQueryObserverError(receiver, error));
            return;
        }
        if (!queryTarget || (event.target !== queryTarget && !queryTarget.contains?.(event.target))) return;
        attachHostClick();
        const currentGeneration = ++projectionGeneration;
        return reportControlUpdate(receiver, async () => {
            if (await holdClearedAttributeProjection()) return;
            if (controller.signal.aborted || currentGeneration !== projectionGeneration) return;
            await setEditor(target, target?.editor || sourceEditor);
        });
    };
    const onDetailsChange = event => {
        if (!target || (event.target !== queryTarget && event.target !== target &&
            !queryTarget?.contains?.(event.target) && !event.target?.contains?.(target))) return;
        const currentGeneration = ++projectionGeneration;
        return reportControlUpdate(receiver, async () => {
            if (await holdClearedAttributeProjection()) return;
            if (controller.signal.aborted || currentGeneration !== projectionGeneration) return;
            await setEditor(target, query ? target?.editor || null : sourceEditor);
        });
    };
    document?.addEventListener?.("editor-ready", onEditorReady, { signal: controller.signal });
    document?.addEventListener?.("editor-details-change", onDetailsChange, { signal: controller.signal });
    await resolve();
    attachHostClick();

    return binding;
}

export function uninitEditorQuery(receiver) {
    const pending = pendingQueries.delete(receiver);
    const binding = queryBindings.get(receiver);
    if (!binding) return pending;
    binding.disconnect();
    return true;
}

export function refreshEditorQuery(receiver) {
    const binding = queryBindings.get(receiver);
    if (binding) return binding.refreshProjection();
    if (receiver?.hasAttribute?.("editor-query")) return initEditorQuery(receiver);
    return Promise.resolve(false);
}

export function uninitEditorInput(input) {
    const pending = pendingInputs.delete(input);
    const binding = bindings.get(input);
    if (!binding) return pending;
    binding.disconnect();
    return true;
}

function reportQueryObserverError(element, error) {
    const EventConstructor = element.ownerDocument?.defaultView?.CustomEvent || globalThis.CustomEvent;
    if (EventConstructor) element.dispatchEvent(new EventConstructor("editor-error", {
        bubbles: true, detail: { error }
    }));
}

const observedRequests = new WeakMap();

async function observeProjection(element, callback) {
    const request = {};
    observedRequests.set(element, request);
    const current = () => observedRequests.get(element) === request;
    try {
        return await callback(current);
    } catch (error) {
        if (current()) reportQueryObserverError(element, error);
    } finally {
        if (current()) observedRequests.delete(element);
    }
}

function initializeObservedProjection(element, context = element.ownerDocument) {
    if (queryBindings.has(element)) return Promise.resolve(queryBindings.get(element));
    attachElementMethods(element);
    return observeProjection(element, async current => {
        const query = await element.getAttributeAsync("editor-query");
        const attribute = await element.getAttributeAsync("editor-attribute");
        const property = await element.getAttributeAsync("editor-property");
        if (!current() || queryBindings.has(element)) return;
        const hasQuery = Boolean(query?.trim());
        const hasDirectAttribute = Boolean(attribute?.trim()) ||
            (element.editor?.kind === "attribute" && Boolean(property?.trim()));
        if (!hasQuery && !(element.editor && hasDirectAttribute)) return;
        return initEditorQuery(element, { context, query: hasQuery ? query : "" });
    });
}

/** Initialize the controls already present when this module is loaded. */
export function init(root = globalThis.document) {
    if (!root?.querySelectorAll) return Promise.resolve([]);
    const elements = [...root.querySelectorAll(projectionSelector)];
    if (root.matches?.(projectionSelector)) elements.unshift(root);
    return Promise.all(elements.map(element => initializeObservedProjection(element, root)));
}

function reinitializeObservedQuery(mutation) {
    const element = mutation.target;
    attachElementMethods(element);
    return observeProjection(element, async current => {
        const query = await element.getAttributeAsync("editor-query");
        if (!current() || !query?.trim()) return;
        return initEditorQuery(element, { context: element.ownerDocument, query });
    });
}

function refreshObservedProjection(mutation) {
    const element = mutation.target;
    attachElementMethods(element);
    return observeProjection(element, async current => {
        if (!(await element.getAttributeAsync("editor-query"))?.trim()) return;
        if (mutation.attributeName === "editor-attribute" &&
            !(await element.getAttributeAsync("editor-attribute"))?.trim()) return;
        if (mutation.attributeName === "editor-property" &&
            (!(await element.getAttributeAsync("editor-property"))?.trim() ||
                (await element.getAttributeAsync("editor-attribute"))?.trim().toLowerCase() !== "style")) return;
        if (current()) return refreshEditorQuery(element);
    });
}

function uninitializeRemovedElement(mutation) {
    if (mutation.move) return;
    const element = mutation.target;
    observedRequests.delete(element);
    uninitEditorQuery(element);
    uninitEditorInput(element);
}

observer.init([
    {
        name: "CoCreateEditorProjectionAddedNodes",
        types: ["addedNodes"],
        selector: projectionSelector,
        callback: mutation => initializeObservedProjection(mutation.target)
    },
    {
        name: "CoCreateEditorBindingsRemovedNodes",
        types: ["removedNodes"],
        selector: "input, textarea, select, [editor-query], [editor-attribute], [editor-property], [editor-type]",
        callback: mutation => uninitializeRemovedElement(mutation)
    },
    {
        name: "CoCreateEditorQueryChanged",
        types: ["attributes"],
        attributeFilter: ["editor-query"],
        selector: "[editor-query]",
        callback: mutation => reinitializeObservedQuery(mutation)
    },
    {
        name: "CoCreateEditorAttributeChanged",
        types: ["attributes"],
        attributeFilter: ["editor-attribute"],
        selector: "[editor-query][editor-attribute]",
        callback: mutation => refreshObservedProjection(mutation)
    },
    {
        name: "CoCreateEditorPropertyChanged",
        types: ["attributes"],
        attributeFilter: ["editor-property"],
        selector: "[editor-query][editor-property]",
        callback: mutation => refreshObservedProjection(mutation)
    },
    {
        name: "CoCreateEditorAttributesProjectionChanged",
        types: ["attributes"],
        attributeFilter: ["editor-attributes"],
        selector: "[editor-query][editor-attributes]",
        callback: mutation => refreshObservedProjection(mutation)
    },
    {
        name: "CoCreateEditorAttributesProjectionRemoved",
        types: ["attributes"],
        attributeFilter: ["editor-attributes"],
        selector: "[editor-query]:not([editor-attributes])",
        callback: mutation => refreshObservedProjection(mutation)
    },
    {
        name: "CoCreateEditorNodesProjectionChanged",
        types: ["attributes"],
        attributeFilter: ["editor-nodes"],
        selector: "[editor-query][editor-nodes]",
        callback: mutation => reinitializeObservedQuery(mutation)
    },
    {
        name: "CoCreateEditorNodesProjectionRemoved",
        types: ["attributes"],
        attributeFilter: ["editor-nodes"],
        selector: "[editor-query]:not([editor-nodes])",
        callback: mutation => reinitializeObservedQuery(mutation)
    }
]);

init();

export default initEditorInput;
