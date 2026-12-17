import { noteBlockFailure } from './language-switch-diagnostics';

(function() {

    const textEditableTags = [
        'h1','h2','h3','h4','h5','h6','h7',
        'p','small','b','strong','i','em','label','button',
        'ol','ul','li','table'
    ];

    // Preserve rich text on the first parse. By the time restrictEditAccess
    // runs, GrapesJS has already moved inline styles to temporary ID rules.
    window.phpbShouldPreserveTextHtml = function(element) {
        if (!textEditableTags.includes(element.localName) || !element.querySelector('[style]')) {
            return false;
        }

        const block = element.closest('phpb-block');
        return block && block.getAttribute('is-html') === 'true'
            && !element.matches('[phpb-blocks-container], [phpb-content-container]')
            && !element.querySelector('phpb-block, [phpb-blocks-container], [phpb-content-container], script');
    };

    /**
     * After loading GrapesJS, add all theme blocks and activate the editable blocks in the main language.
     */
    function afterGrapesJSLoaded() {
        setupThemeBlockThumbsLazyLoading();
        addThemeBlocks();

        // add page injection script with page-loaded event to the end of the body tag of initialComponents,
        // which contains the html structure of the used layout file. And add script that starts all external scripts
        let scriptTag = document.createElement("script");
        scriptTag.type = "text/javascript";
        scriptTag.src = window.injectionScriptUrl;
        let fullScript = scriptTag.outerHTML + '<script>' + startFirstScript.toString() + startFirstScript.name + '()</script>';
        window.initialComponents = window.initialComponents.replace('</body>', fullScript + '</body>');

        $.each(window.languages, (languageCode, languageTranslation) => {
            if (window.pageBlocks[languageCode] === null) {
                window.pageBlocks[languageCode] = {};
            }
        });

        activateLanguage(window.currentLanguage);
    }

    /**
     * GrapesJS wraps each external script with a start[number]Start() method,
     * which needs to be called on switching language.
     */
    function startFirstScript() {
        let scriptTags = document.querySelectorAll("script");
        for (let i = 0; i < scriptTags.length; i++) {
            let node = scriptTags[i];
            if (node.innerHTML.startsWith('var script')) {
                let beforeEquals = node.innerHTML.split('=')[0];
                let scriptNumber = parseInt(beforeEquals.replace('var script', ''));
                if (Number.isInteger(scriptNumber)) {
                    let startScriptMethodName = 'script' + scriptNumber + 'Start';
                    if (typeof window[startScriptMethodName] === 'function') {
                        if (scriptNumber !== 0) {
                            window[startScriptMethodName]();
                        }
                        return false;
                    }
                }
            }
        }
    }

    /**
     * Setup lazy loading for theme block thumbnails avoiding large number of thumb image requests on pagebuilder load.
     */
    function setupThemeBlockThumbsLazyLoading() {
        if (! ("IntersectionObserver" in window)) {
            return;
        }

        window.initLazyLoading = function() {
            var lazyBackgroundObserver = new IntersectionObserver(function(entries, observer) {
                entries.forEach(function(entry) {
                    if (entry.isIntersecting) {
                        entry.target.classList.add("bg-in-view");
                        lazyBackgroundObserver.unobserve(entry.target);
                        // when loading the second swiper slide load all others
                        if (entry.target.dataset && parseInt(entry.target.dataset.swiperSlideIndex) > 0) {
                            entry.target.parentElement.classList.add('children-in-view');
                        }
                    }
                });
            });

            var newLazyBackgrounds = [].slice.call(document.querySelectorAll(".block-thumb:not(.bg-observing)"));
            newLazyBackgrounds.forEach(function(lazyBackground) {
                lazyBackgroundObserver.observe(lazyBackground);
                lazyBackground.classList.add("bg-observing");
            });
        }

        // add style to hide all elements with lazy background loading
        var cssString = '<style>' +
            '*:not(.children-in-view) > .block-thumb:not(.bg-in-view) { background: none !important; }' +
            '</style>';
        document.head.insertAdjacentHTML('beforeend', cssString);

        document.addEventListener("DOMContentLoaded", function () {
            window.initLazyLoading();
        });
    }

    /**
     * Add all theme blocks to GrapesJS blocks manager.
     */
    function addThemeBlocks() {
        for (let blockSlug in window.themeBlocks) {
            let block = window.themeBlocks[blockSlug];

            // remove whitespace from phpb-block-container elements, otherwise these components will become type=text,
            // resulting in components dropped inside the container jumping to the dropped position - 1
            let $blockHtml = $("<container>").append(block.content);
            $blockHtml.find("[phpb-blocks-container]").each(function() {
                if ($(this).html() !== '' && $(this).html().trim() === '') {
                    $(this).html('');
                }
            });
            window.themeBlocks[blockSlug].content = $blockHtml.html();
            block.content = $blockHtml.html();

            editor.BlockManager.add(blockSlug, block);
        }
    }

    /**
     * Switch pagebuilder to another language variant on changing the language selector.
     */
    $("#language-selector select").on("change", function() {
        window.switchLanguage($(this).val());
    });

    let pendingActivation;
    let changesTimer;

    // A block can be mounted several times while its wrappers are replaced.
    // The final tree no longer contains all the models and views we created.
    const canvasComponents = new Set();
    const canvasViewIds = new Set();
    window.editor.on('component:add component:mount', function(component) {
        if (component === window.editor.getWrapper()) return;
        canvasComponents.add(component);
        if (component.view) canvasViewIds.add(component.view.cid);
    });

    // GrapesJS 0.15 clears the undo stack but keeps tracking old models.
    // Only detach them when discarding a whole canvas, never on a normal
    // block edit that the user should still be able to undo.
    function clearLanguageCanvas() {
        const editor = window.editor;
        const rules = editor.getStyle();
        const removedRules = new Set(rules.models);
        function release(model) {
            if (!model) return;
            editor.UndoManager.remove(model);
            editor.getModel().stopListening(model);
        }
        editor.DomComponents.clear();
        editor.DomComponents.componentsById = [];
        editor.UndoManager.clear();

        // The Backbone adapter bundled with GrapesJS 0.15.9 retains bound
        // callbacks in a shared map even after View.remove(). Keep the editor
        // panels and permanent wrapper intact.
        const events = window.Backbone?.View?.prototype.eventNsMap;
        if (events) {
            canvasViewIds.forEach(id => delete events['.delegateEvents' + id]);
        }
        canvasViewIds.clear();

        const unusedSelectors = new Set();
        canvasComponents.forEach(component => {
            release(component);
            release(component.components());
            const classes = component.get('classes');
            release(classes);
            // Shared selectors keep references to all their collections.
            classes.each(selector => {
                if (/^ID[A-Z0-9]{14,}$/.test(selector.get('name'))) unusedSelectors.add(selector);
            });
            classes.reset([], {silent: true});
        });
        canvasComponents.clear();

        // Only discard generated selectors that no surviving rule uses.
        rules.each(rule => removedRules.delete(rule));
        removedRules.forEach(rule => {
            release(rule);
            rule.getSelectors().each(selector => {
                if (selector.getFullName().startsWith('#')) unusedSelectors.add(selector);
            });
        });
        rules.each(rule => rule.getSelectors().each(selector => unusedSelectors.delete(selector)));
        editor.SelectorManager.getAll().remove([...unusedSelectors]);
    }

    /**
     * The iframe finishes loading asynchronously. A switch is only complete
     * once restrictions and builder scripts have been applied successfully.
     */
    window.activateLanguage = function(newLanguage, onReady, savedContainers, trace) {
        clearTimeout(changesTimer);
        if (pendingActivation) clearTimeout(pendingActivation.timer);
        pendingActivation = null;
        window.currentLanguage = newLanguage;

        // reset GrapesJS editor before loading the new language variant
        window.editor.select();
        clearLanguageCanvas();

        // remove any script tags from previous languages
        window.editor.Canvas.getDocument().querySelectorAll("script").forEach(function(node) {
            node.remove();
        });

        // load initial non-editable layout components
        window.editor.setComponents(window.initialComponents);
        denyAccessToLayoutElements(editor.getWrapper());
        window.editor.getWrapper().find("[phpb-content-container]").forEach((container, index) => {
            container.set('custom-name', window.translations['page-content']);

            if (savedContainers) {
                // The snapshot already contains rendered components. GrapesJS
                // omits traits from JSON, so rebind the block settings here.
                container.components(savedContainers[index]);
                restoreBlockSettings(container);
                return;
            }

            // reload components of this content container (adding all root phpb-block elements)
            if (trace) trace.stage = 'load container ' + index;
            container.components(window.contentContainerComponents[index]);

            // replace phpb-block elements with the server-side rendered version of each block
            if (trace) trace.stage = 'replace placeholders in container ' + index;
            replacePlaceholdersForRenderedBlocks(container);

            // apply the stored block settings to the server-side rendered html
            if (trace) trace.stage = 'apply block settings in container ' + index;
            applyBlockAttributesToComponents(container);
        });

        if (trace) trace.stage = 'wait for canvas';
        pendingActivation = {onReady, trace};
        if (onReady) {
            pendingActivation.timer = setTimeout(function() {
                pendingActivation = null;
                onReady(new Error('Canvas timeout'));
            }, 30000);
        }
    };

    function restoreBlockSettings(component) {
        if (component.get('block-slug')) addSettingsToSidebar(component);
        component.components().each(restoreBlockSettings);
    }

    $(window).on('pagebuilder-page-loaded', function() {
        const activation = pendingActivation;
        if (!activation) return;
        pendingActivation = null;
        clearTimeout(activation.timer);
        try {
            if (activation.trace) activation.trace.stage = 'initialize editing and builder scripts';
            finishActivation();
        } catch (error) {
            if (!activation.onReady) throw error;
            activation.onReady(error);
            return;
        }
        if (activation.onReady) activation.onReady();
    });

    function finishActivation() {
        // Run scripts from inherited layout blocks first, while keeping the
        // editable page-content containers for their normal runner below.
        window.runScriptsOfComponentAndChildren(window.editor.getWrapper(), true);

        window.editor.getWrapper().find("[phpb-content-container]").forEach(container => {
            restrictEditAccess(container);
            window.runScriptsOfComponentAndChildren(container);
        });
        // The selector panel defers its refresh. Target the actual selection
        // instead of creating unused tag views for the last styled block.
        window.editor.trigger('component:toggled', window.editor.getSelected());
        window.setWaiting(false);

        changesTimer = setTimeout(function() {
            window.changesOffset = window.editor.getModel().get('changesCount');
            window.afterInitialRendering = true;
        }, 250);
    }

    /**
     * Replace phpb-block elements with the server-side rendered version of each block.
     *
     * @param component
     */
    function replacePlaceholdersForRenderedBlocks(component) {
        if (! component || typeof component.get !== 'function') {
            if (component && typeof component.each === 'function') {
                component.each(childComponent => replacePlaceholdersForRenderedBlocks(childComponent));
            } else if (Array.isArray(component)) {
                component.forEach(childComponent => replacePlaceholdersForRenderedBlocks(childComponent));
            }
            return;
        }

        let newComponent = component;

        // if we encounter a pagebuilder block, replace it with the server-side rendered html
        if (component.get('tagName') === 'phpb-block') {
            let id = component.attributes.attributes.id;
            if (window.pageBlocks[window.currentLanguage][id] !== undefined && window.pageBlocks[window.currentLanguage][id]['html'] !== undefined) {
                try {
                    newComponent = component.replaceWith(window.pageBlocks[window.currentLanguage][id]['html']);
                } catch (error) {
                    noteBlockFailure(error, component, 'parse rendered block');
                    throw error;
                }
                window.pageBlocks[window.currentLanguage][id]['html'] = '';
            }
        }

        // GrapesJS returns a component collection when the rendered block has
        // multiple root elements. Continue through every returned component
        // instead of assuming replaceWith() always returns one model.
        if (! newComponent || typeof newComponent.get !== 'function') {
            replacePlaceholdersForRenderedBlocks(newComponent);
            return;
        }

        // replace placeholders inside child components
        let children = newComponent.get('components');
        if (children && typeof children.each === 'function') {
            children.each(childComponent => replacePlaceholdersForRenderedBlocks(childComponent));
        }
    }

    /**
     * Function for denying edit access to this component and all children that belong to the layout.
     *
     * @param component
     */
    function denyAccessToLayoutElements(component) {
        if ('phpb-content-container' in component.attributes.attributes) return;

        disableAllEditFunctionality(component);

        // apply restrictions to child components
        component.get('components').each(component => denyAccessToLayoutElements(component));
    }


    /**
     * Component select handler.
     */
    window.editor.on('component:selected', function(component) {
        // if the component has settings, activate settings panel in pagebuilder sidebar
        if (componentHasBlockSettings(component)) {
            $(".gjs-pn-buttons .gjs-pn-btn:nth-of-type(2)").click();
        }
        else if (component.get('type') === '' && componentHasBackground(component)) {
            // on selecting a default component without settings, with editable background, show background styling
            $(".gjs-pn-buttons .gjs-pn-btn:nth-of-type(3)").click();
            if ($("#gjs-sm-position").hasClass("gjs-sm-open")) {
                $("#gjs-sm-position").find(".gjs-sm-title").click();
            }
            if (! $("#gjs-sm-background").hasClass("gjs-sm-open")) {
                $("#gjs-sm-background").find(".gjs-sm-title").click();
            }
        }

        // if component has no settings, add no settings text to settings panel in sidebar
        if (! componentHasBlockSettings(component)) {
            setTimeout(function() {
                $(".gjs-trt-traits").html('<p class="no-settings">' + window.translations['trait-manager']['no-settings'] + '</p>');
            }, 0);
        }

        // only show the toolbar buttons that are applicable
        setTimeout(function() {
            if (! component.attributes.removable) {
                $(".gjs-toolbar .fa-trash-o.gjs-toolbar-item").hide();
            }
            if (! component.attributes.copyable) {
                $(".gjs-toolbar .fa-clone.gjs-toolbar-item").hide();
            }
            if (! component.attributes.draggable) {
                $(".gjs-toolbar .fa-arrows.gjs-toolbar-item").hide();
            }
            if (! component.attributes.removable && ! component.attributes.copyable && ! component.attributes.draggable) {
                window.editor.select(component.parent());
            }

            let blockSlug = component.attributes['block-slug'];
            if (blockSlug && window.themeBlocks[blockSlug]) {
                let labelHtml = window.themeBlocks[blockSlug]['label'];
                let labelTextParts = labelHtml.split("</div>");
                if (labelTextParts.length > 1) {
                    $(".gjs-toolbar").attr('title', "Bloknaam: " + labelTextParts[1]);
                }
            }
        }, 0);
    });


    /**
     * Component clone handler.
     */
    window.editor.on('component:clone', function(component) {
        // if the clone is performed by the user, do not copy the block id and style identifier
        if (! window.phpbCloningComponent) {
            let originalComponent = window.editor.getWrapper().find('.' + component.attributes['style-identifier'])[0];

            if (component.attributes['style-identifier'] !== undefined && component.attributes['style-identifier'] !== '') {
                component.removeClass(component.attributes['style-identifier']);
                delete component.attributes['style-identifier'];
                addUniqueClass(component);
            }

            // IDs such as "col0" and "col1" are relative keys in a dynamic
            // parent's stored blocks, not generated page block IDs. Keep them
            // stable so sibling containers do not overwrite each other when
            // the cloned parent is serialized. Generated IDs must be reset so
            // the save handler can assign each cloned block a fresh ID.
            if (component.attributes['block-id'] && component.attributes['block-id'].startsWith('ID')) {
                component.attributes['block-id'] = component.attributes['block-slug'];
            }

            // pass a reference of the scripts of the original component to run on the cloned component
            if (originalComponent && window.customBuilderScripts[originalComponent.attributes['block-id']] !== undefined) {
                component.attributes['run-builder-script'] = originalComponent.attributes['block-id'];
            }
        }
    });


    /**
     * Return whether the given component contains a CSS background, that should be editable.
     *
     * @param component
     * @returns {boolean}
     */
    function componentHasBackground(component) {
        let hasBackground = false;

        let componentElement = component.getEl();
        if (componentElement && componentElement.style) {
            let componentStyle = window.getComputedStyle(componentElement);

            ['background', 'background-image', 'background-color'].forEach(property => {
                let value = componentStyle.getPropertyValue(property);
                if (value !== undefined && value !== '' && ! value.includes('none') && ! value.includes('rgba(0, 0, 0, 0)')) {
                    hasBackground = true;
                }
            });
        }

        return hasBackground;
    }

    /**
     * Return whether the given component has settings defined in its block config file.
     *
     * @param component
     * @returns {boolean}
     */
    function componentHasBlockSettings(component) {
        return component.attributes.traits.length > 0;
    }

    /**
     * On dropping a component on the canvas, apply attributes of the container phpb-block element with configuration passed
     * from the server and restrict edit access to editable components.
     */
    window.editor.on('block:drag:stop', function(droppedComponent) {
        // ensure component drop was successful
        if (! droppedComponent || ! droppedComponent.attributes || ! droppedComponent.attributes.attributes) return;

        let draggedBlockId = generateId();
        droppedComponent.attributes.attributes['dropped-component-id'] = draggedBlockId;

        let parent = droppedComponent.parent();
        applyBlockAttributesToComponents(droppedComponent);

        // at this point droppedComponent is replaced in the DOM by the actual component (without the phpb-block element),
        // so we need to find the dropped component again in the context of its parent
        parent.components().each(function(child) {
            if (child.attributes['dropped-component-id'] === draggedBlockId) {
                delete child.attributes['dropped-component-id'];
                droppedComponent = child;
            }
        });
        restrictEditAccess(droppedComponent);

        window.runScriptsOfComponentAndChildren(droppedComponent);
    });

    /**
     * Apply the block attributes which are stored in <phpb-block> elements to the top-level html element inside the block.
     * If the block starts with multiple top-level html elements, add a div element wrapping the block's top-level elements.
     *
     * @param component
     */
    function applyBlockAttributesToComponents(component) {
        if (component.attributes.tagName === 'phpb-block') {
            // Move existing models out of the temporary wrapper before
            // replacing it. The temporary flag keeps their ID styles intact.
            // This avoids cloning every subtree twice at each nesting level.
            const children = component.components().models.slice();
            component.components().remove(children, {temporary: true, avoidStore: true});

            const attributes = component.attributes.attributes;
            const dynamic = attributes['is-html'] === 'false';
            let blockRootComponent;
            if (!dynamic && children.length === 1) {
                blockRootComponent = component.replaceWith(children[0]);
            } else {
                const tagName = dynamic && attributes.wrapper ? attributes.wrapper : 'div';
                blockRootComponent = component.replaceWith({tagName});
                blockRootComponent.attributes['is-style-wrapper'] = true;
                blockRootComponent.append(children, {avoidStore: true});
            }

            copyAttributes(component, blockRootComponent, true, false);
            // add all settings of this component to the settings panel in the sidebar
            addSettingsToSidebar(blockRootComponent);
            // recursive call to find and replace <phpb-block> elements of nested blocks (loaded via shortcodes)
            applyBlockAttributesToComponents(blockRootComponent);
        } else {
            component.components().each(function(childComponent) {
                // recursive call to find and replace <phpb-block> elements of nested blocks (loaded via shortcodes)
                applyBlockAttributesToComponents(childComponent);
            });
        }
    }

    /**
     * Get the current setting values for the given component.
     *
     * @param component
     */
    function getCurrentSettingValues(component) {
        // Block settings are stored in window.pageBlocks in a structure starting with each root block (the first ancestor that does not have a dynamic parent itself).
        // So, we need to find the root of the given component and store all block ids along the way, in order to traverse the pageBlocks structure to the settings of the given component.
        // These block ids are only unique in the context of their parent (we can have multiple instances of the same nested block structure), so we call them relative IDs.
        let relativeIds = [];

        // get the root component of the given component (its first ancestor that does not have a dynamic parent itself or the block that is inside a blocks container)
        let rootComponent = component;
        let hasDynamicAncestor = false;
        while (rootComponent.parent() &&
            rootComponent.parent().attributes.attributes['phpb-blocks-container'] === undefined &&
            rootComponent.parent().attributes['is-html'] !== 'true' &&
            rootComponent.parent().attributes.attributes['phpb-content-container'] === undefined
            ) {
            if (rootComponent.parent().attributes['is-html'] === 'false') {
                hasDynamicAncestor = true;
            }
            if (rootComponent.attributes['block-id'] !== undefined) {
                relativeIds.push(rootComponent.attributes['block-id']);
            }
            rootComponent = rootComponent.parent();
        }

        let rootId = component.attributes['block-id'];
        if (hasDynamicAncestor) {
            rootId = rootComponent.attributes['block-id'];
        } else {
            relativeIds = [];
        }

        // get the component settings by traversing the pageBlocks structure
        let settings = window.pageBlocks[window.currentLanguage][rootId];
        relativeIds.reverse().forEach(function(relativeId) {
            if (settings === undefined || settings.blocks === undefined || settings.blocks[relativeId] === undefined) {
                settings = {};
            } else {
                settings = settings.blocks[relativeId];
            }
        });

        // return the values stored in the current component's settings structure
        let settingsValues = {};
        if (settings !== undefined && settings.settings !== undefined && settings.settings.attributes !== undefined) {
            settingsValues = settings.settings.attributes;
        }
        return settingsValues;
    }

    /**
     * Add all settings from the block's config file to the given component,
     * to allow them to be changed in the settings side panel.
     *
     * @param component
     */
    function addSettingsToSidebar(component) {
        if (window.blockSettings[component.attributes['block-slug']] === undefined) {
            return;
        }
        component.attributes.settings = {};

        let settingValues = getCurrentSettingValues(component);

        // set style identifier class to the block wrapper, if an identifier has been stored during earlier getDataInStorageFormat calls
        if (settingValues['style-identifier'] !== undefined) {
            component.addClass(settingValues['style-identifier']);
        }

        // for each setting add a trait to the settings sidebar panel with the earlier stored or default value
        component.attributes['is-updating'] = true;
        let settings = window.blockSettings[component.attributes['block-slug']];
        settings.forEach(function(setting) {
            let trait = component.addTrait(setting);
            if (settingValues[setting['name']] !== undefined) {
                trait.setTargetValue(settingValues[setting['name']]);
            } else if (setting['default-value'] !== undefined) {
                trait.setTargetValue(setting['default-value']);
            }
        });
        component.attributes['is-updating'] = false;
    }

    /**
     * On updating an attribute (block setting from the settings side panel), refresh dynamic block via Ajax.
     */
    window.editor.on('component:update', function(component) {
        if (window.isLoaded !== true ||
            component.attributes['block-slug'] === undefined ||
            component.attributes['is-updating'] ||
            component.changed['attributes'] === undefined ||
            $(".gjs-frame").contents().find("#" + component.ccid).length === 0
        ) {
            return;
        }

        let updateContext = window.getDynamicBlockUpdateContext(component);
        let data = window.getComponentDataInStorageFormat(updateContext.component);
        window.refreshDynamicBlock(updateContext.component, data, updateContext.relativeIds);
    });

    /**
     * Find the dynamic block that must be sent to the server when a component
     * changes. A component can be nested inside one or more dynamic blocks.
     *
     * @param component
     * @returns {{component: *, relativeIds: Array}}
     */
    window.getDynamicBlockUpdateContext = function(component) {
        // Dynamic blocks can depend on data passed by dynamic parent blocks,
        // so update the closest parent that owns the stored block context.
        let relativeIds = [];
        let ancestorToUpdate = component;
        let hasDynamicAncestor = false;
        while (ancestorToUpdate.parent() &&
            ancestorToUpdate.parent().attributes.attributes['phpb-blocks-container'] === undefined &&
            ancestorToUpdate.parent().attributes['is-html'] !== 'true' &&
            ancestorToUpdate.parent().attributes.attributes['phpb-content-container'] === undefined
            ) {
            if (ancestorToUpdate.parent().attributes['is-html'] === 'false') {
                hasDynamicAncestor = true;
            }
            if (ancestorToUpdate.attributes['block-id'] !== undefined) {
                relativeIds.push(ancestorToUpdate.attributes['block-id']);
            }
            ancestorToUpdate = ancestorToUpdate.parent();
        }

        if (! hasDynamicAncestor) {
            relativeIds = [];
        }

        return {
            component: hasDynamicAncestor ? ancestorToUpdate : component,
            relativeIds: relativeIds
        };
    };

    /**
     * Re-render a dynamic block and replace its current GrapesJS component.
     *
     * This is shared by ordinary setting changes and custom block editors
     * such as the AI content editor. The caller must provide storage data in
     * the same format returned by getComponentDataInStorageFormat().
     *
     * @param component
     * @param data
     * @param relativeIds
     * @param options
     * @returns {*}
     */
    window.refreshDynamicBlock = function(component, data, relativeIds = [], options = {}) {
        component.attributes['is-updating'] = true;
        $(".gjs-frame").contents().find("#" + component.ccid).addClass('gjs-freezed');

        let container = window.editor.getWrapper().find("#" + component.ccid)[0].parent();

        return $.ajax({
            type: "POST",
            url: window.renderBlockUrl,
            data: {
                data: JSON.stringify(data),
                language: window.currentLanguage
            },
            success: function(blockHtml) {
                let blockId = $(blockHtml).attr('block-id');

                // Set the block settings for the updated component to the new values.
                window.pageBlocks[window.currentLanguage] = window.pageBlocks[window.currentLanguage] || {};
                window.pageBlocks[window.currentLanguage][blockId] = (data.blocks[blockId] === undefined) ? {} : data.blocks[blockId];

                // Replace the old component for the rendered version returned by the server.
                component.replaceWith(blockHtml);
                replacePlaceholdersForRenderedBlocks(container);
                applyBlockAttributesToComponents(container);
                restrictEditAccess(container, false, false);

                // Run builder scripts of the replaced component and all its children.
                let replacedComponent = findChildViaBlockIdsPath(container, [blockId]);
                if (replacedComponent) {
                    runScriptsOfComponentAndChildren(replacedComponent);
                }

                // Select the component that was selected before the ajax call.
                let selectionPath = relativeIds.slice();
                selectionPath.push(blockId);
                let componentToSelect = findChildViaBlockIdsPath(container, selectionPath.reverse());
                if (componentToSelect) {
                    window.editor.select(componentToSelect);
                }

                // Trigger resize to ensure the canvas reflects the new content dimensions.
                let iframe = document.querySelector('iframe');
                if (iframe && iframe.contentWindow) {
                    iframe.contentWindow.dispatchEvent(new Event('resize'));
                }

                if (typeof options.success === 'function') {
                    options.success(replacedComponent, blockId);
                }
            },
            error: function(xhr) {
                $(".gjs-frame").contents().find("#" + component.ccid).removeClass('gjs-freezed');
                component.attributes['is-updating'] = false;
                if (typeof options.error === 'function') {
                    options.error(xhr);
                } else {
                    window.toastr.error(window.translations['toastr-component-update-failed']);
                }
            }
        });
    };

    /**
     * Traverse the children of the given component via the given path of block IDs
     * and return the component with the last ID from the list.
     *
     * @param component
     * @param blockIds
     * @returns {null|*}
     */
    function findChildViaBlockIdsPath(component, blockIds) {
        if (blockIds.length === 0) {
            return component;
        }

        let result = null;

        component.components().each(function(child) {
            if (child.attributes['block-id'] === blockIds[0]) {
                result = findChildViaBlockIdsPath(child, blockIds.slice(1));
                return false;
            }
        });

        component.components().each(function(child) {
            let childResult = findChildViaBlockIdsPath(child, blockIds);
            if (childResult !== null) {
                result = childResult;
                return false;
            }
        });

        return result;
    }

    /**
     * Clone the given component (while preserving all attributes, like IDs).
     *
     * @param component
     */
    window.cloneComponent = function(component) {
        const alreadyCloning = window.phpbCloningComponent;
        window.phpbCloningComponent = true;
        try {
            const clone = component.clone();
            deepCopyAttributes(component, clone);
            return clone;
        } catch (error) {
            noteBlockFailure(error, component, 'clone component');
            throw error;
        } finally {
            window.phpbCloningComponent = alreadyCloning;
        }
    };

    /**
     * Apply the attributes of the given component and its children to each corresponding component of the given clone.
     *
     * @param component
     * @param clone
     */
    function deepCopyAttributes(component, clone) {
        // apply all attributes from component to clone
        copyAttributes(component, clone, false, true);
        // apply attributes from component's children to clone's children
        for (let index = 0; index < component.components().length; index++) {
            let componentChild = component.components().models[index];
            let cloneChild = clone.components().models[index];
            deepCopyAttributes(componentChild, cloneChild);
        }
    }

    /**
     * Apply the attributes of the given component to the given target component.
     *
     * @param component
     * @param targetComponent
     * @param copyGrapesAttributes              whether all GrapesJS component attributes (like permissions) should be copied
     * @param copyHtmlElementAttributes         whether the html element attributes should be copied
     */
    function copyAttributes(component, targetComponent, copyGrapesAttributes, copyHtmlElementAttributes) {
        let componentAttributes = component.attributes.attributes;
        try {
            for (let attribute in componentAttributes) {
                if (copyHtmlElementAttributes) {
                    targetComponent.attributes.attributes[attribute] = componentAttributes[attribute];
                }
                if (copyGrapesAttributes) {
                    targetComponent.attributes[attribute] = componentAttributes[attribute];
                }
            }
        } catch (error) {
            noteBlockFailure(error, component, 'copy attributes');
            throw error;
        }
    }

    /**
     * Function for only allowing edit access on whitelisted components.
     *
     * @param component
     * @param directlyInsideDynamicBlock
     * @param allowEditableComponents
     */
    function restrictEditAccess(component, directlyInsideDynamicBlock = false, allowEditableComponents = true) {
        disableAllEditFunctionality(component);

        if (component.attributes.attributes['phpb-content-container'] !== undefined) {
            // the content container of the current page can receive other components
            component.set({
                droppable: true,
                hoverable: true,
            });
        } else if (component.attributes['block-slug'] !== undefined) {
            // change visibility of child elements that depend on whether this block is editable
            component.find('[phpb-hide-if-not-editable]').forEach((element) => {
                if (allowEditableComponents || window.afterInitialRendering) {
                    element.addClass('editable');
                } else {
                    element.removeClass('editable');
                }
            });

            // we just entered a new block, set default permissions
            let permissions = {
                selectable: true,
                hoverable: true,
            };
            if (! directlyInsideDynamicBlock) {
                // the block we entered is not located directly inside a dynamic block, hence this block can be removed, dragged, configured and styled
                permissions = {
                    removable: true,
                    draggable: true,
                    copyable: true,
                    selectable: true,
                    hoverable: true,
                    stylable: true,
                };
                // for styling this particular block, the block needs to have a unique class
                addUniqueClass(component);
            }
            if (component.attributes['is-html'] === 'true') {
                // the block we just entered is an html block,
                // the next layer of child blocks are not directly inside a dynamic block
                directlyInsideDynamicBlock = false;
                // in an html block, editing elements (based on their html tag) is allowed
                allowEditableComponents = true;
            } else {
                // the block we just entered is dynamic,
                // the next layer of child blocks are directly inside a dynamic block
                directlyInsideDynamicBlock = true;
                // in a dynamic block, editing elements (based on their html tag) is not allowed
                allowEditableComponents = false;
                // dynamic blocks do not have text-editable components, so remove text cursors
                component.getEl().setAttribute('data-cursor', 'default');
            }
            component.set(permissions);
        }

        // for raw content components, set editable to true and ignore processing editability for any child component
        if (component.attributes.attributes['data-raw-content'] !== undefined) {
            component.set({editable: true});
            return;
        }

        // set editable access based on tags, styling or html class attribute
        if (allowEditableComponents) {
            allowEditBasedOnComponentAttributes(component);

            // if the component is made text-editable, re-add the raw html contents
            // to ensure the text editor does not deal with elements with attributes added by GrapesJS
            if (component.attributes['made-text-editable'] === 'true') {
                component.attributes.attributes['data-raw-content'] = 'true';

                // refresh the current component in order to switch its component type to raw-content.
                // this disables GrapesJS parsing of any child elements, avoiding that any GrapesJS specific html attributes are added
                let newComponent = component.replaceWith(component.toHTML());
                // copy important attributes from the original component to the refreshed component
                ['block-id', 'block-slug', 'is-html', 'style-identifier'].forEach(attribute => {
                    newComponent.attributes[attribute] = component.attributes[attribute];
                });
                // apply block/component edit restrictions to the new raw-content type version of the component
                restrictEditAccess(newComponent);
                return;
            }
        }

        // apply edit restrictions to child components
        component.get('components').each(component => restrictEditAccess(component, directlyInsideDynamicBlock, allowEditableComponents));
    }

    /**
     * Set the given component's editability based on which tag the component represents,
     * which attributes are set or which styling is applied.
     *
     * @param component
     * @returns {boolean}
     */
    function allowEditBasedOnComponentAttributes(component) {
        let htmlTag = component.get('tagName');

        let otherEditableTags = [
            'img'
        ];

        let settings = {};
        if ('phpb-blocks-container' in component.attributes.attributes) {
            settings.hoverable = true;
            settings.selectable = true;
            settings.droppable = true;
        }

        if (textEditableTags.includes(htmlTag) || 'phpb-editable' in component.attributes.attributes) {
            settings.editable = true;
            component.attributes['made-text-editable'] = 'true';
        } else if (otherEditableTags.includes(htmlTag)) {
            settings.editable = true;
        }

        if (componentHasBackground(component)) {
            settings.hoverable = true;
            settings.selectable = true;
            settings.stylable = true;
        }

        if (htmlTag === 'a') {
            settings.hoverable = true;
            settings.selectable = true;
            settings.stylable = true;
            settings.removable = true;
        }

        if (! $.isEmptyObject(settings)) {
            component.set(settings);
            if (settings.stylable !== undefined && settings.stylable) {
                addUniqueClass(component);
            }
        }
    }

    /**
     * Add a unique class to this component to ensure style only applies to this component instance.
     *
     * @param component
     */
    function addUniqueClass(component) {
        // get component identifier class if one is already added to the component's html when saving the pagebuilder previously
        let componentIdentifier = false;
        component.getClasses().forEach(componentClass => {
            if (componentClass.startsWith('ID') && componentClass.length >= 16) {
                componentIdentifier = componentClass;
            }
        });

        if (component.attributes['style-identifier'] === undefined) {
            component.attributes['style-identifier'] = componentIdentifier ? componentIdentifier : generateId();
        }
        component.addClass(component.attributes['style-identifier']);
    }

    /**
     * Disable all edit functionality on the given component.
     *
     * @param component
     */
    function disableAllEditFunctionality(component) {
        component.set({
            removable: false,
            draggable: false,
            droppable: false,
            badgable: false,
            stylable: false,
            highlightable: false,
            copyable: false,
            resizable: false,
            editable: false,
            layerable: false,
            selectable: false,
            hoverable: false
        });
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

    /**
     * Wait for GrapesJS to be fully loaded before trying to load the components in the page builder.
     */
    function waitForGrapesToLoad() {
        if (window.grapesJSLoaded) {
            afterGrapesJSLoaded();
        } else {
            setTimeout(waitForGrapesToLoad, 100);
        }
    }
    waitForGrapesToLoad();

})();
