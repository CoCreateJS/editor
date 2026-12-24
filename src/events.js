import { getSelection } from "./selection.js";
import { textChange } from "./textChange.js";

/** Small event hub for editor input and update events. */
export function createEditorEvents() {
    const listeners = new Map();
    return {
        on(type, listener) {
            if (typeof listener !== "function") throw new TypeError("Listener must be a function.");
            let set = listeners.get(type);
            if (!set) listeners.set(type, set = new Set());
            set.add(listener);
            return () => set.delete(listener);
        },
        emit(type, detail) {
            for (const listener of listeners.get(type) || []) listener(detail);
        },
        clear(type) {
            if (type === undefined) listeners.clear();
            else listeners.delete(type);
        }
    };
}

/** Bind a text surface and turn browser input into positional source edits. */
export function bindEditorInput(element, { onUpdate, onSelection, readValue, mapSelection = true,
    getSelection: readSelection = () => getSelection(element), clearSelection, beforeInput, keyDown } = {}) {
    if (!element?.addEventListener) throw new TypeError("An event-capable editor element is required.");
    if (typeof onUpdate !== "function") throw new TypeError("onUpdate must be a function.");
    const read = readValue || (() => typeof element.value === "string"
        ? element.value : String(element.textContent || ""));
    let previous = String(read() ?? "");
    let selectionBeforeInput = null;
    let selectionBeforeComposition = null;
    let composing = false;
    let inputQueue = Promise.resolve();
    const controller = new AbortController();
    const options = { signal: controller.signal };

    const reportError = error => element.dispatchEvent(new CustomEvent("editor-error", {
        bubbles: true, detail: { error }
    }));
    const handle = callback => (...args) => {
        try { Promise.resolve(callback(...args)).catch(reportError); }
        catch (error) { reportError(error); }
    };
    const eventSource = event => {
        const detail = event?.detail;
        const original = detail?.originalEvent;
        if (event.target !== element || !original || detail.document !== original.target?.ownerDocument ||
            detail.target !== original.target || original.type !== event.type) return event;
        return {
            originalEvent: original,
            type: original.type,
            target: detail.target,
            relatedTarget: detail.relatedTarget ?? original.relatedTarget,
            document: detail.document,
            inputType: original.inputType,
            data: original.data,
            editorSelection: original.editorSelection,
            dataTransfer: original.dataTransfer,
            clipboardData: original.clipboardData,
            isComposing: original.isComposing,
            cancelable: original.cancelable,
            defaultPrevented: original.defaultPrevented || event.defaultPrevented,
            key: original.key,
            shiftKey: original.shiftKey,
            ctrlKey: original.ctrlKey,
            altKey: original.altKey,
            metaKey: original.metaKey,
            getTargetRanges: original.getTargetRanges?.bind(original),
            preventDefault() {
                original.preventDefault();
                if (event !== original) event.preventDefault();
            }
        };
    };

    const captureSelection = event => {
        if (!mapSelection) return null;
        const captured = readSelection(event);
        if (captured?.then) {
            const pending = Promise.resolve(captured).then(selection => selection && { ...selection });
            pending.catch(() => {});
            return pending;
        }
        return captured && { ...captured };
    };
    const beforeinput = event => {
        selectionBeforeInput = captureSelection(event);
        // Cancellation must occur during native dispatch; input awaits the captured selection.
        const result = beforeInput?.(event, selectionBeforeInput);
        if (event.defaultPrevented) selectionBeforeInput = null;
        return result;
    };
    const keydown = event => {
        selectionBeforeInput = captureSelection(event);
        return keyDown?.(event, selectionBeforeInput?.then ? undefined : selectionBeforeInput);
    };
    const applyInput = async (event, sourceSelection, next) => {
        sourceSelection = await sourceSelection;
        next = String(await next ?? "");
        if (controller.signal.aborted || next === previous) return;
        const deletedLength = previous.length - next.length;
        if (deletedLength > 0 && sourceSelection && sourceSelection.start === sourceSelection.end) {
            if (event.inputType?.endsWith("Backward") && sourceSelection.start >= deletedLength)
                sourceSelection = { start: sourceSelection.start - deletedLength, end: sourceSelection.end };
            else if (event.inputType?.endsWith("Forward") && sourceSelection.end + deletedLength <= previous.length)
                sourceSelection = { start: sourceSelection.start, end: sourceSelection.end + deletedLength };
        }
        const change = textChange(previous, next, sourceSelection);
        previous = next;
        let update;
        try {
            update = onUpdate({ ...change, string: next });
        } catch (error) {
            element.dispatchEvent(new CustomEvent("editor-error", {
                bubbles: true, detail: { error }
            }));
            return;
        }
        await Promise.resolve(update).then(selection).catch(error => {
            element.dispatchEvent(new CustomEvent("editor-error", {
                bubbles: true, detail: { error }
            }));
        });
    };
    const input = (event, sourceSelection = event?.editorSelection ?? selectionBeforeInput) => {
        if (composing || controller.signal.aborted || event?.detail?.skip) return;
        selectionBeforeInput = null;
        // Read synchronous surfaces during this event. Only selection-dependent
        // readers need to wait for an asynchronous selection mapping.
        let captured;
        try {
            captured = sourceSelection?.then
                ? Promise.resolve(sourceSelection).then(selection => read(event, selection))
                : Promise.resolve(read(event, sourceSelection));
        } catch (error) {
            captured = Promise.reject(error);
        }
        captured.catch(() => {});
        inputQueue = inputQueue.then(() => applyInput(event, sourceSelection, captured)).catch(reportError);
        return inputQueue;
    };
    const selection = async () => {
        if (controller.signal.aborted) return;
        const current = await readSelection();
        if (!controller.signal.aborted) return onSelection?.(current);
    };
    element.addEventListener("keydown", handle(event => keydown(eventSource(event))), options);
    element.addEventListener("beforeinput", handle(event => beforeinput(eventSource(event))), options);
    element.addEventListener("input", handle(event => input(eventSource(event))), options);
    element.addEventListener("compositionstart", () => {
        composing = true;
        selectionBeforeComposition = captureSelection();
    }, options);
    element.addEventListener("compositionend", event => {
        event = eventSource(event);
        composing = false;
        const sourceSelection = selectionBeforeComposition;
        selectionBeforeComposition = null;
        queueMicrotask(handle(() => input({ inputType: "insertCompositionText", data: event.data }, sourceSelection)));
    }, options);
    element.addEventListener("select", handle(selection), options);
    element.addEventListener("keyup", handle(selection), options);
    element.addEventListener("pointerup", handle(selection), options);
    if (clearSelection) element.addEventListener("pointerdown", handle(clearSelection), options);

    return {
        setValue(value) { previous = String(value ?? ""); },
        disconnect() { controller.abort(); }
    };
}

export default createEditorEvents;
