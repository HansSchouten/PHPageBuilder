import { optimizePageStorage } from './page-storage-optimizer';
import { createPageTranslationSynchronizer } from './page-translation-synchronizer';
import { makeSwitchReport, describeSwitchError } from './language-switch-diagnostics';

// Capture the original language values before GrapesJS consumes rendered block
// HTML or any editor interaction can update window.pageBlocks.
let pageTranslationSynchronizer = createPageTranslationSynchronizer({
    initialVariants: window.pageBlocks || {},
    blockSettings: window.blockSettings || {},
    defaultOriginLanguage: Object.keys(window.languages || {})[0] || window.currentLanguage
});

// A UI-only class must not increment the GrapesJS change count. The iframe
// can also finish loading before the parent document's ready handler runs.
window.setWaiting = function(value) {
    const wrapper = window.editor.DomComponents.getWrapper().getEl();
    if (wrapper) wrapper.classList.toggle('gjs-waiting', value);
};

$(document).ready(function() {

    window.pageData = {};

    window.changesOffset = 0;
    window.onbeforeunload = confirmExit;
    function confirmExit() {
        let changesCount = window.editor.getModel().get('changesCount') - window.changesOffset;
        if (unsavedChanges || pendingRecovery || changesCount > 0) {
            return "Are you sure? There are unsaved changes.";
        }
    }

    /**
     * Save page on clicking save button.
     */
    $("#save-page").click(function() {
        saveAllTranslationsToServer();
    });

    /**
     * Save page on Ctrl + S.
     */
    $(document).bind("keydown", function(e){
        if(e.ctrlKey && e.which === 83) {
            e.preventDefault();
            if (busy || pendingRecovery) return false;
            // text-editor updates are not applied until focus is lost, so force GrapesJS update
            window.editor.store();

            saveAllTranslationsToServer();
            return false;
        }
    });

    // Saving and switching both replace pageBlocks. Never run them concurrently.
    let busy = false;
    let pendingRecovery = null;
    let sessionExpired = false;
    let unsavedChanges = false;
    let lastSwitchReport = null;

    function setBusy(value, saving = false) {
        busy = value;
        const locked = busy || !!pendingRecovery;
        $("#save-page").prop('disabled', locked).toggleClass('waiting', saving)
            .find('.spinner-border').toggleClass('d-none', !saving);
        $("#language-selector select").val(window.currentLanguage).prop('disabled', locked).selectpicker('refresh');
        window.setWaiting(locked);
        $('#phpb-retry').prop('disabled', busy);
    }

    function reportFailure(key, error, context = '') {
        if (error.sessionExpired || [401, 419].includes(error.status)) {
            sessionExpired = typeof window.phpbRefreshSession === 'function';
        }
        // Never include response HTML or page data in the notification.
        let detail = error.message || error.name;
        if (error.name && error.name !== 'Error') detail = error.name + ' · ' + detail;
        if (typeof error.status === 'number') {
            detail = error.status ? 'HTTP ' + error.status : 'Network / timeout';
            if ([401, 419].includes(error.status)) detail += ' · ' + window.translations['toastr-check-session'];
        }
        console.error('[PHPageBuilder]', context, detail, error.stack || '');
        const title = window.translations[key];
        const message = [title, context, detail !== title && '(' + detail + ')'].filter(Boolean).join(' ');
        window.toastr.error(message, null, {
            escapeHtml: true, timeOut: 12000, extendedTimeOut: 2000
        });
        showRecoveryActions();
    }

    function unexpectedResponse(response) {
        const login = /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(response);
        const error = new Error(window.translations[login ? 'toastr-check-session' : 'toastr-invalid-response']);
        error.sessionExpired = login;
        return error;
    }

    async function renderLanguage(language, blocks, trace) {
        const data = {...window.pageData, blocks: {[language]: blocks}};
        const startedAt = performance.now();
        const request = $.ajax({
            type: 'POST',
            url: window.renderLanguageVariantUrl,
            dataType: 'text',
            timeout: 60000,
            data: {data: JSON.stringify(data), language}
        });
        let response;
        try {
            response = await request;
        } finally {
            if (trace) trace.requestMs = Math.round(performance.now() - startedAt);
        }
        if (trace) {
            trace.stage = 'validate render response';
            trace.renderStatus = request.status;
        }
        let result;
        try {
            result = JSON.parse(response);
        } catch (error) {
            throw unexpectedResponse(response);
        }
        if (!result || !Object.prototype.hasOwnProperty.call(result, 'dynamicBlocks') ||
            typeof result.dynamicBlocks !== 'object') {
            throw unexpectedResponse(response);
        }
        // The renderer returns null for an empty page. For a populated page
        // require every stored placeholder before clearing the live canvas.
        const rendered = result.dynamicBlocks || {};
        for (const id of expectedBlockIds(data.components)) {
            if (!rendered[id] || typeof rendered[id].html !== 'string' || !rendered[id].html.trim()) {
                throw new Error(window.translations['toastr-missing-block'] + ' ' + id);
            }
        }
        return rendered;
    }

    function expectedBlockIds(components) {
        const ids = [];
        function visit(item) {
            if (Array.isArray(item)) item.forEach(visit);
            else if (item && item.tagName === 'phpb-block') ids.push(item.attributes.id);
            else if (item && item.components) visit(item.components);
        }
        visit(components);
        return ids;
    }

    async function activateRenderedLanguage(language, rendered, savedContainers, trace) {
        // Activation consumes the rendered HTML. Keep the serialized source
        // available even if rebuilding that language fails too.
        window.pageBlocks = {...window.pageBlocks, [language]: rendered};
        window.contentContainerComponents = JSON.parse(JSON.stringify(window.pageData.components));
        await new Promise((resolve, reject) => {
            window.activateLanguage(language, error => error ? reject(error) : resolve(), savedContainers, trace);
        });
        if (trace) trace.stage = 'verify mounted blocks';
        const containers = window.editor.getWrapper().find('[phpb-content-container]');
        if (containers.length !== window.pageData.components.length) {
            throw new Error('Canvas: ' + containers.length + '/' + window.pageData.components.length + ' containers');
        }
        const mounted = new Set();
        function collect(component) {
            mounted.add(component.get('block-id'));
            component.components().each(collect);
        }
        containers.forEach(collect);
        for (const id of expectedBlockIds(window.pageData.components)) {
            if (!mounted.has(id)) throw new Error(window.translations['toastr-missing-block'] + ' ' + id);
        }
    }

    // Keep both the live, rendered components and the portable page data.
    // Export only the portable page data, never the rendered editor or scripts.
    function capturePage(language, blocks) {
        const containers = window.editor.getWrapper().find('[phpb-content-container]');
        return {
            language,
            page: JSON.stringify({...window.pageData, blocks}),
            components: JSON.stringify(containers.map(container => container.components())),
            styles: JSON.stringify(window.editor.getStyle()),
            scripts: {...window.customBuilderScripts}
        };
    }

    async function restorePage(snapshot, diagnostics) {
        const {language, page, styles, components, scripts} = snapshot;
        window.currentLanguage = language;
        const {blocks, ...data} = JSON.parse(page);
        window.pageData = data;
        window.pageBlocks = blocks;
        try {
            window.customBuilderScripts = {...scripts};
            window.editor.setStyle(JSON.parse(styles));
            try {
                // Restore without another render request, even when offline.
                await activateRenderedLanguage(language, blocks[language], JSON.parse(components));
                if (diagnostics) diagnostics.recovery = 'restored locally';
            } catch (localError) {
                if (diagnostics) diagnostics.localRestoreError = describeSwitchError(localError);
                console.warn('[PHPageBuilder] Local restore', localError);
                const rendered = await renderLanguage(language, blocks[language]);
                window.editor.setStyle(JSON.parse(styles));
                await activateRenderedLanguage(language, rendered);
                if (diagnostics) diagnostics.recovery = 'restored from server';
            }
            pendingRecovery = null;
        } catch (error) {
            if (diagnostics) {
                diagnostics.recovery = 'failed';
                diagnostics.restoreError = describeSwitchError(error);
            }
            window.pageBlocks = blocks;
            pendingRecovery = snapshot;
            reportFailure('toastr-recovery-failed', error, language);
        }
    }

    async function refreshSession() {
        if (!sessionExpired) return;
        if (!await window.phpbRefreshSession()) {
            throw new Error(window.translations['toastr-check-session']);
        }
        sessionExpired = false;
        showRecoveryActions();
    }

    // A retry only restores the editor. Never replay a previous save request.
    async function retryRecovery() {
        if (busy || (!pendingRecovery && !sessionExpired)) return;
        setBusy(true);
        try {
            await refreshSession();
            if (pendingRecovery) await restorePage(pendingRecovery);
            if (!pendingRecovery) {
                showRecoveryActions();
                window.toastr.success(window.translations['toastr-editor-ready']);
            }
        } catch (error) {
            reportFailure('toastr-check-session', error);
        } finally {
            setBusy(false);
        }
    }

    $(window).on('online', retryRecovery).on('focus', function() {
        if (sessionExpired) retryRecovery();
    });

    function showRecoveryActions() {
        $('#phpb-recovery').remove();
        if (!pendingRecovery && !sessionExpired && !lastSwitchReport) return;
        const labels = window.translations;
        const panel = $('<div id="phpb-recovery" role="alert" class="alert alert-warning shadow position-fixed">')
            .css({bottom: 12, left: 12, maxWidth: 'min(450px, 94vw)', zIndex: 1055}).appendTo('body');
        if (pendingRecovery) {
            $('<p class="mb-2">').text(labels['toastr-recovery-failed']).appendTo(panel);
        }
        if (sessionExpired) {
            $('<p class="mb-2">').text(labels['toastr-check-session']).appendTo(panel);
            if (window.phpbLoginUrl) {
                $('<a class="btn btn-sm btn-primary mr-2" target="_blank" rel="noopener">')
                    .attr('href', window.phpbLoginUrl).text(labels['recovery-login']).appendTo(panel);
            }
        }
        if (pendingRecovery || sessionExpired) {
            $('<button type="button" id="phpb-retry" class="btn btn-sm btn-dark mr-2">')
                .text(labels['recovery-retry']).on('click', retryRecovery).appendTo(panel);
        }
        if (pendingRecovery) {
            $('<button type="button" id="phpb-backup" class="btn btn-sm btn-outline-dark">')
                .text(labels['recovery-download']).on('click', function() {
                    const file = new Blob([pendingRecovery.page], {type: 'application/json'});
                    const link = document.createElement('a');
                    link.href = URL.createObjectURL(file);
                    link.download = 'pagebuilder-' + pendingRecovery.language + '-' + Date.now() + '.json';
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
                }).appendTo(panel);
        }
        if (lastSwitchReport) {
            const copy = $('<button type="button" class="btn btn-sm btn-outline-dark mr-2">')
                .text(labels['switch-report-copy']).appendTo(panel);
            copy.on('click', async function() {
                const text = JSON.stringify(lastSwitchReport, null, 2);
                try {
                    await navigator.clipboard.writeText(text);
                    copy.text(labels['switch-report-copied']);
                } catch (_) {
                    // Clipboard access may be disabled in Safari or on HTTP.
                    let field = panel.find('textarea');
                    if (!field.length) field = $('<textarea readonly rows="5" class="form-control mt-2">')
                        .attr('aria-label', labels['switch-report-copy']).appendTo(panel);
                    field.val(text).trigger('focus').trigger('select');
                }
            });
            $('<button type="button" class="close"><span aria-hidden="true">&times;</span></button>')
                .attr('aria-label', labels['switch-report-dismiss']).on('click', function() {
                    lastSwitchReport = null;
                    showRecoveryActions();
                }).appendTo(panel);
        }
    }

    window.switchLanguage = async function(newLanguage, callback) {
        const source = window.currentLanguage;
        if (busy || pendingRecovery || source === newLanguage) {
            $("#language-selector select").val(source).selectpicker('refresh');
            if (callback) callback(false);
            return;
        }

        setBusy(true);
        let synchronization, snapshot;
        let success = false;
        const context = source + ' → ' + newLanguage;
        const trace = {from: source, to: newLanguage, stage: 'check session'};
        try {
            await refreshSession();
            trace.stage = 'serialize source language';
            await saveCurrentTranslationLocally();
            unsavedChanges = unsavedChanges || window.editor.getModel().get('changesCount') > window.changesOffset;
            trace.stage = 'synchronize translations';
            synchronization = synchronizeCurrentLanguageToAllVariants();
            trace.stage = 'request target language';
            const rendered = await renderLanguage(newLanguage, window.pageBlocks[newLanguage], trace);
            trace.stage = 'capture source canvas';
            snapshot = capturePage(source, synchronization.before);
            trace.stage = 'activate target canvas';
            await activateRenderedLanguage(newLanguage, rendered, undefined, trace);
            trace.stage = 'commit translation checkpoint';
            commitTranslationCheckpoint(source);
            success = true;
        } catch (error) {
            lastSwitchReport = makeSwitchReport(trace, error);
            lastSwitchReport.recovery = 'source canvas retained';
            if (synchronization) rollbackLanguageSynchronization(synchronization);
            if (snapshot) await restorePage(snapshot, lastSwitchReport);
            reportFailure('toastr-switching-language-failed', error, context);
        } finally {
            setBusy(false);
        }
        if (callback) callback(success);
    };

    /**
     * Synchronize shared data plus origin-owned localized values to every
     * variant. The returned snapshot makes the operation transactional when
     * the following request fails.
     */
    function synchronizeCurrentLanguageToAllVariants() {
        // The merger returns detached data, so retaining the old object is
        // enough for rollback and avoids cloning a large page an extra time.
        let before = window.pageBlocks;
        let merged = pageTranslationSynchronizer.synchronize(
            window.pageBlocks,
            window.currentLanguage
        );

        window.pageBlocks = merged.variants;
        window.lastLanguageMergeConflicts = merged.conflicts;

        return {before: before};
    }

    function rollbackLanguageSynchronization(synchronization) {
        window.pageBlocks = synchronization.before;
        window.lastLanguageMergeConflicts = [];
    }

    /**
     * Accept the active language after a successful request as its next merge
     * baseline. Per-block origins determine which values it may propagate.
     */
    function commitTranslationCheckpoint(language = window.currentLanguage) {
        pageTranslationSynchronizer.commitSourceBaseline(
            window.pageBlocks,
            language
        );
    }

    /**
     * Store the current language locally for later use.
     */
    async function saveCurrentTranslationLocally() {
        // Let the waiting indicator paint before cloning the editor.
        await new Promise(resolve => setTimeout(resolve, 200));
        const language = window.currentLanguage;
        const containers = window.editor.getWrapper().find('[phpb-content-container]');
        if (!containers.length) throw new Error('Canvas: 0 containers');

        // Build the complete snapshot before publishing any changes. A clone
        // or serialization error must leave the previous variant intact.
        const storedPage = getContainersContentInStorageFormat(containers);
        const variant = {};
        storedPage.containers.forEach(container => Object.assign(variant, container.blocks));
        pageTranslationSynchronizer.prepareSerializedVariant(variant, window.pageBlocks[language] || {}, language);
        window.pageData = {
            html: storedPage.containers.map(container => container.html),
            components: storedPage.containers.map(container => container.components),
            style: storedPage.style,
            css: storedPage.css
        };
        window.pageBlocks[language] = variant;
        window.contentContainerComponents = window.pageData.components;
    }

    /**
     * Serialize the current editor state and return the editable HTML blocks
     * with the same paths that are used in pagebuilder storage.
     *
     * The callback form is intentional: the normal translation serializer
     * must finish before an AI request can safely read the current content.
     */
    window.prepareCurrentPageForAi = function(callback) {
        if (busy || pendingRecovery) return callback(null);
        saveCurrentTranslationLocally().then(function() {
            let blocks = [];
            collectHtmlBlocksForAi(
                window.pageBlocks[window.currentLanguage] || {},
                [],
                blocks
            );

            callback({
                language: window.currentLanguage,
                blocks: blocks
            });
        }, function(error) {
            reportFailure('toastr-saving-failed', error);
            callback(null);
        });
    };

    function collectHtmlBlocksForAi(blocks, path, result) {
        if (! blocks || typeof blocks !== 'object') {
            return;
        }

        Object.keys(blocks).forEach(function(blockId) {
            let block = blocks[blockId];
            if (! block || typeof block !== 'object') {
                return;
            }

            let blockPath = path.concat([String(blockId)]);
            let isHtml = block.is_html === true || block.is_html === 'true';
            if (isHtml && typeof block.html === 'string') {
                result.push({
                    path: blockPath,
                    html: block.html
                });
            }

            if (block.blocks && typeof block.blocks === 'object') {
                collectHtmlBlocksForAi(
                    block.blocks,
                    blockPath.concat(['blocks']),
                    result
                );
            }
        });
    }

    /**
     * Apply the server's validated HTML replacements to the current language
     * and render the active canvas again. The ordinary Save action remains the
     * only operation that writes the result to the database.
     */
    function renderAiLanguageVariant(language, variant, callback) {
        if (! window.renderLanguageVariantUrl || ! window.pageData) {
            callback(false, 'De pagina kon na de AI-wijziging niet opnieuw worden geladen.');
            return;
        }

        let data = Object.assign({}, window.pageData, {
            blocks: {[language]: variant}
        });

        $.ajax({
            type: 'POST',
            url: window.renderLanguageVariantUrl,
            dataType: 'json',
            data: {
                data: JSON.stringify(data),
                language: language
            }
        }).done(function(response) {
            if (! response || ! response.dynamicBlocks) {
                callback(false, 'De pagina kon na de AI-wijziging niet opnieuw worden geladen.');
                return;
            }

            window.pageBlocks[language] = response.dynamicBlocks;
            window.activateLanguage(language);
            callback(true);
        }).fail(function(xhr) {
            let message = xhr && xhr.responseJSON && xhr.responseJSON.message
                ? xhr.responseJSON.message
                : 'De pagina kon na de AI-wijziging niet opnieuw worden geladen.';
            callback(false, message);
        });
    }

    window.applyAiPageHtmlBlocks = function(htmlBlocks, language, callback) {
        if (busy || pendingRecovery) return false;
        language = language || window.currentLanguage;
        let variant = window.pageBlocks[language];
        if (! variant || ! Array.isArray(htmlBlocks)) {
            return false;
        }

        let replacements = [];
        htmlBlocks.forEach(function(item) {
            if (! item || ! Array.isArray(item.path) || typeof item.html !== 'string') {
                return;
            }

            let block = variant;
            for (let index = 0; index < item.path.length; index++) {
                let pathPart = String(item.path[index]);
                if (! block || typeof block !== 'object' || ! Object.prototype.hasOwnProperty.call(block, pathPart)) {
                    return;
                }
                block = block[pathPart];
            }

            if (! block || typeof block !== 'object') {
                return;
            }

            replacements.push({block: block, html: item.html});
        });

        if (replacements.length !== htmlBlocks.length) {
            return false;
        }

        replacements.forEach(function(replacement) {
            replacement.block.html = replacement.html;
        });

        window.pageBlocks[language] = variant;

        let markAsChanged = function() {
            if (window.editor && window.editor.getModel) {
                let changesCount = window.editor.getModel().get('changesCount') || 0;
                window.editor.getModel().set('changesCount', changesCount + 1);
                window.changesOffset = changesCount;
            }
        };

        if (language === window.currentLanguage && typeof window.activateLanguage === 'function') {
            renderAiLanguageVariant(language, variant, function(success, message) {
                if (success) {
                    markAsChanged();
                }
                if (callback) {
                    callback(success, message);
                }
            });
        } else {
            markAsChanged();
            if (callback) {
                callback(true);
            }
        }

        return true;
    };

    /**
     * Remove all page blocks that are never referred to.
     */
    function removeOldPageBlocks(pageBlocks) {
        let htmlString = JSON.stringify(window.pageData.html);

        let pageBlocksCleaned = {};
        $.each(pageBlocks, (languageCode, languagePageBlocks) => {
            let blockStrings = {};
            $.each(languagePageBlocks, (blockId, blockData) => {
                blockStrings[blockId] = JSON.stringify(blockData);
            });

            let filteredLanguagePageBlocks = {};
            $.each(languagePageBlocks, (blockId, blockData) => {
                if (htmlString.includes(blockId)) {
                    filteredLanguagePageBlocks[blockId] = blockData;
                    return true; // continue
                }
                $.each(blockStrings, (otherBlockId, otherBlockString) => {
                    if (otherBlockString.includes(blockId)) {
                        filteredLanguagePageBlocks[blockId] = blockData;
                        return false; // break
                    }
                });
            });
            pageBlocksCleaned[languageCode] = filteredLanguagePageBlocks;
        });
        return pageBlocksCleaned;
    }

    /**
     * Remove AI styles left behind by older AI blocks that rendered their
     * <style> tag as a sibling instead of keeping it inside the block root.
     * GrapesJS' normal style cleanup only sees CSS Composer rules, not these
     * inline HTML style components.
     */
    function removeOrphanedAiContentStyles(roots) {
        let activeScopes = {};
        let rootSet = new Set(roots);

        function collectActiveScopes(component) {
            let tagName = (component.get('tagName') || '').toLowerCase();
            if (tagName !== 'style' && typeof component.getClasses === 'function') {
                let classes = component.getClasses();
                if (classes.indexOf('ai-content-block') !== -1) {
                    let attributes = typeof component.getAttributes === 'function'
                        ? component.getAttributes()
                        : component.attributes.attributes || {};
                    if (attributes.id) {
                        activeScopes[attributes.id] = true;
                    }
                }
            }

            let components = component.get('components');
            if (components) {
                components.each(collectActiveScopes);
            }
        }

        function removeOrphanedStyles(component) {
            let children = component.get('components');
            if (! children) {
                return;
            }

            children.models.slice().forEach(function(child) {
                let tagName = (child.get('tagName') || '').toLowerCase();
                if (tagName !== 'style') {
                    removeOrphanedStyles(child);
                    return;
                }

                let holder = document.createElement('div');
                holder.innerHTML = child.toHTML();
                let styleElement = holder.querySelector('style');
                let scope = styleElement ? styleElement.getAttribute('data-ai-content-style') : '';
                if (! scope || activeScopes[scope]) {
                    return;
                }

                let parent = child.parent();
                let parentIsGeneratedStyleWrapper = parent
                    && ! rootSet.has(parent)
                    && (parent.get('tagName') || '').toLowerCase() === 'div'
                    && typeof parent.getClasses === 'function'
                    && parent.getClasses().some(function(className) {
                        return /^ID[A-Z0-9]{10,}$/i.test(className);
                    })
                    && parent.get('components').length === 1;

                child.remove();
                if (parentIsGeneratedStyleWrapper) {
                    parent.remove();
                }
            });
        }

        roots.forEach(collectActiveScopes);
        roots.forEach(removeOrphanedStyles);
    }

    /**
     * Save the data of all translation variants on the server.
     */
    async function saveAllTranslationsToServer() {
        if (busy || pendingRecovery) return;
        setBusy(true, true);
        let synchronization;
        try {
            await refreshSession();
            await saveCurrentTranslationLocally();
            synchronization = synchronizeCurrentLanguageToAllVariants();
            const data = {...window.pageData, blocks: removeOldPageBlocks(window.pageBlocks)};
            const response = await $.ajax({
                type: 'POST',
                url: $("#save-page").data('url'),
                dataType: 'text',
                data: {data: JSON.stringify(data)}
            });

            // The store endpoint returns an empty body. A redirect to a login
            // form can also return HTTP 200, but must never confirm a save.
            if (response && response.trim()) throw unexpectedResponse(response);
            window.pageBlocks = data.blocks;
            commitTranslationCheckpoint();
            unsavedChanges = false;
            window.changesOffset = window.editor.getModel().get('changesCount');
            window.toastr.success(window.translations['toastr-changes-saved']);
        } catch (error) {
            if (synchronization) rollbackLanguageSynchronization(synchronization);
            reportFailure('toastr-saving-failed', error);
        } finally {
            setBusy(false);
        }
    }

    /**
     * Get the given component in storage format (in context of its container with all siblings removed).
     *
     * @param component
     */
    window.getComponentDataInStorageFormat = function(component) {
        return withIsolatedComponentIds(function() {
            // Work with detached clones only. Appending the live component model
            // could otherwise move it or expose it to storage cleanup.
            let clones = cloneComponentsForStorage([component.parent(), component]);
            let container = clones[0];
            let componentClone = clones[1];

            // Remove all component's siblings since we only want to return the
            // selected component in storage format.
            container.get('components').reset();
            container.append(componentClone);

            let storedPage = optimizeAndSerializeStorageContainers([container]);
            let data = storedPage.containers[0];

            return {
                html: data.html,
                css: storedPage.css,
                components: data.components,
                blocks: data.blocks,
                style: storedPage.style,
            };
        });
    };

    /**
     * Clone, optimize and serialize page content without touching the component
     * models currently mounted in the GrapesJS editor.
     */
    function getContainersContentInStorageFormat(containers) {
        return withIsolatedComponentIds(function() {
            return optimizeAndSerializeStorageContainers(cloneComponentsForStorage(containers));
        });
    }

    /**
     * Optimize detached containers and serialize them while GrapesJS' live ID
     * registry is still hidden. Placeholder IDs can therefore never receive an
     * automatic -2 suffix because their live equivalents exist in the editor.
     */
    function optimizeAndSerializeStorageContainers(storageContainers) {
        let contentRoots = [];

        // This historical inline-style cleanup also runs on detached storage
        // clones, never on components mounted in the editor.
        removeOrphanedAiContentStyles(storageContainers);

        storageContainers.forEach(function(container) {
            let components = container.get('components');
            if (components && Array.isArray(components.models)) {
                components.models.forEach(function(component) {
                    contentRoots.push(component);
                });
            }
        });

        let optimized = optimizePageStorage({
            contentRoots: contentRoots,
            styleComponents: window.editor.getStyle(),
            // Other languages may contain block-local CSS or JavaScript that
            // refers to the shared style identifier. It is read only and is
            // never interpreted or rewritten by the optimizer.
            additionalCode: window.pageBlocks
        });

        return {
            containers: storageContainers.map(serializeStorageContainer),
            style: optimized.style,
            css: optimized.css
        };
    }

    /**
     * Temporarily hide GrapesJS' live ID registry for the complete storage
     * operation and restore that exact registry even when storage preparation
     * throws an error.
     */
    function withIsolatedComponentIds(callback) {
        let componentReferences = window.editor.DomComponents.componentsById;
        // Storage replaces nested clones with placeholders. Remember their
        // class collections before they disappear from the detached tree.
        const cloneClasses = [];
        function rememberClasses(component) {
            if (window.phpbCloningComponent) cloneClasses.push(component.get('classes'));
        }
        window.editor.on('component:create', rememberClasses);
        window.editor.DomComponents.componentsById = [];

        try {
            return callback();
        } finally {
            window.editor.DomComponents.componentsById = componentReferences;
            window.editor.off('component:create', rememberClasses);
            // Unsubscribe the discarded clones from shared CSS selectors.
            cloneClasses.forEach(classes => classes.reset([], {silent: true}));
        }
    }

    function cloneComponentsForStorage(components) {
        let componentList = Array.isArray(components)
            ? components
            : (components && Array.isArray(components.models) ? components.models : []);

        return componentList.map(function(component) {
            return window.cloneComponent(component);
        });
    }

    /**
     * Convert one already-cleaned clone to the persisted page format.
     */
    function serializeStorageContainer(container) {
        let blocksData = replaceDynamicBlocksWithPlaceholders(container).blocks;
        let html = window.html_beautify(getContainerHtml(container));
        let components = JSON.parse(JSON.stringify(container.get('components')));

        return {
            html: html,
            components: components,
            blocks: blocksData
        };
    }

    /**
     * Return the html representation of the contents of the given container.
     *
     * @param container
     */
    function getContainerHtml(container) {
        let html = '';
        container.get('components').forEach(component => html += component.toHTML());
        let htmlDom = $("<container>" + html + "</container>");
        // replace phpb-block elements with shortcode
        htmlDom.find('phpb-block').each(function() {
            $(this).replaceWith('[block slug="' + $(this).attr('slug') + '" id="' + $(this).attr('id') + '"]');
        });
        return htmlDom.html();
    }

    /**
     * Return the html representation of the given component.
     *
     * @param component
     */
    function getComponentHtml(component) {
        let htmlDom = $("<container>" + component.toHTML() + "</container>");
        // replace phpb-block elements with shortcode
        htmlDom.find('phpb-block').each(function() {
            $(this).replaceWith('[block slug="' + $(this).attr('slug') + '" id="' + $(this).attr('id') + '"]');
        });
        return htmlDom.html();
    }

    /**
     * Replace all blocks with is-html === false with a <phpb-block> component that contains all block attributes.
     *
     * @param component
     * @param parentIsDynamic
     * @param parentIsHtmlInsideDynamic
     */
    function replaceDynamicBlocksWithPlaceholders(component, parentIsDynamic = false, parentIsHtmlInsideDynamic = false) {
        // data structure to be filled with the data of nested blocks via recursive calls
        let data = {
            current_block: {settings: {}, blocks: {}, html: "", is_html: false},
            blocks: {}
        };

        // update variables for passing context to the recursive calls on child components
        let newParentIsDynamic = parentIsDynamic;
        let newParentIsHtmlInsideDynamic = parentIsHtmlInsideDynamic;
        if (component.attributes['block-id'] !== undefined) {
            if (component.attributes['is-html'] === 'false') {
                newParentIsDynamic = true;
                newParentIsHtmlInsideDynamic = false;
            } else if (parentIsDynamic) {
                newParentIsDynamic = false;
                newParentIsHtmlInsideDynamic = true;
            }
        }

        // depth-first recursive call for replacing nested blocks (the deepest blocks are handled first)
        component.get('components').forEach(function(childComponent) {
            let childData = replaceDynamicBlocksWithPlaceholders(childComponent, newParentIsDynamic, newParentIsHtmlInsideDynamic);

            // update data object with child data
            for (let key in childData.current_block.blocks) { data.current_block.blocks[key] = childData.current_block.blocks[key]; }
            for (let key in childData.blocks) { data.blocks[key] = childData.blocks[key]; }
        });

        // if the method is called with a cloned container (which does not have a parent), this top-level component does not need any changes
        if (! component.parent()) {
            return data;
        }

        // if the component is not a block, no replacements need to be done
        if (component.attributes['block-id'] === undefined) {
            return data;
        }

        // do the actual replacement of this component with a placeholder component
        if (component.attributes['is-html'] === 'true') {
            if (parentIsDynamic) {
                // the full html content of html blocks directly inside a dynamic block should be stored in parent context using its block-id,
                // this is important because a dynamic block defines block ids and this can collide with block ids hardcoded in other dynamic blocks
                data.current_block['blocks'][component.attributes['block-id']] = {settings: {}, blocks: {}, html: window.html_beautify(getComponentHtml(component)), is_html: true};
            } else {
                // html blocks outside direct context of dynamic blocks should be stored as a block itself

                // store the block's style-identifier
                // this will be used as class in a wrapper around the dynamic block to give the block its styling
                if (component.attributes['style-identifier'] !== undefined) {
                    data.current_block['settings']['attributes'] = {'style-identifier': component.attributes['style-identifier']};
                }

                // replace this html component by a shortcode with a unique id
                let instanceId = component.attributes['block-id'];
                if (! component.attributes['block-id'].startsWith('ID')) {
                    instanceId = generateId();
                }

                component.replaceWith({
                    tagName: 'phpb-block',
                    attributes: {
                        slug: component.attributes['block-slug'],
                        id: instanceId
                    }
                });

                // store the block data globally in the blocks array
                data.blocks[instanceId] = {settings: data.current_block['settings'], blocks: {}, html: window.html_beautify(getComponentHtml(component)), is_html: true};
                data.current_block = {settings: {}, blocks: {}, html: "", is_html: false};
            }
        } else {
            // store the attributes set to this block using traits in the settings side panel
            let attributes = {};
            component.get('traits').each(function(trait) {
                attributes[trait.get('name')] = trait.getTargetValue();
            });
            data.current_block['settings']['attributes'] = attributes;

            // store the block's style-identifier
            // this will be used as class in a wrapper around the dynamic block to give the block its styling
            if (component.attributes['style-identifier'] !== undefined) {
                data.current_block['settings']['attributes']['style-identifier'] = component.attributes['style-identifier'];
            }

            // Keep the slug as transient metadata on the detached storage
            // object. WeakMap data is never serialized or written to the live
            // GrapesJS component tree.
            pageTranslationSynchronizer.registerSerializedBlock(
                data.current_block,
                component.attributes['block-slug']
            );

            // replace this dynamic component by a shortcode with a unique id
            let instanceId = component.attributes['block-id'];
            if (! component.attributes['block-id'].startsWith('ID')) {
                instanceId = generateId();
            }
            component.replaceWith({
                tagName: 'phpb-block',
                attributes: {
                    slug: component.attributes['block-slug'],
                    id: instanceId
                }
            });

            // store data.current_block data inside data.blocks with the unique id we just generated
            if (parentIsDynamic) {
                // inside a dynamic block, the block data is passed to the context of its parent block (so current_block is used)
                let currentBlockForParent = {settings: {}, blocks: {}, html: "", is_html: false};
                currentBlockForParent['blocks'][component.attributes['block-id']] = data.current_block;
                data.current_block = currentBlockForParent;
            } else {
                // outside dynamic blocks, the block data is globally stored in the blocks array
                data.blocks[instanceId] = data.current_block;
                data.current_block = {settings: {}, blocks: {}, html: "", is_html: false};
            }
        }

        return data;
    }

    /**
     * Generate a unique id string.
     *
     * Based on: https://gist.github.com/gordonbrander/2230317
     */
    let counter = 0;
    function generateId() {
        return 'ID' + (Date.now().toString(36)
            + Math.random().toString(36).substr(2, 5) + counter++).toUpperCase();
    }

});
