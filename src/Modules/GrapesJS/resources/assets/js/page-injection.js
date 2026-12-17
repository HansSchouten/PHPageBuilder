// Language changes reuse the iframe and run this script again.
if (!document.phpbInputHandlersInstalled) {
    document.phpbInputHandlersInstalled = true;
    window.addEventListener('keydown', function(e) {
        if (e.ctrlKey && e.key === 's') {
            e.preventDefault();
        }
    });

    document.addEventListener('touchstart', () => {
        window.parent.postMessage("touch-start", '*');
    });
}

/* post message to iframe parent that page has been loaded */
window.parent.postMessage("page-loaded", '*');
