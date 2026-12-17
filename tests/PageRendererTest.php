<?php

use PHPageBuilder\Modules\GrapesJS\PageRenderer;

require_once __DIR__ . '/../src/Modules/GrapesJS/PageRenderer.php';

function phpb_in_editmode()
{
    return $GLOBALS['editing'];
}

class CountingPageRenderer extends PageRenderer
{
    public $parsed = [];

    public function __construct($html)
    {
        $this->pageData = ['html' => $html, 'css' => '.title{color:red}'];
    }

    public function parseShortcodes(string $htmlWithShortcodes, $context = null)
    {
        $this->parsed[] = $htmlWithShortcodes;
        return strtoupper($htmlWithShortcodes);
    }
}

function checkRender($html, $index, $expectedBody, $expectedCalls)
{
    $renderer = new CountingPageRenderer($html);
    $body = $renderer->renderBody($index);
    if ($body !== '<style>.title{color:red}</style>' . $expectedBody || $renderer->parsed !== $expectedCalls) {
        throw new RuntimeException('Unexpected body or parse order: ' . json_encode([$body, $renderer->parsed]));
    }
}

$editing = true;
checkRender(['main'], 0, 'MAIN', ['main']);
checkRender(['top', 'main', 'bottom'], '1', 'MAIN', ['main', 'top', 'bottom']);
checkRender(['same', 'same'], 1, 'SAME', ['same', 'same']);
checkRender('legacy', 0, 'LEGACY', ['legacy']);

$editing = false;
checkRender(['top', 'main', 'bottom'], 1, 'MAIN', ['main']);

echo "Page renderer tests passed.\n";
