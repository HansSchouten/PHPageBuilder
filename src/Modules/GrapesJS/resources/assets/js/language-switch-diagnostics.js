// Only retain technical context for errors. Component models can contain the
// entire page and must never be attached to a support report.
const blocksByError = new WeakMap();
const scriptUrl = document.currentScript && document.currentScript.src;
const assetVersion = scriptUrl && new URL(scriptUrl).searchParams.get('v');

function identifier(value) {
    return typeof value === 'string' && /^[\w./-]{1,100}$/.test(value) ? value : undefined;
}

export function noteBlockFailure(error, component, operation) {
    if (!error || typeof error !== 'object') return;
    const context = blocksByError.get(error) || {operation};
    blocksByError.set(error, context);
    if (context.block) return;
    for (let depth = 0; component && depth < 32; depth++) {
        const model = component.attributes || {};
        const attrs = model.attributes || {};
        const wrapper = model.tagName === 'phpb-block';
        const slug = identifier(model['block-slug'] || attrs['block-slug'] || (wrapper && attrs.slug));
        const id = identifier(model['block-id'] || attrs['block-id'] || (wrapper && attrs.id));
        if (slug || id) {
            context.block = {slug, id};
            return;
        }
        component = typeof component.parent === 'function' && component.parent();
    }
}

function stackLocations(stack) {
    // Both Safari (name@URL:line:column) and Chromium (at name (URL:line:column)).
    // Drop origins, paths, query strings and any exception text in the stack.
    const locations = [];
    for (const line of String(stack || '').split('\n')) {
        const match = line.match(/(?:^|[@(\s])(https?:\/\/[^\s]+?):(\d+):(\d+)\)?$/);
        if (!match) continue;
        try {
            const name = new URL(match[1]).pathname.split('/').pop();
            const file = /^[\w.-]+\.js$/.test(name) ? name : 'document';
            locations.push(file + ':' + match[2] + ':' + match[3]);
        } catch (_) { /* A nonstandard frame can be omitted. */ }
        if (locations.length === 8) break;
    }
    return locations;
}

export function describeSwitchError(error) {
    const message = String(error.message || '');
    const labels = window.translations;
    const missing = (labels['toastr-missing-block'] || '') + ' ';
    // Only copy known messages or the name of a JS property. Arbitrary
    // exceptions (especially JSON parser errors) may quote the page or response.
    let reason;
    if (error.sessionExpired) reason = 'session expired';
    else if (error.status === 0) {
        if (error.statusText === 'timeout') reason = 'request timeout';
        else if (['abort', 'canceled'].includes(error.statusText)) reason = 'request aborted';
        else reason = 'no HTTP response';
    } else if (message === labels['toastr-invalid-response']) reason = 'invalid render response';
    else if (message === labels['toastr-check-session']) reason = 'session check failed';
    else if (message.startsWith(missing) && identifier(message.slice(missing.length))) reason = message;
    else if (/^Canvas(?: timeout|: [0-9/]+ containers)$/.test(message)) reason = message;
    else {
        const property = message.match(/reading ['"](\w+)['"]|evaluating ['"][\w$.]+\.(\w+)['"]/);
        if (property) reason = 'reading property ' + (property[1] || property[2]);
    }
    return {
        error: identifier(error.name) || (typeof error.status === 'number' ? 'HTTP' : 'Error'),
        reason, httpStatus: typeof error.status === 'number' ? error.status : undefined,
        ...blocksByError.get(error),
        stack: stackLocations(error.stack)
    };
}

export function makeSwitchReport(trace, error) {
    let page;
    try {
        page = new URL(window.renderLanguageVariantUrl, location.href).searchParams.get('page');
    } catch (_) { /* A malformed render URL can itself be the cause of the failure. */ }
    return {
        timeUTC: new Date().toISOString(),
        page: /^\d+$/.test(page) ? page : undefined,
        appVersion: /^\d+$/.test(assetVersion) ? assetVersion : undefined,
        browser: navigator.userAgent,
        ...trace,
        failure: describeSwitchError(error)
    };
}
