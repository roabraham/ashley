/**
 * =============================================================================
 * Chatbot Application - Main JavaScript
 * =============================================================================
 * A robust, ES6-based cross-browser chat client that supports both legacy
 * (proxy-based) and streaming (direct llama.cpp) response modes.
 *
 * Features:
 * - Automatic fallback to defaults for any misconfigured values
 * - Client-side chat history storage for streaming mode
 * - Context window management via compression API
 * - Streaming response handling with proper error recovery
 * - HTML escaping for XSS prevention
 * - Memory-safe audio playback
 * - Bootstrap-based confirmation modal for accessibility
 * - Keyboard navigation (TAB + Arrow keys)
 * - New session reset with confirmation
 *
 * Compatibility: all modern browsers (Edge, Chrome, Firefox, Safari) and embedded
 * runtimes such as PHP Desktop (Chromium 2025) — ES6+.
 * Built on the ES6 standard (no IE/EdgeHTML transpilation needed). Browser-specific
 * compatibility shims were dropped; the modal accessibility layer (focus trap +
 * dismiss) is intentionally retained for embedded runtimes where Bootstrap's own
 * handlers do not fire reliably.
 *
 * AUDIT LOG (bugs fixed from original AI-generated version):
 * - BUG-1 [CRITICAL]: Streaming double-callback: finish_reason=stop AND result.done
 *   could both fire callback(). Fixed with a `completed` flag per stream.
 * - BUG-3 [CRITICAL]: compressHistoryViaApi .catch() and "unknown response" paths never
 *   called callback(). Caused permanent UI deadlock (isProcessing stuck true, input
 *   disabled forever). Fixed: callback() now called in all failure branches.
 * - BUG-4 [HIGH]: res.body.getReader() called without null-checking res.body first.
 *   Throws TypeError in some environments. Fixed with explicit null guard.
 * - BUG-6 [HIGH]: connectToLlamaDirect recursively called itself via
 *   compressHistoryViaApi with no depth guard. If compression never reduced tokens
 *   enough, infinite recursion → stack overflow. Fixed with skipCompression flag.
 * - BUG-2 [MEDIUM]: var replyText declared 3× in proceedWithSend callback via var
 *   hoisting. Correct-by-accident; renamed to distinct variables for clarity.
 * - BUG-5/7 [MEDIUM]: data.response_mode read before null/type guard in
 *   proceedWithSend. Reordered: null/type guard now comes first.
 * - WARN-2: SSE [DONE] sentinel used endsWith('[done]') which could match suffixes.
 *   Fixed to exact-match comparison after toLowerCase().
 * - WARN-4: reader.cancel() not called on early finish_reason exit. Fixed.
 * - WARN-7: Empty assistantMessage could be pushed to history on stream done.
 *   Fixed with length guard.
 * - BUG-8 [HIGH]: In response mode 2 the summarise POST to /api/chat performs a
 *   synchronous blocking LLM call. If that call is slow the request could appear to
 *   hang and the client saw an opaque failure ("Compression request failed: HTTP 404")
 *   even though summarisation on the LLM side had actually completed. Fixed on the
 *   client by issuing the request via fetch() with a native AbortController timeout
 *   derived from the configured request_timeout (always strictly below the server's
 *   own authoritative limit, and never sent to or overridden on the server), with
 *   bounded retry/back-off and in-flight request dedupe so a momentarily slow
 *   summarisation cannot wedge the chat. The web server's FastCGI timeout was removed
 *   so PHP runs up to its own max_execution_time; the server keeps sole authority
 *   over request duration (no client-influenced DDoS vector).
 * Additional hardening: role validation, config bounds checking, res.body null guard,
 * transformer try-catch, sender validation, idempotent finishProcessing, stream
 * abort on new session.
 *
 * AUDIT LOG (features added):
 * - Light/Dark mode toggle with localStorage persistence (key: 'chat_theme').
 *   Case-insensitive config value handling with trim() on all read/write paths.
 * - First-visit default theme comes from the admin-configured 'default_theme'
 *   persona setting; only 'DARK' (case-insensitive) enables dark mode, all
 *   other values default to light.
 * - System theme media query listener removed; explicit user choice always wins.
 * - Autocomplete suggestion popup above the message textarea, driven by the new
 *   `autocomplete` API action. It is debounced, only looks up once the input holds a
 *   word of at least `min_autocomplete_length` characters, never pre-selects a row
 *   (so Enter keeps sending the message), aborts superseded lookups and re-validates
 *   both `min_autocomplete_length` and `max_popup_items` against the same bounds the
 *   server enforces.
 * - {{PROMPT_SUGGESTION:text}} fallback replies are rendered as Bootstrap
 *   btn-primary filled buttons inside assistant bubbles (formatMessageText +
 *   renderPromptSuggestions). Clicking fills the input and calls
 *   handleFormSubmit(), identical to clicking Submit. Buttons are XSS-safe
 *   (text HTML-escaped, stored in data-* attribute, decoded on read) and
 *   keyboard-accessible (tabindex=0, aria-label).
 *
 * This module is written as a single IIFE that loads directly via a <script> tag
 * (no bundler/transpilation), so it stays 100% ES6: const/let, arrow functions,
 * template literals, for...of, classes-free modules, async/await, and the native
 * AbortController/fetch/Streams APIs.
 *
 * NOTE: this client deliberately KEEPS the modal accessibility layer (focus trap
 * in handleModalKeydown, dismiss handling for [data-bs-dismiss]/.btn-close, and
 * focus-return on close). Bootstrap 5's own enforceFocus/keydown handlers are not
 * relied upon because they have been observed not to fire reliably in some embedded
 * runtimes — see showModal/hideModal. The TextDecoder usage is the native API
 * (no polyfill); feature-detection guards remain where the Streams API may be absent.
 * =============================================================================
 */

(function () {
    'use strict';

    // =============================================================================
    // SECTION 1: CONFIGURATION & DEFAULTS
    // =============================================================================

    /**
     * Default configuration values.
     * Used as fallback when PHP/Twig-injected globals are absent or malformed.
     */
    const DEFAULT_CONFIG = {
        CHATBOT_NAME: 'ChatBot',
        INITIAL_MESSAGE: null,
        MEMORY_MODE: 1, // 1 = prune (default), 2 = summarize (pseudo-infinite)
        RESPONSE_MODE: 1, // 1 = legacy (proxy), 2 = streaming (direct)
        LLM_ENDPOINT: '/v1/chat/completions',
        LLM_CTX_SIZE: 8192,
        LLM_MAX_RESPONSE_TOKENS: 2048,
        SAFETY_MARGIN: 256,
        EMBEDDING_ENABLED: true,
        LLM_ENABLED: true,
        SYSTEM_PROMPT: null,
        API_ENDPOINT: '/api/chat',
        REQUEST_TIMEOUT: 60,
        DEFAULT_THEME: 'LIGHT'
    };

    /** Allowed message role values. Anything else is rejected on import/load. */
    const VALID_ROLES = { user: true, assistant: true, system: true };

    /** Characters-per-token ratio used for the token estimate (UTF-8). */
    const CHARS_PER_TOKEN = 2.5;

    /**
     * Application state — single source of truth.
     */
    const AppState = {
        isProcessing: false,
        thinkingMessageDiv: null,
        currentAudio: null,
        streamingController: null,
        streamingMessageDiv: null,
        lastUserMessageDiv: null,
        lastUserMessageText: '',
        streamingAssistantMessage: '',
        userStoppedStream: false,
        memoryMode: DEFAULT_CONFIG.MEMORY_MODE,
        responseMode: DEFAULT_CONFIG.RESPONSE_MODE,
        chatHistory: [],
        hasSessionConversation: false,
        llmEndpoint: DEFAULT_CONFIG.LLM_ENDPOINT,
        llmCtxSize: DEFAULT_CONFIG.LLM_CTX_SIZE,
        llmMaxResponseTokens: DEFAULT_CONFIG.LLM_MAX_RESPONSE_TOKENS,
        safetyMargin: DEFAULT_CONFIG.SAFETY_MARGIN,
        embeddingEnabled: DEFAULT_CONFIG.EMBEDDING_ENABLED,
        llmEnabled: DEFAULT_CONFIG.LLM_ENABLED,
        warningThreshold: 0,
        systemPrompt: DEFAULT_CONFIG.SYSTEM_PROMPT,
        chatbotName: DEFAULT_CONFIG.CHATBOT_NAME,
        apiEndpoint: DEFAULT_CONFIG.API_ENDPOINT,
        requestTimeout: DEFAULT_CONFIG.REQUEST_TIMEOUT,
        defaultTheme: DEFAULT_CONFIG.DEFAULT_THEME,
        ttsEnabled: false,
        sessionEpoch: 0, // bumped whenever the conversation is cleared/replaced
        requestEpoch: 0 // sessionEpoch captured when the current message was sent
    };

    /**
     * Cached DOM element references. Populated once in initDOM().
     */
    const DOM = {
        input: null,
        chatBox: null,
        submitBtn: null,
        stopBtn: null,
        importInput: null
    };

    /** Currently visible modal element for focus-trap management. */
    let activeModalEl = null;

    // =============================================================================
    // SECTION 2: THEME TOGGLE — Light/Dark Mode
    // =============================================================================
    // Persists the user's theme preference in localStorage under the key
    // 'chat_theme'. Values are stored UPPERCASE ('LIGHT' or 'DARK'),
    // and all read/write operations are case-insensitive and trimmed of
    // surrounding whitespace so that no stray characters can break the
    // logic. On first visit (no stored value), the admin-configured
    // 'default_theme' persona setting is consulted: only 'DARK'
    // (case-insensitive) enables dark mode; any other value falls back
    // to light mode, keeping the door open for future theme additions.
    // Cross-browser: try/catch around all localStorage and matchMedia
    // calls; graceful fallback to light mode on any error.
    // =============================================================================

    /** localStorage key for persisting the user's theme preference. */
    const THEME_STORAGE_KEY = 'chat_theme';

    /**
     * Apply a theme by adding or removing the .dark-mode class on <body>.
     *
     * @param {'LIGHT'|'DARK'} theme
     */
    function applyTheme (theme) {
        if (typeof theme !== 'string') { return; }
        try {
            if (theme.toUpperCase().trim() === 'DARK') {
                document.body.classList.add('dark-mode');
                return;
            }
            document.body.classList.remove('dark-mode');
        } catch (e) {
            console.warn('[Theme] Failed to apply theme:', e.message);
        }
    }

    /**
     * Return the stored theme from localStorage, or null if absent/error.
     *
     * The value is normalized (case-insensitive, trimmed, UPPERCASE) and
     * returned as-is — no theme whitelist. The caller (applyTheme) is the
     * single place that checks for 'DARK' to enable dark mode, so future
     * theme names are preserved here instead of being rejected.
     *
     * @returns {string|null}
     */
    function getStoredTheme() {
        try {
            const stored = localStorage.getItem(THEME_STORAGE_KEY);
            if (typeof stored !== 'string') { return null; }
            return stored.toUpperCase().trim();
        } catch (e) {
            console.warn('[Theme] Failed to read localStorage:', e.message);
        }
        return null;
    }

    /**
     * Store the theme preference in localStorage.
     *
     * @param {'LIGHT'|'DARK'} theme
     * @returns {boolean} true if stored successfully
     */
    function storeTheme(theme) {
        try {
            if (typeof theme !== 'string') { return false; }
            const themeFixed = theme.toUpperCase().trim();
            if (themeFixed === '') { return false; }
            localStorage.setItem(THEME_STORAGE_KEY, themeFixed);
            return true;
        } catch (e) {
            console.warn('[Theme] Failed to write localStorage:', e.message);
            return false;
        }
    }

    /**
     * Return the default theme applied when no stored user preference exists.
     *
     * Reads the admin-configured `default_theme` persona setting (injected as
     * window.DEFAULT_THEME). The raw value is normalized (case-insensitive +
     * whitespace-trimmed, UPPERCASE) so it is safe to hand directly to
     * applyTheme() / updateThemeToggleButton(), which only enable dark mode
     * when the value equals 'DARK'. Any other value — 'LIGHT', a future theme
     * name, or an invalid/absent setting — renders as light mode.
     *
     * @returns {string} The normalized default theme value; 'LIGHT' is the
     *                   ultimate fallback when the setting is absent/invalid.
     */
    function getDefaultTheme() {
        try {
            const t = AppState.defaultTheme;
            if (typeof t !== 'string') { return DEFAULT_CONFIG.DEFAULT_THEME; }
            return t.toUpperCase().trim();
        } catch (e) {
            console.warn('[Theme] Failed to read default theme:', e.message);
        }
        return DEFAULT_CONFIG.DEFAULT_THEME;
    }

    /**
     * Initialise the theme on page load.
     * Applies the stored preference, or falls back to the configured default theme.
     */
    function initTheme() {
        const stored = getStoredTheme();
        const theme = (stored ? stored : getDefaultTheme());
        applyTheme(theme);
        updateThemeToggleButton(theme);
    }

    /**
     * Toggle between light and dark mode, save the new preference and update the toggle button icon.
     */
    function toggleTheme() {
        const isCurrentlyDark = document.body.classList.contains('dark-mode');
        const newTheme = isCurrentlyDark ? 'LIGHT' : 'DARK';
        applyTheme(newTheme);
        storeTheme(newTheme);
        updateThemeToggleButton(newTheme);
    }

    /**
     * Update the theme toggle button text/icons to reflect the current theme.
     *
     * @param {'LIGHT'|'DARK'} theme
     */
    function updateThemeToggleButton(theme) {
        if (typeof theme !== 'string') { return; }
        const btn = document.getElementById('theme-toggle-btn');
        if (!btn) { return; }
        const sunSpan = btn.querySelector('.theme-icon-sun');
        const moonSpan = btn.querySelector('.theme-icon-moon');
        if (theme.toUpperCase().trim() === 'DARK') {
            if (sunSpan) { sunSpan.style.display = 'none'; }
            if (moonSpan) { moonSpan.style.display = 'inline'; }
        } else {
            if (sunSpan) { sunSpan.style.display = 'inline'; }
            if (moonSpan) { moonSpan.style.display = 'none'; }
        }
    }

    // =============================================================================
    // SECTION 3: UTILITIES, CONFIG & MODAL HELPERS
    // =============================================================================

    /**
     * Safely read a configuration value from the global (window) scope.
     * Falls back to defaultValue for: undefined, null, or transformer errors.
     *
     * @param {string}   name         - Global variable name to read.
     * @param {*}        defaultValue - Value returned when the global is absent/invalid.
     * @param {function} [transformer] - Optional coercion function applied to the raw value.
     * @returns {*}
     */
    function getConfigValue(name, defaultValue, transformer) {
        try {
            if (typeof name !== 'string') { return defaultValue; }
            const nameFixed = name.trim();
            if (nameFixed === '') { return defaultValue; }
            if (typeof window[nameFixed] === 'undefined') { return defaultValue; }
            const value = window[nameFixed];
            if (value === null || value === undefined) { return defaultValue; }
            if (typeof transformer === 'function') {
                try {
                    return transformer(value);
                } catch (te) {
                    console.warn(`[Config] Transformer error for ${nameFixed}:`, te.message);
                    return defaultValue;
                }
            }
            return value;
        } catch (e) {
            console.warn(`[Config] Error reading ${nameFixed}:`, e.message);
            return defaultValue;
        }
    }

    /**
     * Parse an integer safely, accepting numeric strings, floats (truncated),
     * and anything parseInt() normally handles. Returns defaultValue on failure.
     *
     * @param {*}      value
     * @param {number} defaultValue
     * @returns {number}
     */
    function parseIntSafe(value, defaultValue) {
        try {
            if (value === null || value === undefined || value === '') { return defaultValue; }
            const parsed = parseInt(String(value), 10);
            return isNaN(parsed) ? defaultValue : parsed;
        } catch (e) {
            return defaultValue;
        }
    }

    /**
     * Escape HTML special characters to prevent XSS.
     * Non-string input returns an empty string rather than throwing.
     *
     * @param {*} text
     * @returns {string}
     */
    function escapeHtml(text) {
        if (typeof text !== 'string') { return ''; }
        const map = {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#039;'
        };
        return text.replace(/[&<>"']/g, (char) => map[char]);
    }

    /**
     * Convert markdown-style text to HTML for chat bubbles.
     *
     * Fenced code blocks (``` ... ```) are rendered as <pre><code> blocks
     * with preserved indentation. Inline code (`...`) is rendered as <code>.
     * All other text is HTML-escaped and newlines become <br/>.
     *
     * @param {string} text - Raw message text.
     * @returns {string} Safe HTML string for insertion into a bubble.
     */
    function formatMessageText(text) {
        if (typeof text !== 'string') { return ''; }
        if (text === '') { return ''; }
        const segments = text.split(/```/g);
        const result = [];
        for (let i = 0; i < segments.length; i++) {
            if (i % 2 === 1) {
                let code = segments[i].replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                const firstLineEnd = code.indexOf('\n');
                if (firstLineEnd > -1) {
                    const possibleLang = code.substring(0, firstLineEnd).trim();
                    if (possibleLang.length > 0 && (!/\s/.test(possibleLang))) {
                        code = code.substring(firstLineEnd + 1);
                    }
                }
                if (code.length > 0 && code.charAt(code.length - 1) === '\n') {
                    code = code.slice(0, -1);
                }
                result.push('<pre><code>' + escapeHtml(code) + '</code></pre>');
                continue;
            }
            let segment = segments[i].replace(/\r\n/g, '\n').replace(/\r/g, '\n');
            // Escape ALL regular text first so no raw HTML/JavaScript from the
            // LLM or server can reach the DOM via innerHTML (XSS protection).
            // Backticks are not touched by escapeHtml, so inline-code spans
            // survive for the next replacement step.
            segment = escapeHtml(segment);
            // Replace {{PROMPT_SUGGESTION:text}} markers with Bootstrap
            // suggestion buttons. Runs after escapeHtml() so the prompt
            // text is XSS-safe; runs before inline-code handling so button
            // HTML (which contains no backticks) is not disturbed.
            // Wrapped in try/catch so a rendering failure never suppresses
            // the whole assistant bubble on page reload / history re-render
            try {
                segment = renderPromptSuggestions(segment);
            } catch (e) {
                console.warn('[UI] renderPromptSuggestions failed:', e.message);
            }
            // Inline code (`...`) -> <code>...</code>. Content is already
            // escaped by escapeHtml() above; do not escape again to avoid
            // double-encoding entities like &amp; -> &amp;amp;.
            segment = segment.replace(/`([^`\n]+)`/g, function (_, code) {
                return '<code>' + code + '</code>';
            });
            segment = segment.replace(/\n/g, '<br/>');
            result.push(segment);
        }
        return result.join('');
    }

    /**
     * Replace {{PROMPT_SUGGESTION:text}} markers with Bootstrap-based,
     * clickable suggestion buttons rendered inside assistant bubbles.
     *
     * The input segment is already HTML-escaped (escapeHtml() has run), so
     * the extracted prompt text is safe to place inside <button> content
     * and a data-* attribute. The browser decodes HTML entities when the
     * attribute is read back via getAttribute(), so the original text is
     * recovered on click — no raw LLM/server text reaches the DOM.
     *
     * Buttons use type="button" so they cannot accidentally submit a parent
     * form, tabindex="0" for keyboard focus, and aria-label for screen
     * readers.
     *
     * @param {string} segment - HTML-escaped text segment (no code-block fences).
     * @returns {string} Segment with suggestion markers replaced by button HTML.
     */
    function renderPromptSuggestions(segment) {
        if (typeof segment !== 'string') { return ''; }
        return segment.replace(
            /\{\{PROMPT_SUGGESTION:([\s\S]*?)\}\}/g,
            function (match, promptText) {
                // Skip empty suggestions to avoid rendering blank buttons.
                const promptTextFixed = promptText.trim();
                if (promptTextFixed === '') { return match; }
                // promptTextFixed is already HTML-escaped by escapeHtml() upstream.
                return '<button type="button" class="btn btn-primary btn-sm ' +
                    'prompt-suggestion-btn" ' +
                    'data-prompt-text="' + promptTextFixed + '" ' +
                    'title="' + promptTextFixed + '" ' +
                    'aria-label="Send: ' + promptTextFixed + '" ' +
                    'tabindex="0">' +
                    promptTextFixed +
                    '</button>';
            }
        );
    }

    /**
     * Return true if value is a plain object (not null, not array, not Date, etc.).
     *
     * @param {*} value
     * @returns {boolean}
     */
    function isPlainObject(value) {
        if (value === null) { return false; }
        if (typeof value !== 'object') { return false; }
        if (Array.isArray(value)) { return false; }
        return (Object.prototype.toString.call(value) === '[object Object]');
    }

    /**
     * Validate a single chat message entry.
     * Must be a plain object with a string role from VALID_ROLES and a string content.
     *
     * @param {*} msg
     * @returns {boolean}
     */
    function isValidMessage(msg) {
        if (!isPlainObject(msg)) { return false; }
        if (typeof msg.role !== 'string') { return false; }
        if (VALID_ROLES[msg.role.trim()] !== true) { return false; }
        return (typeof msg.content === 'string');
    }

    /**
     * Safe localStorage wrapper. All methods return null/false on error.
     */
    const Storage = {
        getItem(key) {
            const keyFixed = (typeof key === 'string') ? key.trim() : String(key).trim();
            if (keyFixed === '') { return null; }
            try { return localStorage.getItem(keyFixed); }
            catch (e) { console.warn('[Storage] Read error:', e.message); return null; }
        },
        setItem(key, value) {
            const keyFixed = (typeof key === 'string') ? key.trim() : String(key).trim();
            if (keyFixed === '') { return false; }
            try { localStorage.setItem(keyFixed, value); return true; }
            catch (e) { console.warn('[Storage] Write error:', e.message); return false; }
        },
        removeItem(key) {
            const keyFixed = (typeof key === 'string') ? key.trim() : String(key).trim();
            if (keyFixed === '') { return false; }
            try { localStorage.removeItem(keyFixed); return true; }
            catch (e) { console.warn('[Storage] Remove error:', e.message); return false; }
        }
    };

    /**
     * Return the configured API endpoint URL.
     *
     * @returns {string}
     */
    function getApiUrl() {
        return AppState.apiEndpoint || DEFAULT_CONFIG.API_ENDPOINT || '/api/chat';
    }

    /**
     * Bootstrap-based confirmation modal helper.
     * Falls back to direct callback execution when Bootstrap or the modal markup is absent.
     */
    const ConfirmModal = {
        /**
         * Show a confirmation modal and invoke onConfirm when the user accepts.
         *
         * @param {string}   message   - Prompt text shown inside the modal.
         * @param {function} onConfirm - Callback invoked on confirmation.
         */
        show(message, onConfirm) {
            const messageFixed = (typeof message === 'string' ? message.trim() : String(message).trim());
            if (messageFixed === '') { return; }
            const modalEl   = document.getElementById('confirm-modal');
            const messageEl = document.getElementById('confirm-message');
            const okBtn     = document.getElementById('confirm-ok-btn');
            if (!modalEl || !messageEl || !okBtn) {
                // Modal markup missing — proceed immediately.
                if (typeof onConfirm === 'function') { onConfirm(); }
                return;
            }
            messageEl.textContent = messageFixed;
            // Store the pending callback; the OK button's handler is bound once
            // (see initEvents) so we never clone/replace the node — cloning left a
            // detached element that could hold focus and swallow Enter in some
            // embedded runtimes.
            confirmCallback = (typeof onConfirm === 'function') ? onConfirm : null;
            showModal(modalEl);
        }
    };

    /**
     * Show an error modal with the supplied message.
     *
     * @param {string} message
     */
    function showErrorModal(message) {
        const messageFixed = (typeof message === 'string' ? message.trim() : String(message).trim());
        if (messageFixed === '') { return; }
        const modalEl   = document.getElementById('error-modal');
        const messageEl = document.getElementById('error-message');
        if (!modalEl || !messageEl) {
            // Fallback: log to console if markup is missing.
            console.error('[Error Modal]', messageFixed);
            return;
        }
        messageEl.textContent = messageFixed;
        showModal(modalEl);
    }

    /**
     * Return the element that should receive initial focus when a modal opens.
     * Per WAI-ARIA dialog guidance, focus goes to the primary/confirm action
     * (not the close "✕" button, which appears first in the DOM). Falls back to
     * the first focusable element, then the modal itself.
     *
     * @param {HTMLElement} modalEl
     * @returns {HTMLElement}
     */
    function getFocusTarget(modalEl) {
        const primary = modalEl.querySelector('.modal-footer .btn-primary, #confirm-ok-btn');
        if (primary && !primary.disabled) { return primary; }
        const focusableSelectors =
            'a[href], button:not([disabled]):not(.btn-close), input:not([disabled]), ' +
            'select:not([disabled]), textarea:not([disabled]), ' +
            '[tabindex]:not([tabindex="-1"])';
        const focusable = modalEl.querySelectorAll(focusableSelectors);
        return (focusable.length > 0) ? focusable[0] : modalEl;
    }

    /**
     * Keyboard handling for the open modal: Tab/Shift+Tab cycling and Escape to
     * close. Only acts on Tab/Escape so Enter/Space keep activating controls
     * normally. Works across all ES6-capable browsers and embedded runtimes.
     *
     * @param {KeyboardEvent} e
     */
    function handleModalKeydown(e) {
        if (!activeModalEl) { return; }
        if (e.key === 'Escape') {
            e.preventDefault();
            hideModal(activeModalEl);
            return;
        }
        if (e.key !== 'Tab') { return; }
        const focusable = activeModalEl.querySelectorAll(
            'a[href], button:not([disabled]), input:not([disabled]), ' +
            'select:not([disabled]), textarea:not([disabled]), ' +
            '[tabindex]:not([tabindex="-1"])'
        );
        if (!focusable.length) {
            e.preventDefault();
            activeModalEl.focus();
            return;
        }
        const first = focusable[0];
        const last  = focusable[focusable.length - 1];
        if (e.shiftKey) {
            if (document.activeElement === first || (!activeModalEl.contains(document.activeElement))) {
                last.focus();
                e.preventDefault();
            }
            return;
        }
        if (document.activeElement === last || (!activeModalEl.contains(document.activeElement))) {
            first.focus();
            e.preventDefault();
        }
    }

    /**
     * The element that opened the current modal, so focus can return to it on
     * close. Captured defensively so a native file dialog (which steals focus
     * mid-flow) cannot leave it pointing at a stale/hidden element.
     * @type {HTMLElement|null}
     */
    let modalOpenerEl = null;

    /** Pending confirm callback, invoked when the OK button is activated. */
    let confirmCallback = null;

    /**
     * Confirm the currently open confirmation modal: hide it and run the
     * stored callback (if any). Bound once to the OK button in initEvents.
     */
    function confirmModalOk() {
        const cb = confirmCallback;
        confirmCallback = null;
        const modalEl = document.getElementById('confirm-modal');
        if (modalEl) { hideModal(modalEl); }
        if (typeof cb === 'function') { cb(); }
    }

    /**
     * Show a modal and move focus into it.
     *
     * We drive the modal entirely ourselves (display + .show class) and do NOT
     * use bootstrap.Modal: Bootstrap 5 installs its own enforceFocus/keydown
     * handlers on the document, which have been observed to conflict with the
     * handling below in some environments. Owning the modal fully keeps
     * keyboard control predictable. The .modal/.modal-dialog markup is
     * unchanged, so Bootstrap's styles still apply.
     *
     * Note: on embedded Chromium/CEF hosts, keyboard focus can fail to return
     * to the page after a *native* OS dialog (e.g. the file-import picker)
     * closes. That is a focus-handoff issue in the native host application
     * embedding the browser, not something a web page can reliably correct —
     * CEF's own focus callbacks don't fire in that state either, so there is
     * no DOM-level signal to hook. It needs a fix on the host side (e.g. the
     * host explicitly reclaiming input focus for the browser widget when the
     * app window is reactivated). This function still does the correct,
     * standard thing for every environment where focus behaves normally.
     *
     * @param {HTMLElement} modalEl
     */
    function showModal(modalEl) {
        // Record the opener only if it is a connected, visible element that is
        // not itself inside a modal — otherwise keep the previously known opener.
        const candidate = document.activeElement;
        if (candidate instanceof HTMLElement &&
                candidate.isConnected &&
                !candidate.closest('.modal') &&
                candidate !== modalEl) {
            modalOpenerEl = candidate;
        }
        modalEl.setAttribute('tabindex', '-1');
        modalEl.style.display = 'block';
        modalEl.style.backgroundColor = 'rgba(0,0,0,0.5)';
        modalEl.classList.add('show');
        activeModalEl = modalEl;
        document.addEventListener('keydown', handleModalKeydown);
        // Move focus into the modal immediately so keyboard users start inside it.
        try {
            getFocusTarget(modalEl).focus();
        } catch (e) {
            console.warn('[Modal] Could not move focus into modal:', e.message);
        }
    }

    /**
     * Hide the modal and restore focus to the element that opened it.
     *
     * @param {HTMLElement} modalEl
     */
    function hideModal(modalEl) {
        if (activeModalEl === modalEl) {
            activeModalEl = null;
            document.removeEventListener('keydown', handleModalKeydown);
        }
        modalEl.style.display = 'none';
        modalEl.classList.remove('show');
        // Return focus to the opener if it is still usable; fall back to the
        // chat input, then body, so focus never gets trapped on a closed modal.
        const nextFocus = (modalOpenerEl && modalOpenerEl.isConnected) ? modalOpenerEl : DOM.input;
        modalOpenerEl = null;
        try {
            if (nextFocus && typeof nextFocus.focus === 'function') {
                nextFocus.focus();
            } else if (document.body) {
                document.body.focus();
            }
        } catch (e) {
            console.warn('[Modal] Could not restore focus after close:', e.message);
        }
    }


    // =============================================================================
    // SECTION 4: TOKEN ESTIMATION & HISTORY MANAGEMENT
    // =============================================================================

    /**
     * Estimate token count for a text string using a character-based heuristic.
     * Deliberately fast and approximate (±20 % typical).
     *
     * @param {string} text
     * @returns {number}
     */
    function estimateTokens(text) {
        if (typeof text !== 'string') { return 0; }
        if (!text.length) { return 0; }
        return Math.ceil(text.length / CHARS_PER_TOKEN);
    }

    /**
     * Calculate the total estimated token count of the current chat history,
     * optionally including a pending user message that has not yet been appended.
     * Also includes the system prompt because it is always prepended to the
     * message payload sent to the LLM. Uses the same content-only heuristic
     * as the PHP backend (no role prefix).
     *
     * @param {string} [pendingMessage] - Message about to be sent.
     * @returns {number}
     */
    function getHistoryTokenCount(pendingMessage) {
        let total = 0;
        if (!Array.isArray(AppState.chatHistory)) { return 0; }
        for (const msg of AppState.chatHistory) {
            if (!isValidMessage(msg)) { continue; }
            total += estimateTokens(msg.content);
        }
        if (typeof pendingMessage === 'string') {
            if (pendingMessage.length > 0) { total += estimateTokens(pendingMessage); }
        }
        if (typeof AppState.systemPrompt === 'string') {
            if (AppState.systemPrompt.length > 0) { total += estimateTokens(AppState.systemPrompt); }
        }
        return total;
    }

    /**
     * Persist AppState.chatHistory to localStorage and refresh the export button.
     */
    function saveHistoryToStorage() {
        try {
            if (!Array.isArray(AppState.chatHistory)) { AppState.chatHistory = []; }
            Storage.setItem('assistant_chat_history', JSON.stringify(AppState.chatHistory));
            updateExportButtonVisibility();
        } catch (e) {
            console.warn('[History] Save failed:', e.message);
        }
    }

    /**
     * Show or hide the export button depending on whether there is anything to export.
     */
    function updateExportButtonVisibility() {
        const exportBtn = document.getElementById('export-conversation-btn');
        if (!exportBtn) { return; }
        let hasData = false;
        if (AppState.responseMode === 2) {
            if (Array.isArray(AppState.chatHistory)) { hasData = (AppState.chatHistory.length > 0); }
        } else {
            hasData = (AppState.hasSessionConversation === true);
        }
        exportBtn.style.display = hasData ? '' : 'none';
    }

    /**
     * Load chat history from localStorage into AppState.chatHistory.
     * Invalid or unrecognised entries are silently discarded.
     */
    function loadHistoryFromStorage() {
        try {
            const stored = Storage.getItem('assistant_chat_history');
            if (!stored) { AppState.chatHistory = []; return; }
            const parsed = JSON.parse(stored);
            if (!Array.isArray(parsed)) { AppState.chatHistory = []; return; }
            AppState.chatHistory = parsed.filter(isValidMessage);
        } catch (e) {
            console.warn('[History] Load failed:', e.message);
            AppState.chatHistory = [];
        }
    }

    /**
     * Clear the in-memory history and remove it from localStorage.
     */
    function clearHistory() {
        AppState.chatHistory = [];
        Storage.removeItem('assistant_chat_history');
    }

    /**
     * Fetch the conversation history from the API (response mode 1 only)
     * and render each message into the chat box.
     */
    function fetchConversationHistoryFromApi() {
        fetch(getApiUrl(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'get_conversation_history' })
        })
        .then((res) => {
            if (!res.ok) { throw new Error('HTTP ' + res.status); }
            return res.json();
        })
        .then((data) => {
            if (isPlainObject(data) && data.success === true && Array.isArray(data.conversation_history)) {
                for (const msg of data.conversation_history) {
                    if (!isValidMessage(msg)) { continue; }
                    // Re-render media attachments persisted in server-side history (mode 1).
                    if (msg.role === 'assistant' &&
                        typeof msg.media_action === 'string' && msg.media_action.trim().length > 0 &&
                        typeof msg.media_data === 'string' && msg.media_data.trim().length > 0
                    ) {
                        const actionFixed = msg.media_action.trim();
                        const mediaFixed = msg.media_data.trim();
                        if (['#LOOP_VIDEO', '#LOOP_VIDEO_FROM_DIRECTORY'].includes(actionFixed)) {
                            appendVideoMessage(mediaFixed);
                        } else if (['#GET_IMAGE', '#GET_IMAGE_FROM_DIRECTORY'].includes(actionFixed)) {
                            appendImageMessage(mediaFixed);
                        }
                    }
                    if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
                        appendMessage(msg.role, msg.content);
                    }
                }
            }
        })
        .catch((err) => {
            console.warn('[History] Fetch from API failed:', err.message);
        });
    }

    /**
     * Export the current conversation to a JSON file download.
     * In streaming mode (2) uses the in-memory history; in legacy mode (1)
     * requests the serialised history from the API.
     */
    function exportConversation() {
        if (AppState.responseMode === 2) {
            const dataToExport = Array.isArray(AppState.chatHistory) ? AppState.chatHistory : [];
            if (!dataToExport.length) {
                showErrorModal('There is no data to export!');
                return;
            }
            triggerJsonDownload(
                JSON.stringify(dataToExport, null, 2),
                `conversation_${isoFilenameTimestamp()}.json`
            );
            return;
        }
        // Mode 1: server-side export.
        fetch(getApiUrl(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'export_conversation' })
        })
        .then((res) => res.text())
        .then((text) => {
            // The server may return a JSON error envelope or raw JSON data.
            // Attempt to detect an error envelope; if it is one, throw.
            // If not (SyntaxError or no error key), treat the raw text as the export.
            try {
                const data = JSON.parse(text);
                if (isPlainObject(data) && data.error) {
                    throw new Error(data.message || 'Failed to export conversation');
                }
            } catch (e) {
                if (!(e instanceof SyntaxError)) { throw e; }
                // SyntaxError → raw non-JSON body (unusual but handled).
            }
            triggerJsonDownload(text, `conversation_${isoFilenameTimestamp()}.json`);
        })
        .catch((err) => {
            console.warn('[Export] Error:', err.message);
            showErrorModal('Failed to export conversation: ' + err.message);
        });
    }

    /**
     * Trigger a browser file download with JSON content.
     *
     * @param {string} jsonContent - The string content to download.
     * @param {string} filename    - Suggested filename for the download.
     */
    function triggerJsonDownload(jsonContent, filename) {
        try {
            const jsonContentFixed = (typeof jsonContent === 'string') ? jsonContent.trim() : '';
            if (jsonContentFixed === '') {
                showErrorModal('No data to download.');
                return;
            }
            const filenameFixed = (typeof filename === 'string') ? filename.trim() : '';
            if (filenameFixed === '') {
                showErrorModal('Invalid download filename!');
                return;
            }
            const blob = new Blob([jsonContentFixed], { type: 'application/json' });
            const url  = URL.createObjectURL(blob);
            const a    = document.createElement('a');
            a.href     = url;
            a.download = filenameFixed;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (e) {
            console.warn('[Download] Failed:', e.message);
            showErrorModal('Download failed: ' + e.message);
        }
    }

    /**
     * Return an ISO 8601 timestamp string safe for use in filenames
     * (colons and dots replaced with hyphens, trimmed to seconds).
     *
     * @returns {string}  e.g. "2025-04-15T14-30-00"
     */
    function isoFilenameTimestamp() {
        return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    }

    /**
     * Import a conversation from a JSON File object.
     * Validates structure and role values before accepting.
     *
     * @param {File} file
     */
    function importConversation(file) {
        if (!file) { return; }
        AppState.sessionEpoch += 1;
        // Stop any ongoing TTS: the imported conversation replaces the current one.
        if (typeof window.TTS === 'object' && typeof window.TTS.stop === 'function') {
            window.TTS.stop();
        }
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                const importedData = JSON.parse(e.target.result);
                if (!Array.isArray(importedData)) {
                    throw new Error('Invalid format: expected a JSON array.');
                }
                const validMessages = importedData
                    .filter(isValidMessage)
                    .map((msg) => {
                        const entry = {
                            role: msg.role.trim(),
                            content: msg.content.trim()
                        };
                        if (
                            typeof msg.media_action === 'string' && msg.media_action.trim().length > 0 &&
                            typeof msg.media_data === 'string' && msg.media_data.trim().length > 0
                        ) {
                            entry.media_action = msg.media_action.trim();
                            entry.media_data = msg.media_data.trim();
                        }
                        return entry;
                    })
                    .filter((msg) => (msg.content.length > 0 || (
                        typeof msg.media_action === 'string' && msg.media_action.trim().length > 0 &&
                        typeof msg.media_data === 'string' && msg.media_data.trim().length > 0)));
                if (!validMessages.length) {
                    throw new Error('No data to import! The file contains no valid messages.');
                }
                if (AppState.responseMode === 2) {
                    AppState.chatHistory = validMessages;
                    saveHistoryToStorage();
                    if (DOM.chatBox) { DOM.chatBox.innerHTML = ''; }
                    AppState.lastUserMessageDiv = null;
                    displayInitialMessage();
                    displayChatHistory();
                    updateExportButtonVisibility();
                    return;
                }
                // Mode 1: send file to server.
                const formData = new FormData();
                formData.append('action', 'import_conversation');
                formData.append('conversation_file', file);
                fetch(getApiUrl(), { method: 'POST', body: formData })
                .then((res) => {
                    if (!res.ok) { throw new Error('HTTP ' + res.status); }
                    return res.json();
                })
                .then((data) => {
                    if (isPlainObject(data) && data.success === true && Array.isArray(data.conversation_history)) {
                        if (DOM.chatBox) { DOM.chatBox.innerHTML = ''; }
                        AppState.lastUserMessageDiv = null;
                        displayInitialMessage();
                        for (const msg of data.conversation_history) {
                            if (!isValidMessage(msg)) { continue; }
                            // Re-render media attachments from imported server-side history (mode 1).
                            if (msg.role === 'assistant' &&
                                typeof msg.media_action === 'string' && msg.media_action.trim().length > 0 &&
                                typeof msg.media_data === 'string' && msg.media_data.trim().length > 0
                            ) {
                                const actionFixed = msg.media_action.trim();
                                const mediaFixed = msg.media_data.trim();
                                if (['#LOOP_VIDEO', '#LOOP_VIDEO_FROM_DIRECTORY'].includes(actionFixed)) {
                                    appendVideoMessage(mediaFixed);
                                } else if (['#GET_IMAGE', '#GET_IMAGE_FROM_DIRECTORY'].includes(actionFixed)) {
                                    appendImageMessage(mediaFixed);
                                }
                            }
                            if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
                                appendMessage(msg.role.trim(), msg.content.trim());
                            }
                        }
                        AppState.hasSessionConversation = true;
                        updateExportButtonVisibility();
                        return;
                    }
                    throw new Error(
                        (isPlainObject(data) && typeof data.error === 'string')
                            ? data.error
                            : 'Import failed'
                    );
                })
                .catch((err) => {
                    console.warn('[Import] Server error:', err.message);
                    showErrorModal('Failed to import conversation: ' + err.message);
                });
            } catch (err) {
                console.warn('[Import] Parse error:', err.message);
                if (typeof err.message === 'string' && err.message.indexOf('No data to import') === 0) {
                    showErrorModal(err.message);
                } else {
                    showErrorModal('Failed to parse conversation file. Please ensure it is a valid JSON file.');
                }
            }
        };
        reader.onerror = () => {
            showErrorModal('Failed to read file. Please try again.');
        };
        reader.readAsText(file);
    }

    /**
     * Reset to a blank session: clears history, resets UI, and notifies the server
     * if in legacy mode. Also aborts any active streaming connection.
     */
    function startNewSession() {
        // Abort any in-flight stream.
        abortActiveStream();
        AppState.sessionEpoch += 1;
        // Stop any ongoing TTS: a restarted conversation must not keep speaking
        // over a cleared / new conversation.
        if (typeof window.TTS === 'object' && typeof window.TTS.stop === 'function') {
            window.TTS.stop();
        }
        if (AppState.responseMode === 1) {
            fetch(getApiUrl(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'clear_session' })
            })
            .then((res) => {
                if (!res.ok) { throw new Error('HTTP ' + res.status); }
                return res.json();
            })
            .then((data) => {
                const cleared = (isPlainObject(data) && (
                    (data.success === true && data.cleared) ||
                    data.error === 'NO_DATA_TO_CLEAR'
                ));
                if (!cleared) {
                    throw new Error(
                        (isPlainObject(data) && typeof data.error === 'string')
                            ? data.error
                            : 'Failed to clear session'
                    );
                }
                AppState.hasSessionConversation = false;
                if (DOM.chatBox) { DOM.chatBox.innerHTML = ''; }
                AppState.lastUserMessageDiv = null;
                displayInitialMessage();
                updateExportButtonVisibility();
            })
            .catch((err) => {
                console.warn('[Session] Clear error:', err.message);
                showErrorModal('Failed to start new session: ' + err.message);
            });
            return;
        }
        clearHistory();
        if (DOM.chatBox) { DOM.chatBox.innerHTML = ''; }
        AppState.lastUserMessageDiv = null;
        displayInitialMessage();
        updateExportButtonVisibility();
    }

    /**
     * Abort the currently active streaming controller, if any.
     */
    function abortActiveStream() {
        if (AppState.streamingController) {
            try { AppState.streamingController.abort(); } catch (e) { /* ignore */ }
            AppState.streamingController = null;
        }
    }

    /**
     * In-flight compression request, shared by all concurrent callers so the
     * server is never hit with duplicate summarise POSTs.
     * @type {Promise|null}
     */
    let _compressionInFlight = null;

    /**
     * Delete the oldest chat history items until the total estimated token
     * count (including an optional pending message) is at or below the
     * configured warning threshold. Used in memory mode 1 where server-side
     * summarisation is disabled and the conversation is kept short by
     * discarding the oldest turns instead.
     *
     * Cross-browser: uses Array.shift() which is ES3 and supported by every
     * browser that can run this application.
     *
     * @param {string} [pendingMessage] - Message about to be sent.
     */
    function pruneHistoryByTokenCount(pendingMessage) {
        if (!Array.isArray(AppState.chatHistory)) { return; }
        if (!AppState.chatHistory.length) { return; }
        let total = getHistoryTokenCount(pendingMessage);
        const maxTokens = Math.round(AppState.warningThreshold * 0.7);
        while (total > maxTokens && AppState.chatHistory.length > 0) {
            AppState.chatHistory.shift();
            total = getHistoryTokenCount(pendingMessage);
        }
        saveHistoryToStorage();
    }

    /**
     * Request the server to compress/summarise the current chat history when it
     * approaches the context limit. Always invokes callback() regardless of outcome
     * to prevent the UI from getting stuck.
     *
     * Robustness:
     * - A client-side AbortController timeout (kept strictly below the server's
     *   own authoritative request limit) guarantees the UI can never deadlock
     *   waiting on a hung request. The client never sends or overrides the
     *   server timeout — it only reads the configured value.
     * - Transient failures (network errors, 404/5xx) are retried with a short
     *   back-off so a momentarily slow summarisation does not wedge the chat.
     * - Concurrent callers share a single in-flight request (debounce/dedupe) so
     *   the LLM is not asked to summarise several times for one send cycle.
     *
     * FIX-BUG-3: Original code never called callback() in the .catch() path or in
     * the "unknown response" branch, causing a permanent UI deadlock.
     *
     * @param {string}        [pendingMessage] - Pending message for token estimation.
     * @param {function|null} [callback]       - Called after compression (or on error).
     */
    function compressHistoryViaApi(pendingMessage, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        if (!Array.isArray(AppState.chatHistory) || (!AppState.chatHistory.length)) {
            cb();
            return;
        }

        // Dedupe: if a compression for the same (or any) turn is already running,
        // wait for it instead of firing a second, competing summarise request.
        if (_compressionInFlight) {
            _compressionInFlight.then(cb, cb);
            return;
        }

        const payload = {
            action: 'summarize',
            conversation_history: AppState.chatHistory
        };
        if (typeof pendingMessage === 'string') {
            if (pendingMessage.length > 0) { payload.pending_message = pendingMessage; }
        }

        // The server enforces its own authoritative request timeout server-side
        // (the user-configured request_timeout, with no fixed minimum — PHP runs
        // up to its max_execution_time). The client must NEVER send or override
        // it. We only READ that configured value so the client's AbortController
        // timeout stays strictly below it, ensuring we always get to decide what
        // happens on a slow summarisation instead of inheriting an opaque error.
        const serverTimeoutSec = (typeof AppState.requestTimeout === 'number' && AppState.requestTimeout > 0)
            ? AppState.requestTimeout
            : DEFAULT_CONFIG.REQUEST_TIMEOUT;
        const CLIENT_TIMEOUT_MS = Math.max((serverTimeoutSec - 5) * 1000, 5000);
        const MAX_ATTEMPTS = 2;
        // Brief delay before a retry so a transient upstream blip is not hit
        // instantly again. Kept small relative to the overall request budget.
        const RETRY_BACKOFF_MS = 1000;

        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        /**
         * Perform a single compression attempt using fetch + AbortController.
         * Resolves with the parsed JSON payload, or rejects on network/HTTP/timeout.
         */
        async function attempt(attemptNo) {
            showThinkingMessage();
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
            try {
                const response = await fetch(getApiUrl(), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
                if (!response.ok) {
                    throw new Error('HTTP ' + response.status);
                }
                return await response.json();
            } catch (err) {
                // Map an AbortController timeout to an explicit timeout error.
                if (err && err.name === 'AbortError') {
                    const timeoutErr = new Error('timeout');
                    timeoutErr.name = 'AbortError';
                    throw timeoutErr;
                }
                throw err;
            } finally {
                clearTimeout(timeoutId);
            }
        }

        /**
         * Run attempts with bounded retry and process the result into AppState.
         */
        async function runWithRetry(attemptNo) {
            try {
                const data = await attempt(attemptNo);
                removeThinkingMessage();
                if (isPlainObject(data) && data.success === true && Array.isArray(data.summarized_history)) {
                    AppState.chatHistory = data.summarized_history.filter(isValidMessage);
                    saveHistoryToStorage();
                    return { done: true };
                }
                if (isPlainObject(data) && data.error === 'NOT_NEEDED') {
                    return { done: true };
                }
                console.warn(
                    '[History] Compression returned unexpected response:',
                    isPlainObject(data) ? data.error : 'non-object'
                );
                return { done: true };
            } catch (err) {
                const isAbort = err && err.name === 'AbortError';
                if (attemptNo < MAX_ATTEMPTS) {
                    console.warn(
                        `[History] Compression request failed (attempt ${attemptNo}), retrying:`,
                        err.message
                    );
                    await sleep(RETRY_BACKOFF_MS);
                    return runWithRetry(attemptNo + 1);
                }
                removeThinkingMessage();
                console.warn('[History] Compression request failed:', err.message);
                return { done: true, error: isAbort ? 'timeout' : 'error' };
            }
        }

        _compressionInFlight = runWithRetry(1).then(
            (result) => {
                _compressionInFlight = null;
                try { cb(); } catch (e) { /* ignore */ }
                return result;
            },
            (err) => {
                _compressionInFlight = null;
                removeThinkingMessage();
                console.warn('[History] Compression request failed:', err && err.message);
                try { cb(); } catch (e) { /* ignore */ }
            }
        );
    }

    // =============================================================================
    // SECTION 5: UI HELPER FUNCTIONS
    // =============================================================================

    /**
     * Append a chat bubble to the chat box.
     *
     * @param {string} sender  - 'user' or any other value (treated as chatbot).
     * @param {string} [text]  - Message text (HTML-escaped before insertion).
     * @param {string} [action] - Optional action/emote prefix.
     */
    function appendMessage(sender, text, action, messageClass) {
        if (!DOM.chatBox) {
            console.warn('[UI] Chat box not initialised');
            return null;
        }
        const senderStr = (typeof sender === 'string') ? sender.trim() : 'chatbot';
        const messageDiv = document.createElement('div');
        let extraClass = '';
        if (typeof messageClass === 'string') {
            const messageClassFixed = messageClass.trim();
            if (messageClassFixed !== '') { extraClass = (' ' + messageClassFixed); }
        }
        messageDiv.className = 'message ' + (senderStr === 'user' ? 'user-message' : 'chatbot-message') + extraClass;
        messageDiv.setAttribute('tabindex', '-1');
        let html = '';
        if (typeof action === 'string') {
            const actionFixed = action.trim();
            if (actionFixed !== '') { html += `<span style="font-style:italic;">*${escapeHtml(actionFixed)}*</span> `; }
        }
        if (typeof text === 'string') {
            if (text.length > 0) {
                // Unescape literal \n sequences that some LLMs emit as the two characters \n.
                const fixedText = text.replace(/\\n/g, '\n');
                html += formatMessageText(fixedText);
            }
        }
        messageDiv.innerHTML = `<div class="bubble">${html}</div>`;
        try {
            DOM.chatBox.appendChild(messageDiv);
            DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        } catch (e) {
            console.warn('[UI] Append error:', e.message);
        }
        return messageDiv;
    }

    /**
     * Return true if url is same-origin with the current page.
     * Relative / scheme-less URLs are treated as same-origin.
     * Invalid/unparseable URLs are treated as same-origin (render directly).
     *
     * @param {string} url - URL to check
     * @returns {boolean} - returns FALSE on remote files, TRUE otherwise
     */
    function isSameOriginUrl(url) {
        if (typeof url !== 'string') { return true; }
        const urlFixed = url.trim();
        if (urlFixed === '') { return true; }
        if (!/^[a-z][a-z0-9+.-]*:/i.test(urlFixed)) { return true; }
        try {
            const parsed = new URL(urlFixed);
            const loc = window.location;
            if (parsed.protocol !== loc.protocol) { return false; }
            if (parsed.hostname !== loc.hostname) { return false; }
            return (parsed.port === loc.port);
        } catch (e) {
            return true;
        }
    }

    /**
     * Render a confirmed-good video into messageDiv, replacing any loader.
     * Genuine load failures fall back to a "Video not found" alert.
     *
     * @param {string} videoPathFixed - video path to render
     * @param {HTMLElement} messageDiv - target DOM ID
     */
    function renderVideo(videoPathFixed, messageDiv) {
        const videoContainer = document.createElement('div');
        videoContainer.className = 'video-container mt-2 mb-3 w-100 text-center';
        const video = document.createElement('video');
        video.src         = videoPathFixed;
        video.controls    = true;
        video.loop        = true;
        video.playsInline = true;
        video.autoplay    = true;
        video.className   = 'chat-video rounded shadow-sm';
        video.style.maxWidth  = '100%';
        video.style.maxHeight = '50vh';
        video.style.height    = 'auto';
        video.onloadedmetadata = () => {
            if (DOM.chatBox) { DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight; }
        };
        video.onerror = () => {
            const errorDiv = document.createElement('div');
            errorDiv.className = 'alert alert-warning mt-2 mb-3 w-100';
            errorDiv.innerHTML = '<strong class="me-2">Video not found:</strong>' + escapeHtml(videoPathFixed);
            messageDiv.innerHTML = '';
            messageDiv.appendChild(errorDiv);
            if (DOM.chatBox) { DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight; }
        };
        messageDiv.innerHTML = '';
        videoContainer.appendChild(video);
        messageDiv.appendChild(videoContainer);
        if (DOM.chatBox) { DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight; }
    }

    /**
     * Append a looping video message to the chat box.
     * Shows a spinner while the HEAD request confirms the video exists.
     *
     * @param {string} videoPath - Full URL path to the video file (no media/ prefix added here).
     */
    function appendVideoMessage(videoPath) {
        if (!DOM.chatBox) { return; }
        if (typeof videoPath !== 'string') { return; }
        const videoPathFixed = videoPath.trim();
        if (videoPathFixed === '') { return; }
        const messageDiv = document.createElement('div');
        messageDiv.className = 'message chatbot-message';
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'text-center mt-2 mb-3 w-100';
        loadingDiv.innerHTML =
            '<div class="spinner-border text-secondary" role="status" ' +
            'style="width:2rem;height:2rem;">' +
            '<span class="visually-hidden">Loading...</span></div>' +
            '<div class="small text-muted mt-2">Loading video...</div>';
        messageDiv.appendChild(loadingDiv);
        DOM.chatBox.appendChild(messageDiv);
        DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        // Remote (cross-origin) URLs: skip the HEAD probe. Browsers block
        // cross-origin HEAD requests via CORS and many remote hosts reject HEAD
        // outright, so the probe fails even for valid media. Render directly;
        // the video onerror handler catches genuine failures. Same-origin URLs
        // are still HEAD-checked first.
        if (!isSameOriginUrl(videoPathFixed)) {
            renderVideo(videoPathFixed, messageDiv);
            return;
        }
        fetch(videoPathFixed, { method: 'HEAD' })
        .then((response) => {
            if (!response.ok) { throw new Error('Video not found'); }
            renderVideo(videoPathFixed, messageDiv);
        })
        .catch(() => {
            const errorDiv = document.createElement('div');
            errorDiv.className = 'alert alert-warning mt-2 mb-3 w-100';
            errorDiv.innerHTML = '<strong class="me-2">Video not found:</strong>' + escapeHtml(videoPathFixed);
            messageDiv.innerHTML = '';
            messageDiv.appendChild(errorDiv);
            DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        });
    }

    /**
     * Render a confirmed-good image into messageDiv, replacing any loader.
     * Genuine load failures fall back to an "Image not found" alert.
     *
     * @param {string} imagePathFixed - image path to render
     * @param {HTMLElement} messageDiv - target DOM ID
     */
    function renderImage(imagePathFixed, messageDiv) {
        const imageContainer = document.createElement('div');
        imageContainer.className = 'video-container mt-2 mb-3 w-100 text-center';
        const image = document.createElement('img');
        image.alt          = '';
        image.className    = 'chat-image img-fluid rounded shadow-sm';
        image.style.cursor = 'pointer';
        image.style.maxHeight = '50vh';
        image.tabIndex     = 0;
        image.setAttribute('role', 'button');
        image.setAttribute('aria-label', 'Open image preview');
        image.addEventListener('click', () => {
            showImagePreview(imagePathFixed);
        });
        // Keyboard: open the preview with Enter or Space (EU accessibility compliance).
        image.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                showImagePreview(imagePathFixed);
            }
        });
        image.onload = () => {
            if (DOM.chatBox) { DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight; }
        };
        image.onerror = () => {
            const errorDiv = document.createElement('div');
            errorDiv.className = 'alert alert-warning mt-2 mb-3 w-100';
            errorDiv.innerHTML = '<strong class="me-2">Image not found:</strong>' + escapeHtml(imagePathFixed);
            messageDiv.innerHTML = '';
            messageDiv.appendChild(errorDiv);
            if (DOM.chatBox) { DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight; }
        };
        image.src = imagePathFixed;
        messageDiv.innerHTML = '';
        imageContainer.appendChild(image);
        messageDiv.appendChild(imageContainer);
        if (DOM.chatBox) { DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight; }
    }

    /**
     * Append a static image message to the chat box.
     * Shows a spinner while the HEAD request confirms the image exists.
     * Renders with the same responsive bounds as a looping video.
     *
     * @param {string} imagePath - Full URL path to the image file.
     */
    function appendImageMessage(imagePath) {
        if (!DOM.chatBox) { return; }
        if (typeof imagePath !== 'string') { return; }
        const imagePathFixed = imagePath.trim();
        if (imagePathFixed === '') { return; }
        const messageDiv = document.createElement('div');
        messageDiv.className = 'message chatbot-message';
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'text-center mt-2 mb-3 w-100';
        loadingDiv.innerHTML =
            '<div class="spinner-border text-secondary" role="status" ' +
            'style="width:2rem;height:2rem;">' +
            '<span class="visually-hidden">Loading...</span></div>' +
            '<div class="small text-muted mt-2">Loading image...</div>';
        messageDiv.appendChild(loadingDiv);
        DOM.chatBox.appendChild(messageDiv);
        DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        // Remote (cross-origin) URLs: skip the HEAD probe. Browsers block
        // cross-origin HEAD requests via CORS and many remote hosts reject HEAD
        // outright, so the probe fails even for valid images. Render directly;
        // the img onerror handler catches genuine failures. Same-origin URLs
        // are still HEAD-checked first.
        if (!isSameOriginUrl(imagePathFixed)) {
            renderImage(imagePathFixed, messageDiv);
            return;
        }
        fetch(imagePathFixed, { method: 'HEAD' })
        .then((response) => {
            if (!response.ok) { throw new Error('Image not found'); }
            renderImage(imagePathFixed, messageDiv);
        })
        .catch(() => {
            const errorDiv = document.createElement('div');
            errorDiv.className = 'alert alert-warning mt-2 mb-3 w-100';
            errorDiv.innerHTML = '<strong class="me-2">Image not found:</strong>' + escapeHtml(imagePathFixed);
            messageDiv.innerHTML = '';
            messageDiv.appendChild(errorDiv);
            DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        });
    }

    /**
     * Show a full-screen image preview popup.
     * Elegant, theme-aware lightbox: dark blurred backdrop, rounded image surface
     * that scales to fit the viewport, a loading spinner while the image fetches,
     * an error state on failure, and a dismiss button. Closes on Escape or a click
     * outside the dialog.
     *
     * @param {string} imageSrc - The image source URL.
     */
    function showImagePreview(imageSrc) {
        if (typeof imageSrc !== 'string') { return; }
        const imageSrcFixed = imageSrc.trim();
        if (imageSrcFixed === '') { return; }
        let modalEl = document.getElementById('image-preview-modal');
        if (!modalEl) {
            modalEl = document.createElement('div');
            modalEl.id = 'image-preview-modal';
            modalEl.className = 'modal fade image-preview-modal';
            modalEl.setAttribute('tabindex', '-1');
            modalEl.setAttribute('role', 'dialog');
            modalEl.setAttribute('aria-modal', 'true');
            modalEl.setAttribute('aria-hidden', 'true');
            modalEl.innerHTML =
                '<div class="modal-dialog modal-dialog-centered image-preview-dialog" role="document">' +
                '<div class="modal-content image-preview-content" role="document">' +
                '<div class="modal-body p-0 image-preview-body text-center">' +
                '<div class="image-preview-loading d-none">' +
                '<div class="spinner-border text-secondary" role="status" ' +
                'style="width:2.5rem;height:2.5rem;">' +
                '<span class="visually-hidden">Loading image...</span></div>' +
                '<div class="mt-2 small text-muted">Loading image...</div>' +
                '</div>' +
                '<div class="image-preview-wrapper position-relative d-inline-block">' +
                '<img src="" class="image-preview-img img-fluid d-none" ' +
                'alt="Image preview" id="image-preview-img">' +
                '<button type="button" class="image-preview-download" aria-label="Download image" title="Download image">' +
                '<img src="/media/bootstrap_icons/download.svg" width="16" height="16" alt="" aria-hidden="true">' +
                '</button>' +
                '<button type="button" class="image-preview-close" aria-label="Close preview" title="Close">' +
                '<img src="/media/bootstrap_icons/x.svg" width="16" height="16" alt="" aria-hidden="true">' +
                '</button>' +
                '</div>' +
                '<div class="image-preview-error d-none">' +
                '<div class="text-center">' +
                '<div class="mb-2">&#x26A0;</div>' +
                '<div>Failed to load image</div>' +
                '</div>' +
                '</div>' +
                '</div>' +
                '</div>' +
                '</div>';
            document.body.appendChild(modalEl);
            // Click outside the dialog (on the darkened backdrop) closes the preview.
            modalEl.addEventListener('click', function (e) {
                if (e.target === modalEl) { hideModal(modalEl); }
            });
            // Dismiss button closes the preview.
            const closeBtn = modalEl.querySelector('.image-preview-close');
            if (closeBtn) {
                closeBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    hideModal(modalEl);
                });
            }
            // Download button downloads the current image.
            const dlBtn = modalEl.querySelector('.image-preview-download');
            if (dlBtn) {
                dlBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const img = modalEl.querySelector('#image-preview-img');
                    if (!img || !img.src) { return; }
                    const a = document.createElement('a');
                    a.href = img.src;
                    a.download = '';
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                });
            }
        }
        const imgEl = modalEl.querySelector('#image-preview-img');
        const loadingEl = modalEl.querySelector('.image-preview-loading');
        const errorEl = modalEl.querySelector('.image-preview-error');
        // Reset state for a fresh preview.
        if (imgEl) { imgEl.classList.add('d-none'); }
        if (loadingEl) { loadingEl.classList.remove('d-none'); }
        if (errorEl) { errorEl.classList.add('d-none'); }
        // Load the image, toggling between loading / image / error states.
        if (imgEl) {
            imgEl.onload = () => {
                if (loadingEl) { loadingEl.classList.add('d-none'); }
                if (errorEl) { errorEl.classList.add('d-none'); }
                imgEl.classList.remove('d-none');
            };
            imgEl.onerror = () => {
                if (loadingEl) { loadingEl.classList.add('d-none'); }
                if (errorEl) { errorEl.classList.remove('d-none'); }
            };
            imgEl.src = imageSrcFixed;
        }
        showModal(modalEl);
    }

    /**
     * Insert a "…is thinking" indicator at the bottom of the chat box.
     */
    function showThinkingMessage() {
        if (!DOM.chatBox) { return; }
        AppState.thinkingMessageDiv = document.createElement('div');
        AppState.thinkingMessageDiv.className = 'message chatbot-message thinking';
        AppState.thinkingMessageDiv.innerHTML =
            `<div class="bubble"><em>${escapeHtml(AppState.chatbotName)}` +
            ' is thinking<span class="dots">.</span></em></div>';
        DOM.chatBox.appendChild(AppState.thinkingMessageDiv);
        DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        animateDots(AppState.thinkingMessageDiv.querySelector('.dots'));
    }

    /**
     * Remove the thinking indicator if it is present.
     */
    function removeThinkingMessage() {
        if (!AppState.thinkingMessageDiv) { return; }
        if (AppState.thinkingMessageDiv.parentNode) {
            AppState.thinkingMessageDiv.parentNode.removeChild(AppState.thinkingMessageDiv);
        }
        AppState.thinkingMessageDiv = null;
    }

    /**
     * Animate the trailing dots in a thinking bubble.
     * Stops automatically when the thinking div is removed.
     *
     * @param {Element|null} span - The .dots element to animate.
     */
    function animateDots(span) {
        if (!span) { return; }
        let dots = 1;
        const intervalId = setInterval(() => {
            if (!AppState.thinkingMessageDiv) {
                clearInterval(intervalId);
                return;
            }
            dots = (dots % 3) + 1;
            span.textContent = '.'.repeat(dots);
        }, 500);
    }

    /**
     * Decode a base64 WAV string and play it through the Web Audio API.
     * Stops any currently playing audio first.
     *
     * @param {string} base64 - Base64-encoded WAV data.
     */
    function playAudioFromBase64(base64) {
        if (typeof base64 !== 'string') { return; }
        const base64Fixed = base64.trim();
        if (base64Fixed === '') { return; }
        try {
            // Stop and release any previously playing audio.
            if (AppState.currentAudio) {
                try {
                    AppState.currentAudio.pause();
                    AppState.currentAudio.src = '';
                } catch (e) { /* ignore */ }
                AppState.currentAudio = null;
            }
            let byteCharacters;
            try {
                byteCharacters = atob(base64Fixed);
            } catch (e) {
                console.warn('[Audio] Base64 decode error:', e.message);
                return;
            }
            if (typeof byteCharacters !== 'string') {
                console.warn('[Audio] Decoded value is not a string');
                return;
            }
            if (!byteCharacters.length) {
                console.warn('[Audio] Decoded value is empty');
                return;
            }
            const byteArray = new Uint8Array(byteCharacters.length);
            for (let i = 0; i < byteCharacters.length; i++) {
                byteArray[i] = byteCharacters.charCodeAt(i);
            }
            const audioBlob = new Blob([byteArray], { type: 'audio/wav' });
            const audioUrl  = URL.createObjectURL(audioBlob);
            const audio     = new Audio(audioUrl);
            AppState.currentAudio = audio;
            audio.onended = () => {
                URL.revokeObjectURL(audioUrl);
                AppState.currentAudio = null;
            };
            audio.onerror = () => {
                URL.revokeObjectURL(audioUrl);
                AppState.currentAudio = null;
                console.warn('[Audio] Playback error');
            };
            audio.play().catch((err) => {
                console.warn('[Audio] Play blocked by browser policy:', err.message);
                AppState.currentAudio = null;
            });
        } catch (e) {
            console.warn('[Audio] Unexpected error:', e.message);
        }
    }

    // =============================================================================
    // SECTION 6: STREAMING MODE — DIRECT LLAMA.CPP CONNECTION
    // =============================================================================

    /**
     * Open a streaming connection directly to the llama.cpp server, progressively
     * render the response, and push the completed exchange to chat history.
     *
     * FIX-BUG-1: Added `completed` flag to prevent the callback from firing twice
     * when both a finish_reason chunk and the natural stream-end (result.done)
     * arrive in the same session.
     *
     * FIX-BUG-4: res.body is null-checked before calling .getReader().
     *
     * FIX-BUG-6: A `skipCompression` parameter prevents infinite recursion when
     * compression does not reduce token count below the threshold.
     *
     * @param {string}   userMessage      - The message to send.
     * @param {function} callback         - Invoked with the final reply string (or null).
     * @param {boolean}  [skipCompression] - If true, skip the pre-flight compression check.
     */
    async function connectToLlamaDirect(userMessage, callback, skipCompression) {
        const userMessageFixed = (typeof userMessage === 'string') ? userMessage.trim() : '';
        if (userMessageFixed === '') {
            if (typeof callback === 'function') { callback(null); }
            return;
        }
        // FIX-BUG-6: Only attempt compression once per send cycle.
        if (!skipCompression) {
            const currentTokens = getHistoryTokenCount(userMessageFixed);
            if (currentTokens > AppState.warningThreshold && AppState.chatHistory.length > 0) {
                if (AppState.memoryMode === 1) {
                    pruneHistoryByTokenCount(userMessageFixed);
                } else {
                    await new Promise((resolve) => {
                        compressHistoryViaApi(userMessageFixed, () => resolve());
                    });
                    return connectToLlamaDirect(userMessageFixed, callback, true);
                }
            }
        }
        // Build the messages array: optional system prompt + history + new user turn.
        const messages = [];
        if (typeof AppState.systemPrompt === 'string' && AppState.systemPrompt.length > 0) {
            messages.push({ role: 'system', content: AppState.systemPrompt });
        }
        if (Array.isArray(AppState.chatHistory)) {
            for (const msg of AppState.chatHistory) {
                if (!isValidMessage(msg)) { continue; }
                messages.push({ role: msg.role, content: msg.content });
            }
        }
        messages.push({ role: 'user', content: userMessageFixed });
        let payload;
        try {
            payload = JSON.stringify({
                messages: messages,
                stream: true,
                max_tokens: AppState.llmMaxResponseTokens
            });
        } catch (e) {
            console.warn('[Stream] Payload serialisation error:', e.message);
            if (typeof callback === 'function') { callback(null); }
            return;
        }
        // Abort any previous in-flight request.
        abortActiveStream();
        AppState.streamingController = new AbortController();
        showThinkingMessage();
        const streamFetchOpts = {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'text/event-stream'
            },
            body: payload,
            signal: AppState.streamingController.signal
        };

        // Double-callback guard so finish_reason=stop AND the natural stream-end
        // (result.done) cannot both fire the caller's callback. (FIX-BUG-1)
        let completed = false;
        let assistantMessage = '';
        AppState.streamingAssistantMessage = '';

        // Create the streaming message bubble.
        const messageDiv = document.createElement('div');
        messageDiv.className = 'message chatbot-message';
        messageDiv.innerHTML =
            '<div class="bubble">' +
            '<span class="stream-content"></span>' +
            '</div>';
        AppState.streamingMessageDiv = messageDiv;
        if (DOM.chatBox) {
            DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        }

        /**
         * Finalise the stream: hide the cursor dot, persist the exchange,
         * and invoke the caller's callback. Idempotent via `completed`.
         *
         * @param {ReadableStreamDefaultReader} reader - The reader to cancel.
         */
        function finalise(reader) {
            if (completed) { return; }
            completed = true;
            try {
                const dots = messageDiv.querySelector('.dots');
                if (dots) { dots.style.display = 'none'; }
                const shouldSave = (assistantMessage.length > 0);
                if (shouldSave) {
                    AppState.chatHistory.push({ role: 'user', content: userMessageFixed });
                    AppState.chatHistory.push({ role: 'assistant', content: assistantMessage });
                    saveHistoryToStorage();
                    // Speak the completed streaming reply through TTS (only when enabled).
                    maybeSpeak(assistantMessage);
                }
                if (AppState.userStoppedStream) { AppState.userStoppedStream = false; }
                AppState.streamingMessageDiv = null;
                if (reader) {
                    reader.cancel().catch(() => { /* ignore */ });
                }
                if (typeof callback === 'function') {
                    try {
                        callback(shouldSave ? assistantMessage : null);
                    } catch (cbErr) {
                        console.warn('[Stream] Callback error:', cbErr.message);
                        try { finishProcessing(); } catch (fpErr) { /* ignore */ }
                    }
                }
                AppState.streamingAssistantMessage = '';
                AppState.lastUserMessageText = '';
            } catch (e) {
                console.warn('[Stream] Finalise error:', e.message);
                try { finishProcessing(); } catch (fpErr) { /* ignore */ }
            }
        }

        /**
         * Process a single decoded SSE line. Returns true if the stream
         * reached a terminal finish_reason and should stop.
         */
        function handleLine(line) {
            if (typeof line !== 'string') { return false; }
            line = line.trim();
            if (line.length < 6 || line.indexOf('data: ') !== 0) { return false; }
            const dataStr = line.substring(6).trim();
            // Exact-match the [DONE] sentinel (case-insensitive). (FIX-WARN-2)
            if (dataStr.toUpperCase() === '[DONE]') { return false; }
            try {
                const data    = JSON.parse(dataStr);
                const choices = data && Array.isArray(data.choices) ? data.choices : null;
                const choice0 = choices && choices.length > 0 ? choices[0] : null;
                const delta   = choice0 && isPlainObject(choice0.delta) ? choice0.delta : null;
                const content = delta && typeof delta.content === 'string' ? delta.content : '';
                if (content.length > 0) {
                    assistantMessage += content;
                    AppState.streamingAssistantMessage = assistantMessage;
                    const contentSpan = messageDiv.querySelector('.stream-content');
                    if (contentSpan) {
                        contentSpan.innerHTML = formatMessageText(assistantMessage);
                        if (DOM.chatBox && !messageDiv.parentNode) {
                            DOM.chatBox.appendChild(messageDiv);
                            DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
                        } else if (DOM.chatBox) {
                            DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
                        }
                    }
                }
                const finishReason = choice0 &&
                    typeof choice0.finish_reason === 'string'
                    ? choice0.finish_reason
                    : null;
                return finishReason === 'stop' ||
                       finishReason === 'length' ||
                       finishReason === 'abort';
            } catch (e) {
                // Malformed JSON in an SSE line — skip it.
                return false;
            }
        }

        // FIX-BUG-4: res.body is null-checked before calling .getReader().
        let reader;
        let res;
        try {
            res = await fetch(AppState.llmEndpoint, streamFetchOpts);
            if (!res.ok) { throw new Error('HTTP ' + res.status); }
            if (!res.body || typeof res.body.getReader !== 'function') {
                throw new Error('Response body is null; Streams API may not be supported.');
            }
            reader = res.body.getReader();
            removeThinkingMessage();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const result = await reader.read();
                if (result.done) { break; }
                let chunk = '';
                if (result.value instanceof Uint8Array ||
                        (typeof ArrayBuffer !== 'undefined' && result.value instanceof ArrayBuffer)) {
                    chunk = decoder.decode(result.value, { stream: true });
                } else {
                    chunk = String(result.value);
                }
                buffer += chunk;
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';   // Keep the incomplete tail.
                for (const line of lines) {
                    if (handleLine(line)) {
                        finalise(reader);
                        return;
                    }
                }
            }
            finalise(reader);
        } catch (err) {
            removeThinkingMessage();
            // Stream read error (includes AbortError on cancellation).
            if (err && err.name !== 'AbortError') {
                console.warn('[Stream] Connection error:', err.message);
                // Surface server error bodies (e.g. LLM engine exceed_context_size_error)
                // in the chat window instead of silently doing nothing.
                if (res && (!res.ok)) {
                    try {
                        const errData = await res.json();
                        let errMsg = null;
                        if (
                            isPlainObject(errData) &&
                            isPlainObject(errData.error) &&
                            typeof errData.error.message === 'string'
                        ) {
                            errMsg = errData.error.message.trim();
                        } else if (typeof errData.message === 'string') {
                            errMsg = errData.message.trim();
                        }
                        if (errMsg) {
                            appendMessage('chatbot', 'ERROR: ' + escapeHtml(errMsg));
                        }
                    } catch (e) {
                        // Body was not JSON or could not be read; nothing to surface.
                    }
                }
            }
            try {
                if (typeof callback === 'function') { callback(null); }
            } catch (cbErr) {
                console.warn('[Stream] Connection callback error:', cbErr.message);
                try { finishProcessing(); } catch (fpErr) { /* ignore */ }
            }
        }
    }

    // =============================================================================
    // SECTION 7: API COMMUNICATION
    // =============================================================================

    /**
     * POST a user message to the proxy API and invoke callback with the parsed response.
     * On any error, callback receives { error: '<description>' }.
     *
     * @param {string}   message - Message to send
     * @param {function} callback - Receives a plain object response or { error: string }.
     */
    function sendToApi(message, callback) {
        const messageFixed = (typeof message === 'string') ? message.trim() : '';
        if (messageFixed === '') {
            if (typeof callback === 'function') {
                try {
                    callback({ error: 'Invalid message' });
                } catch (e) { /* ignore */ }
            }
            return;
        }
        fetch(getApiUrl(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: messageFixed })
        })
        .then((res) => {
            return res.json().then(
                (data) => ({ ok: res.ok, status: res.status, data }),
                () => ({ ok: res.ok, status: res.status, data: null })
            );
        })
        .then(({ ok, status, data }) => {
            const safeData = isPlainObject(data) ? data : {};
            if (AppState.responseMode === 1 && ok && (!safeData.error)) {
                AppState.hasSessionConversation = true;
                updateExportButtonVisibility();
            }
            const hasMeaningfulBody =
                typeof safeData.reply === 'string' ||
                typeof safeData.error === 'string' ||
                typeof safeData.response_action === 'string';
            if ((!ok) && (!hasMeaningfulBody)) {
                if (typeof callback === 'function') {
                    try {
                        callback({
                            error: 'Connection error',
                            message: 'HTTP ' + status
                        });
                    } catch (e) { /* ignore */ }
                }
                return;
            }
            if (typeof callback === 'function') {
                try { callback(safeData); } catch (e) { /* ignore */ }
            }
        })
        .catch((err) => {
            const msg = (err && err.message) ? err.message : String(err || 'Network error');
            console.warn('[API] Error:', msg);
            if (typeof callback === 'function') {
                try {
                    callback({ error: 'Connection error', message: msg });
                } catch (e) { /* ignore */ }
            }
        });
    }

    // =============================================================================
    // SECTION 7.5: LOCAL ARITHMETIC EVALUATION (CALCULATOR)
    // =============================================================================
    // Evaluates pure arithmetic expressions client-side so the chatbot replies
    // instantly as a calculator with no call to /api/chat. Mirrors
    // ChatController::tryEvaluateArithmetic() / tokenizeArithmetic() /
    // toReversePolish() / evaluateReversePolish() in PHP: a dependency-free
    // tokenizer + shunting-yard + RPN evaluator. No eval() / new Function() /
    // equivalent ever touches user input, so code injection is impossible by
    // construction. Division/modulo by zero, mismatched parentheses, malformed
    // numbers, function domain violations and non-finite results all cause a
    // graceful non-match so the caller falls back to the normal chat path.
    // Trigonometric functions (sin, cos, tg, ctg) expect their argument in
    // degrees and are snapped to clean values to counter floating-point noise
    // (e.g. sin(30) -> 0.5, cos(90) -> 0, ctg(90) -> 0).
    // =============================================================================

    /**
     * Whitelisted arithmetic functions and their argument counts.
     *
     * This is the single source of truth for which function names are accepted.
     * Unknown names (e.g. `alert`, `eval`) are rejected by the tokenizer and
     * never reach the evaluator, so no code-injection surface exists.
     *
     * @type {Object<string, number>} Lower-cased function name -> argument count
     */
    const ARITHMETIC_FUNCTIONS = {
        sqrt: 1,
        sin: 1,
        cos: 1,
        tg: 1,
        ctg: 1,
        lg: 1,
        ln: 1,
        log: 2
    };

    /**
     * Return the argument count (arity) of a whitelisted function, or null when
     * the name is unknown.
     *
     * @param {string} name - Lower-cased function name.
     * @return {number|null} Argument count, or null when not whitelisted.
     */
    function getArithmeticFunctionArity(name) {
        if (typeof name !== 'string') { return null; }
        const nameFixed = name.trim();
        return Object.prototype.hasOwnProperty.call(ARITHMETIC_FUNCTIONS, nameFixed) ? ARITHMETIC_FUNCTIONS[nameFixed] : null;
    }

    /**
     * Snap a trigonometric result to clean values to counter floating-point noise.
     *
     * Values within 1e-10 of zero are returned as exactly 0 (covers cos(90) ≈ 6e-17).
     * All other values are rounded to 10 decimal places (covers sin(30) ≈ 0.4999...94).
     *
     * @param {number} value - Raw trigonometric result.
     * @return {number} Snapped value.
     */
    function snapTrig(value) {
        if (Math.abs(value) < 1.0e-10) { return 0; }
        return Number(value.toFixed(10));
    }

    /**
     * Apply a whitelisted arithmetic function with explicit domain validation.
     *
     * Every domain violation (negative square root, non-positive logarithm,
     * tangent at an asymptote, cotangent at a multiple of 180, invalid log base)
     * returns null so the caller treats the expression as a non-match and falls
     * back to the normal chat path. JS math warnings do not exist but invalid
     * arguments are still guarded before Math calls so NaN/Infinity never leak.
     *
     * Trigonometric functions (sin, cos, tg, ctg) expect their argument in
     * degrees and convert via deg2rad internally. Results are snapped via
     * snapTrig().
     *
     * @param {string}   name - Lower-cased, whitelisted function name.
     * @param {number[]} args - Function arguments (already validated for count).
     * @return {number|null} The computed finite result, or null on domain
     *             violation or non-finite result.
     */
    function applyArithmeticFunction(name, args) {
        if (typeof name !== 'string') { return null; }
        const nameFixed = name.trim();
        switch (nameFixed) {
            case 'sqrt':
            {
                if (args[0] < 0) { return null; }
                return Math.sqrt(args[0]);
            }
            case 'sin': return snapTrig(Math.sin(deg2rad(args[0])));
            case 'cos': return snapTrig(Math.cos(deg2rad(args[0])));
            case 'tg':
            {
                const tan = Math.tan(deg2rad(args[0]));
                if (Math.abs(tan) > 1.0e10) { return null; } // near asymptote (90 + k*180)
                return snapTrig(tan);
            }
            case 'ctg':
            {
                const x = deg2rad(args[0]);
                const sin = Math.sin(x);
                const cos = Math.cos(x);
                if (Math.abs(sin) < 1.0e-10) { return null; } // sin is 0 (0, 180, ...)
                return snapTrig(cos / sin);
            }
            case 'lg':
            {
                if (args[0] <= 0) { return null; }
                return Math.log10(args[0]);
            }
            case 'ln':
            {
                if (args[0] <= 0) { return null; }
                return Math.log(args[0]);
            }
            case 'log':
            {
                const x = args[0];
                const base = args[1];
                if (x <= 0 || base <= 0 || base === 1) { return null; }
                return Math.log(x) / Math.log(base);
            }
            default: return null;
        }
    }

    /**
     * Convert degrees to radians.
     *
     * @param {number} degrees
     * @return {number}
     */
    function deg2rad(degrees) {
        return degrees * (Math.PI / 180);
    }

    /**
     * Check whether the user message is a pure arithmetic expression and, if so,
     * evaluate it locally.
     *
     * A "pure arithmetic expression" contains only digits, letters (for
     * function names), whitespace, the decimal dot, the arithmetic operators
     * `+ - * / % ^` and parentheses `( )`, with at least one number and at
     * least one binary operator or function call. Single bare numbers such as
     * `5` or `(5)` are intentionally rejected so they still go through the
     * normal LLM flow. Unary `+` and unary `-` are supported at the start of
     * the expression, after `(`, or after another operator
     * (e.g. `-5 + 3`, `5 + (-2)`, `3 * -4`).
     *
     * Function calls are recognized as `name(args)` where `name` is one of the
     * whitelisted arithmetic functions (`sqrt`, `sin`, `cos`, `tg`, `ctg`,
     * `lg`, `ln`, `log`). Function names are case-insensitive, so `SQRT(4)`,
     * `Sqrt(4)` and `sqrt(4)` all mean the same thing. Trigonometric functions
     * expect their argument in degrees.
     *
     * The expression is evaluated with a dependency-free tokenizer +
     * shunting-yard + RPN evaluator. No eval() / new Function() / equivalent
     * ever touches user input, so code injection is impossible by construction.
     * Division/modulo by zero, mismatched parentheses, malformed numbers,
     * non-finite results (Infinity/NaN), and function domain violations all
     * cause a graceful non-match, letting the caller fall back to the normal
     * chat path.
     *
     * @param {string} message - The raw user message text to test and optionally
     *                           evaluate
     * @return {{matched: boolean, value?: number}} An object with `matched` set
     *             to `true` and `value` holding the computed result when the
     *             message is a valid pure expression; `matched` set to `false`
     *             otherwise (no `value` key)
     */
    function tryEvaluateArithmetic(message) {
        try {
            let expr = (typeof message === 'string') ? message.trim().toLowerCase() : '';
            if (expr === '') { return { matched: false }; }
            // Search for `= ?` ending
            if (!(/=\s*\??$/.test(expr))) { return { matched: false }; }
            expr = expr.replace(/=\s*\??$/, '').trim();
            if (expr === '') { return { matched: false }; }
            // Defense-in-depth whitelist: digits, letters (for function names),
            // whitespace, dot, arithmetic operators, parentheses, and comma
            // (function argument separator). Nothing else can ever reach the
            // evaluator — quotes, semicolons, backticks, dollar signs, and braces
            // are blocked, so no injection surface exists.
            if (!/^[0-9a-z\s.+*\/%()\^\-\,]+$/.test(expr)) { return { matched: false }; }
            if (!/[0-9]/.test(expr)) { return { matched: false }; }
            // Require at least one binary operator or a function call so bare
            // numbers like `5` or `(5)` still go through the normal chat flow.
            if ((!/[0-9.)]\s*[+\-*/%\^]/.test(expr)) && (!/[a-z]+\s*\(/.test(expr))) { return { matched: false }; }
            const tokens = tokenizeArithmetic(expr);
            if (tokens === null) { return { matched: false }; }
            const rpn = toReversePolish(tokens);
            if (rpn === null) { return { matched: false }; }
            const result = evaluateReversePolish(rpn);
            if (result === null) { return { matched: false }; }
            if (!Number.isFinite(result)) { return { matched: false }; }
            // JS has no distinct int type; every number is an IEEE-754 double. An
            // integer-valued double renders without a decimal via String(), e.g.
            // 8 -> "8" and 8.5 -> "8.5". No cast is performed, so there is no
            // integer overflow or wraparound; values beyond the safe-integer range
            // simply stay floating-point.
            return { matched: true, value: Number.isInteger(result) ? result : Number(result.toPrecision(14)) };
        } catch (e) {
            return { matched: false };
        }
    }

    /**
     * Tokenize a whitelisted arithmetic expression into numbers, operators,
     * parentheses, function calls and commas.
     *
     * Whitespace is stripped first. Numbers may contain at most one decimal dot.
     * The `+` and `-` operators are treated as unary when they appear at the
     * start of the expression, immediately after `(`, or immediately after
     * another operator; otherwise they are binary. A letter sequence followed
     * by `(` is tokenized as a `function` token (the name is lowercased and
     * validated against the whitelist) plus a `lparen`. A `,` is tokenized as
     * a `comma` token, legal only after `num` or `rparen` inside a function
     * argument list. Any character outside the whitelisted set, or a malformed
     * number such as `..` or a lone `.`, causes a `null` return so the caller
     * treats the expression as non-arithmetic.
     *
     * @param {string} expr - The trimmed, whitelist-validated arithmetic
     *                        expression string
     * @return {Array<{type:string,value:mixed}>|null} Token stream where each
     *             entry has a `type` of `num`, `op`, `unary-op`, `function`,
     *             `comma`, `lparen`, or `rparen`, plus a `value` for `num`,
     *             `op`, `unary-op`, and `function`; `null` when the expression
     *             cannot be tokenized safely
     */
    function tokenizeArithmetic(expr) {
        expr = expr.replace(/\s+/g, '');
        const len = expr.length;
        const tokens = [];
        let i = 0;
        let prevType = null; // null | 'num' | 'op' | 'unary-op' | 'function' | 'comma' | 'lparen' | 'rparen'
        const OPERATORS = '+-*/%^';
        // Stack tracking remaining comma budget per open paren level.
        // A function token pushes (arity - 1); a grouping '(' pushes 0.
        // A ',' consumes one budget entry at the current level; a ')' pops
        // and requires the popped budget to be exactly 0 (all commas used).
        const parens = [];
        while (i < len) {
            const ch = expr[i];
            if ((ch >= '0' && ch <= '9') || ch === '.') {
                let num = '';
                let dotSeen = false;
                while (i < len && ((expr[i] >= '0' && expr[i] <= '9') || expr[i] === '.')) {
                    if (expr[i] === '.') {
                        if (dotSeen) { return null; }
                        dotSeen = true;
                    }
                    num += expr[i];
                    ++i;
                }
                if (num === '' || num === '.') { return null; }
                tokens.push({ type: 'num', value: parseFloat(num) });
                prevType = 'num';
                continue;
            }
            if (OPERATORS.indexOf(ch) !== -1) {
                // Unary + / - when at start, after '(', after a comma, or after another operator.
                const isUnary = ((ch === '+' || ch === '-') && (prevType === null || prevType === 'lparen' || prevType === 'comma' || prevType === 'op' || prevType === 'unary-op'));
                if (isUnary) {
                    tokens.push({ type: 'unary-op', value: ch });
                    prevType = 'unary-op';
                } else {
                    if (prevType !== 'num' && prevType !== 'rparen') { return null; }
                    tokens.push({ type: 'op', value: ch });
                    prevType = 'op';
                }
                ++i;
                continue;
            }
            if (ch === '(') {
                if (prevType === 'num' || prevType === 'rparen') { return null; }
                tokens.push({ type: 'lparen' });
                parens.push(0);
                prevType = 'lparen';
                ++i;
                continue;
            }
            if (ch === ')') {
                if (prevType === 'lparen' || prevType === 'unary-op' || prevType === 'op' || prevType === 'comma') { return null; }
                if (parens.length === 0 || parens.pop() !== 0) { return null; }
                tokens.push({ type: 'rparen' });
                prevType = 'rparen';
                ++i;
                continue;
            }
            if (ch === ',') {
                // Comma is only legal inside a function argument list,
                // after a number or ')'.
                if (prevType !== 'num' && prevType !== 'rparen') { return null; }
                if (parens.length === 0 || parens[parens.length - 1] === 0) { return null; }
                parens[parens.length - 1] -= 1;
                tokens.push({ type: 'comma' });
                prevType = 'comma';
                ++i;
                continue;
            }
            if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
                // Function call: consume the full identifier (letters/digits/underscore).
                let name = '';
                while (i < len && ((expr[i] >= 'a' && expr[i] <= 'z') || (expr[i] >= 'A' && expr[i] <= 'Z') || (expr[i] >= '0' && expr[i] <= '9') || expr[i] === '_')) {
                    name += expr[i];
                    ++i;
                }
                // Whitespace already stripped; '(' must immediately follow the name.
                if (i >= len || expr[i] !== '(') { return null; }
                const funcName = name.trim();
                if (!Object.prototype.hasOwnProperty.call(ARITHMETIC_FUNCTIONS, funcName)) { return null; }
                // A function token is legal at start, after '(', or after an
                // operator; illegal directly after a number or ')' (missing
                // explicit multiplication).
                if (prevType === 'num' || prevType === 'rparen') { return null; }
                tokens.push({ type: 'function', value: funcName });
                prevType = 'function';
                // Push the comma budget for this function (arity - 1).
                parens.push(ARITHMETIC_FUNCTIONS[funcName] - 1);
                // Consume the '(' as a lparen.
                tokens.push({ type: 'lparen' });
                prevType = 'lparen';
                ++i;
                continue;
            }
            return null;
        }
        if (prevType === 'op' || prevType === 'unary-op') { return null; }
        return tokens;
    }

    /**
     * Convert a token stream to Reverse Polish Notation (postfix) via the
     * shunting-yard algorithm.
     *
     * Operators are reordered according to precedence (`^` highest, then unary
     * `+/-`, then `* / %`, then `+ -`), with `^` and unary operators treated as
     * right-associative and all binary operators left-associative. Parentheses
     * are honored and removed from the output. `function` markers sit on the
     * stack until their closing `)` pops them to output; `comma` separates
     * arguments of a multi-argument function. Mismatched or unbalanced
     * parentheses cause a `null` return so the caller treats the expression as
     * non-arithmetic.
     *
     * @param {Array<{type:string,value:mixed}>} tokens - Token stream produced
     *                  by {@link tokenizeArithmetic()}
     * @return {Array<{type:string,value:mixed}>|null} RPN token stream, or
     *             `null` when the parentheses are mismatched/unbalanced
     */
    function toReversePolish(tokens) {
        const precedence = { '+': 2, '-': 2, '*': 3, '/': 3, '%': 3, 'unary': 4, '^': 5 };
        const rightAssoc = { '^': true, 'unary': true };
        const output = [];
        const stack = [];
        for (const token of tokens) {
            if (token.type === 'num') {
                output.push(token);
                continue;
            }
            if (token.type === 'unary-op') {
                stack.push(token);
                continue;
            }
            if (token.type === 'function') {
                // Function markers sit on the stack until their closing ')'
                // pops them to output.
                stack.push(token);
                continue;
            }
            if (token.type === 'comma') {
                // Pop operators until the matching '('; do not discard the '('.
                let found = false;
                while (stack.length > 0) {
                    const top = stack.pop();
                    if (top.type === 'lparen') {
                        found = true;
                        stack.push(top); // put the '(' back
                        break;
                    }
                    output.push(top);
                }
                if (!found) { return null; }
                continue;
            }
            if (token.type === 'op') {
                const op1 = token.value;
                while (stack.length > 0) {
                    const top = stack[stack.length - 1];
                    if (top.type !== 'op' && top.type !== 'unary-op') { break; }
                    const topPrec = (top.type === 'unary-op') ? precedence['unary'] : precedence[top.value];
                    const op1Prec = precedence[op1];
                    const shouldPop = (op1 in rightAssoc) ? (op1Prec < topPrec) : (op1Prec <= topPrec);
                    if (!shouldPop) { break; }
                    stack.pop();
                    output.push(top);
                }
                stack.push(token);
                continue;
            }
            if (token.type === 'lparen') {
                stack.push(token);
                continue;
            }
            if (token.type !== 'rparen') { continue; }
            let found = false;
            while (stack.length > 0) {
                const top = stack.pop();
                if (top.type === 'lparen') { found = true; break; }
                output.push(top);
            }
            if (!found) { return null; }
            // After discarding the matching '(', pop the function marker (if
            // any) to output.
            if (stack.length > 0) {
                const top = stack[stack.length - 1];
                if (top.type === 'function') {
                    stack.pop();
                    output.push(top);
                }
            }
        }
        while (stack.length > 0) {
            const top = stack.pop();
            if (top.type === 'lparen' || top.type === 'rparen' || top.type === 'function') { return null; }
            output.push(top);
        }
        return output;
    }

    /**
     * Evaluate a Reverse Polish Notation token stream and return the numeric
     * result.
     *
     * Binary operators pop two operands from the stack and push the result back.
     * Unary operators (`+`, `-`) pop a single operand and push the result back
     * (negation for `-`, identity for `+`). Function tokens pop `arity`
     * operands (last-popped = first argument) and delegate to
     * {@link applyArithmeticFunction()}. Division and modulo explicitly guard
     * against division-by-zero. Exponentiation uses `Math.pow`. Trigonometric
     * functions (`sin`, `cos`, `tg`, `ctg`) expect degrees and use `deg2rad()`
     * internally; near-asymptote and near-zero results are snapped to clean
     * values via `snapTrig()`, and domain violations (e.g. `tg(90)`, `ctg(0)`)
     * return `null`. If the stack ever has insufficient operands when an
     * operator is encountered, or if more than one value remains on the stack
     * at the end, `null` is returned so the caller falls back to the normal
     * chat path. Results that are not finite (Infinity/NaN) are rejected by
     * the caller.
     *
     * @param {Array<{type:string,value:mixed}>} rpn - RPN token stream produced
     *                by {@link toReversePolish()}
     * @return {number|null} The computed floating-point result, or `null` on
     *             division/modulo by zero, insufficient operands, or leftover
     *             stack values
     */
    function evaluateReversePolish(rpn) {
        const stack = [];
        for (const token of rpn) {
            if (token.type === 'num') {
                stack.push(token.value);
                continue;
            }
            if (token.type === 'unary-op') {
                if (stack.length < 1) { return null; }
                const a = stack.pop();
                stack.push(token.value === '-' ? -a : a);
                continue;
            }
            if (token.type === 'function') {
                const arity = getArithmeticFunctionArity(token.value);
                if (arity === null || stack.length < arity) { return null; }
                const args = [];
                for (let k = 0; k < arity; ++k) {
                    args.push(stack.pop());
                }
                args.reverse(); // first argument at index 0
                const result = applyArithmeticFunction(token.value, args);
                if (result === null) { return null; }
                stack.push(result);
                continue;
            }
            if (token.type !== 'op') { continue; }
            if (stack.length < 2) { return null; }
            const b = stack.pop();
            const a = stack.pop();
            switch (token.value) {
                case '+': stack.push(a + b); break;
                case '-': stack.push(a - b); break;
                case '*': stack.push(a * b); break;
                case '/':
                    if (b === 0.0) { return null; }
                    stack.push(a / b);
                    break;
                case '%':
                    if (b === 0.0) { return null; }
                    stack.push(a % b);
                    break;
                case '^':
                    if (a === 0.0 && b < 0) { return null; }
                    stack.push(Math.pow(a, b));
                    break;
            }
        }
        if (stack.length !== 1) { return null; }
        return stack[0];
    }

    // =============================================================================
    // SECTION 8: MAIN FORM SUBMIT HANDLER
    // =============================================================================

    /**
     * Handle a form submission: validate input, lock the UI, display the user
     * message, and route to the appropriate send path.
     */
    function handleFormSubmit() {
        if (AppState.isProcessing) { return; }
        AppState.userStoppedStream = false;
        if (!DOM.input) { return; }
        const rawValue = DOM.input.value;
        const message  = (typeof rawValue === 'string') ? rawValue.trim() : '';
        if (message === '') {
            DOM.input.classList.add('is-invalid');
            DOM.input.focus();
            return;
        }
        DOM.input.classList.remove('is-invalid');
        // Interrupt any ongoing chat speech: a new user message takes priority
        // over TTS playback (conversation interruption semantics).
        AppState.requestEpoch = AppState.sessionEpoch;
        if (typeof window.TTS === 'object' && typeof window.TTS.stop === 'function') {
            window.TTS.stop();
        }
        AppState.isProcessing = true;
        DOM.input.disabled = true;
        if (DOM.submitBtn) {
            DOM.submitBtn.disabled = true;
            if (AppState.responseMode === 2) { DOM.submitBtn.style.display = 'none'; }
        }
        if (DOM.stopBtn && AppState.responseMode === 2) {
            DOM.stopBtn.disabled = false;
            DOM.stopBtn.style.display = '';
        }
        const userMsgDiv = appendMessage('user', message);
        AppState.lastUserMessageDiv = userMsgDiv;
        AppState.lastUserMessageText = message;
        DOM.input.value = '';
        DOM.input.classList.remove('is-invalid');
        DOM.input.style.height = 'auto';
        closeAutocomplete();
        // Local arithmetic evaluation: reply instantly without any API call.
        // Mirrors ChatController::tryEvaluateArithmetic() on the server.
        const calculation = tryEvaluateArithmetic(message);
        if (calculation.matched) {
            const reply = String(calculation.value);
            appendMessage('chatbot', reply);
            maybeSpeak(reply);
            finishProcessing();
            return;
        }
        // In streaming mode, history is entirely client-side. Check compression here
        // before either the embedding or direct-LLM paths.
        if (AppState.responseMode === 2 && getHistoryTokenCount(message) > AppState.warningThreshold && AppState.chatHistory.length > 0) {
            if (AppState.memoryMode === 1) {
                pruneHistoryByTokenCount(message);
            } else {
                compressHistoryViaApi(message, () => {
                    if (!AppState.isProcessing) { return; }
                    proceedWithSend(message);
                });
                return;
            }
        }
        proceedWithSend(message);
    }

    /**
     * Event delegation for prompt-suggestion buttons rendered inside chat
     * bubbles. Clicking a suggestion fills the chat input with its text and
     * submits it through handleFormSubmit() — exactly as if the user had typed
     * it and clicked Submit. Everything is processed the same way (API call,
     * history, TTS, UI lock).
     *
     * Uses e.target.closest() so clicks on the button's text content or any
     * inner element still match. type="button" on the markup prevents accidental
     * form submission. AppState.isProcessing guard inside handleFormSubmit()
     * prevents double-sends on rapid clicks.
     *
     * @param {Event} e
     */
    function handlePromptSuggestionClick(e) {
        if (!e) { return; }
        if (!e.target) { return; }
        if (!e.target.closest) { return; }
        const btn = e.target.closest('.prompt-suggestion-btn');
        if (!btn) { return; }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        // getAttribute() decodes HTML entities back to the original text.
        const promptText = (btn.getAttribute('data-prompt-text') || '').trim();
        if (promptText === '') { return; }
        if (!DOM.input) { return; }
        DOM.input.value = promptText;
        DOM.input.style.height = 'auto';
        DOM.input.style.height = DOM.input.scrollHeight + 'px';
        DOM.input.classList.remove('is-invalid');
        closeAutocomplete();
        DOM.input.focus();
        handleFormSubmit();
    }

    /**
     * Continue the send flow after any necessary pre-flight compression.
     * Routes to either direct streaming or the proxy API.
     *
     * FIX-BUG-5/7: Null/type guard on the API response is now the very first check
     * inside the sendToApi callback, before any property access.
     *
     * FIX-BUG-2: distinct variable names per usage site make data flow explicit.
     *
     * @param {string} message - The validated, trimmed user message.
     */
    function proceedWithSend(message) {
        // ALWAYS call the API first for behavior matching (works in both modes)
        // The server will return behavior match if found, or appropriate fallback/error
        showThinkingMessage();
        sendToApi(message, (data) => {
            removeThinkingMessage();
            // FIX-BUG-5/7: Guard first, before touching any property.
            if (!isPlainObject(data)) {
                appendMessage('chatbot', 'Invalid response from server.');
                finishProcessing();
                return;
            }
            // Detect a server-requested mode upgrade.
            if (typeof data.response_mode === 'number') {
                if (data.response_mode === 2) { AppState.responseMode = 2; }
            }
            // Behavior match found (reply or response_action) - use it
            if (
                (typeof data.reply === 'string' && data.reply.trim().length > 0) ||
                (typeof data.response_action === 'string' && data.response_action.trim().length > 0)) {
                // Process behavior match response normally
                handleApiResponse(data, message);
                return;
            }
            // Error handling
            if (typeof data.error === 'string' && data.error.length > 0) {
                const errCode   = data.error;
                const errDetail = typeof data.message === 'string' ? data.message : '';
                if (errCode === 'NO_SERVICES_AVAILABLE') {
                    appendMessage(
                        'chatbot',
                        errDetail.length > 0
                            ? 'Error: ' + errDetail
                            : 'Error: Both LLM and embedding services are disabled. ' +
                              'Please check configuration.'
                    );
                    finishProcessing();
                    return;
                }
                if (errCode === 'LLM_PROXY_NOT_AVAILABLE_IN_STREAMING_MODE') {
                    console.log('[API] Streaming mode: using direct connection.');
                    // Server returns this error WITHOUT a reply when LLM is enabled
                    // (see ChatController.php - returns error only, no reply field).
                    // A reply would only be present when LLM is disabled (fallback message).
                    if (typeof data.reply === 'string' && data.reply.trim().length > 0) {
                        // Fallback: server sent a reply (LLM disabled case)
                        appendMessage('chatbot', data.reply.trim());
                        finishProcessing();
                    } else if (AppState.llmEnabled) {
                        // LLM enabled - connect directly to llama.cpp
                        connectToLlamaDirect(message, () => finishProcessing());
                    } else {
                        // Both disabled, no behavior match - show fallback
                        appendMessage('chatbot', "I'm sorry, I don't understand. Can you, please, be more specific?");
                        finishProcessing();
                    }
                    return;
                }
                // Generic / unknown error.
                appendMessage(
                    'chatbot',
                    'Error: ' + (errDetail.length > 0 ? errDetail : errCode)
                );
                finishProcessing();
                return;
            }
            // Streaming-mode block_request (should not happen if behavior match found)
            if (AppState.responseMode === 2 && data.block_request) {
                connectToLlamaDirect(message, () => finishProcessing());
                return;
            }
            // Normal response handling (legacy mode)
            handleApiResponse(data, message);
        });
    }

    /**
     * Handle API response data (shared logic for legacy mode and streaming mode fallback)
     */
    function handleApiResponse(data, message) {
        // Optional TTS audio (legacy base64 path — separate from the TTS service).
        if (typeof data.audio_data === 'string' && data.audio_data.length > 0) {
            playAudioFromBase64(data.audio_data);
        }
        // Response with an action verb
        if (typeof data.response_action === 'string' && data.response_action.trim().length > 0) {
            const action = data.response_action.trim();
            // Video cases: #LOOP_VIDEO and #LOOP_VIDEO_FROM_DIRECTORY
            if (
                ['#LOOP_VIDEO', '#LOOP_VIDEO_FROM_DIRECTORY'].includes(action) &&
                typeof data.media_data === 'string' && data.media_data.length > 0
            ) {
                const videoPathFixed = data.media_data.trim();
                appendVideoMessage(videoPathFixed);
                const videoReply = (typeof data.reply === 'string') ? data.reply.trim() : '';
                if (videoReply.length > 0) {
                    appendMessage('chatbot', videoReply);
                    maybeSpeak(videoReply);
                }
                if (AppState.responseMode === 2) {
                    AppState.chatHistory.push({ role: 'user', content: message });
                    // Persist the media reference so it survives a page reload
                    AppState.chatHistory.push({
                        role: 'assistant',
                        content: videoReply,
                        media_action: action,
                        media_data: videoPathFixed
                    });
                    saveHistoryToStorage();
                }
                finishProcessing();
                return;
            }
            // Image cases: #GET_IMAGE and #GET_IMAGE_FROM_DIRECTORY
            if (
                ['#GET_IMAGE', '#GET_IMAGE_FROM_DIRECTORY'].includes(action) &&
                typeof data.media_data === 'string' && data.media_data.length > 0
            ) {
                const imagePathFixed = data.media_data.trim();
                appendImageMessage(imagePathFixed);
                const imageReply = (typeof data.reply === 'string') ? data.reply.trim() : '';
                if (imageReply.length > 0) {
                    appendMessage('chatbot', imageReply);
                    maybeSpeak(imageReply);
                }
                if (AppState.responseMode === 2) {
                    AppState.chatHistory.push({ role: 'user', content: message });
                    // Persist the media reference so it survives a page reload
                    AppState.chatHistory.push({
                        role: 'assistant',
                        content: imageReply,
                        media_action: action,
                        media_data: imagePathFixed
                    });
                    saveHistoryToStorage();
                }
                finishProcessing();
                return;
            }
            // All other action types.
            const actionReply = (typeof data.reply === 'string') ? data.reply.trim() : '';
            appendMessage('chatbot', actionReply, action);
            if (AppState.responseMode === 2 && actionReply.length > 0) {
                AppState.chatHistory.push({ role: 'user',      content: message });
                AppState.chatHistory.push({ role: 'assistant', content: '*' + action + '* ' + actionReply });
                saveHistoryToStorage();
            }
            maybeSpeak(actionReply);
            finishProcessing();
            return;
        }
        // Plain text reply
        if (typeof data.reply === 'string') {
            const plainReply = data.reply.trim();
            if (plainReply.length > 0) {
                appendMessage('chatbot', plainReply);
                if (AppState.responseMode === 2) {
                    AppState.chatHistory.push({ role: 'user',      content: message });
                    AppState.chatHistory.push({ role: 'assistant', content: plainReply });
                    saveHistoryToStorage();
                }
                maybeSpeak(plainReply);
            }
        }
        finishProcessing();
    }

    /**
     * Speak an assistant reply through the TTS service when it is enabled.
     * Centralised so every text reply path (plain reply, behaviour-match action
     * reply, loop-video reply, streaming reply) uses the same gating.
     *
     * @param {string} text - Assistant reply text to speak.
     */
    function maybeSpeak(text) {
        if (typeof text !== 'string') { return; }
        const textFixed = text.trim();
        if (textFixed === '') { return; }
        if (AppState.requestEpoch !== AppState.sessionEpoch) { return; }
        if (AppState.ttsEnabled === true && typeof window.TTS === 'object' && typeof window.TTS.speak === 'function') {
            window.TTS.speak(textFixed);
        }
    }

    /** Stop the ongoing llama.cpp stream in streaming mode and reset the UI. */
    function handleStop() {
        if (AppState.responseMode !== 2) { return; }
        if (!AppState.isProcessing) { return; }
        AppState.userStoppedStream = true;
        abortActiveStream();
        let partialContent = (AppState.streamingAssistantMessage || '').trim();
        let userText = (AppState.lastUserMessageText || '').trim();
        if (partialContent.length > 0 && userText.length > 0) {
            AppState.chatHistory.push({ role: 'user', content: userText });
            AppState.chatHistory.push({ role: 'assistant', content: partialContent });
            saveHistoryToStorage();
        }
        AppState.streamingAssistantMessage = '';
        AppState.lastUserMessageText = '';
        AppState.streamingMessageDiv = null;
        AppState.lastUserMessageDiv = null;
        removeThinkingMessage();
        appendMessage('chatbot', 'Request canceled by user.', null, 'cancel-message');
        finishProcessing();
    }

    /**
     * Re-enable the input UI after a send cycle completes.
     * Idempotent: safe to call multiple times.
     */
    function finishProcessing() {
        AppState.isProcessing = false;
        if (DOM.input) {
            DOM.input.disabled = false;
            DOM.input.classList.remove('is-invalid');
            try { DOM.input.focus(); } catch (e) { /* ignore focus errors */ }
        }
        if (DOM.submitBtn) {
            DOM.submitBtn.disabled = false;
            DOM.submitBtn.style.display = '';
        }
        if (DOM.stopBtn && AppState.responseMode === 2) {
            DOM.stopBtn.disabled = true;
            DOM.stopBtn.style.display = 'none';
        }
    }

    // =============================================================================
    // SECTION 9: EVENT HANDLERS
    // =============================================================================

    /** Auto-grow the textarea as the user types. */
    function handleInput() {
        if (!DOM.input) { return; }
        DOM.input.style.height = 'auto';
        DOM.input.style.height = DOM.input.scrollHeight + 'px';
        DOM.input.classList.remove('is-invalid');
        scheduleAutocompleteLookup();
    }

    /**
     * Handle keydown events on the input:
     * - An open autocomplete popup gets the first say on the event.
     * - Enter (without Shift) -> submit.
     * - ArrowUp / ArrowDown -> navigate message bubbles.
     *
     * @param {KeyboardEvent} e
     */
    function handleKeydown(e) {
        if (!e) { return; }
        if (handleAutocompleteKeydown(e)) { return; }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            handleFormSubmit();
            return;
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            if (!DOM.chatBox) { return; }
            e.preventDefault();
            e.stopImmediatePropagation();
            const messages     = DOM.chatBox.querySelectorAll('.message');
            const messageCount = messages.length;
            if (!messageCount) { return; }
            const activeEl     = document.activeElement;
            let currentIndex = -1;
            for (let i = 0; i < messageCount; i++) {
                if (activeEl === messages[i]) { currentIndex = i; break; }
            }
            const newIndex = e.key === 'ArrowUp'
                ? (currentIndex <= 0 ? messageCount - 1 : currentIndex - 1)
                : (currentIndex >= messageCount - 1 ? 0 : currentIndex + 1);
            messages[newIndex].setAttribute('tabindex', '0');
            messages[newIndex].focus();
            if (currentIndex >= 0 && currentIndex !== newIndex) {
                messages[currentIndex].removeAttribute('tabindex');
            }
        }
    }

    // =============================================================================
    // SECTION 10: AUTOCOMPLETE SUGGESTION POPUP
    // =============================================================================
    // A deliberately gentle, non-disruptive suggestion list for the message
    // textarea. It is rendered into the #user-input-autocomplete listbox that the
    // Twig template already ships, so nothing here has to create DOM scaffolding.
    //
    // Behaviour contract:
    // - Nothing happens until the user stops typing for AUTOCOMPLETE_DEBOUNCE_MS
    //   and at least one WORD of the input is minLength characters or longer.
    // - The list never takes focus and never pre-selects an item, so Enter keeps
    //   its original meaning (send the message) instead of inserting text.
    // - ArrowDown / ArrowUp move the highlight (wrapping around), Tab or Enter
    //   accepts the highlighted item, Escape and a click outside dismiss the list.
    // - Every lookup is abortable and tagged with a monotonically increasing
    //   sequence number, so a slow response can never overwrite suggestions that
    //   belong to text the user has already replaced.
    // =============================================================================

    /**
     * Validated bounds for the autocomplete feature.
     *
     * These mirror the server-side bounds enforced by
     * ChatConfigService::getAutocompleteConfig(), so a tampered configuration
     * global can never produce an empty, unbounded or freeze-the-ui popup.
     */
    const AUTOCOMPLETE_LIMITS = {
        MIN_LENGTH_FALLBACK: 3,
        MIN_LENGTH_LOWER_BOUND: 1,
        MIN_LENGTH_UPPER_BOUND: 64,
        MAX_ITEMS_FALLBACK: 3,
        MAX_ITEMS_LOWER_BOUND: 1,
        MAX_ITEMS_UPPER_BOUND: 10
    };

    /** Idle time (ms) the user must stop typing before a lookup is issued. */
    const AUTOCOMPLETE_DEBOUNCE_MS = 400;

    /** Upper bound (ms) the client waits for a single lookup before aborting it. */
    const AUTOCOMPLETE_TIMEOUT_MS = 3000;

    /** Lower bound (ms) for the derived client timeout, even on a tiny server timeout. */
    const AUTOCOMPLETE_MIN_TIMEOUT_MS = 2000;

    /**
     * Maximum length (characters) of the textarea content that is ever sent.
     * Mirrors the server limit so an oversized draft can never trigger an error.
     */
    const AUTOCOMPLETE_MAX_TEXT_LENGTH = 255;

    /** DOM id prefix of every rendered suggestion option, used by aria-activedescendant. */
    const AUTOCOMPLETE_OPTION_ID_PREFIX = 'user-input-autocomplete-option-';

    /** CSS class of a rendered suggestion option. */
    const AUTOCOMPLETE_OPTION_CLASS = 'autocomplete-item';

    /**
     * Internal state of the autocomplete popup.
     * All members are managed exclusively by the functions of this section.
     */
    const AutocompleteState = {
        minLength: AUTOCOMPLETE_LIMITS.MIN_LENGTH_FALLBACK,
        maxItems: AUTOCOMPLETE_LIMITS.MAX_ITEMS_FALLBACK,
        listElement: null,
        items: [],
        activeIndex: -1,
        requestSequence: 0,
        debounceTimerId: null,
        abortController: null
    };

    /**
     * Parse an integer from an untrusted value and clamp it into an inclusive range.
     * Unparsable, empty or out-of-range input resolves to a bounded value instead of
     * NaN, so the caller always receives a usable number.
     *
     * @param {*}      rawValue     Untrusted value (string, number, boolean, null, ...).
     * @param {number} fallbackValue Value returned when rawValue cannot be parsed.
     * @param {number} lowerBound    Inclusive lower bound of the accepted range.
     * @param {number} upperBound    Inclusive upper bound of the accepted range.
     * @returns {number} The clamped integer.
     */
    function sanitizeBoundedInteger(rawValue, fallbackValue, lowerBound, upperBound) {
        const parsed = parseIntSafe(rawValue, fallbackValue);
        const low = parseIntSafe(lowerBound, fallbackValue);
        const high = parseIntSafe(upperBound, fallbackValue);
        if (high < low) { return fallbackValue; }
        if (parsed < low) { return low; }
        if (parsed > high) { return high; }
        return parsed;
    }

    /**
     * Read and validate the autocomplete configuration globals into AutocompleteState.
     * Called once from initConfig().
     */
    function readAutocompleteConfig() {
        AutocompleteState.minLength = getConfigValue(
            'MIN_AUTOCOMPLETE_LENGTH',
            AUTOCOMPLETE_LIMITS.MIN_LENGTH_FALLBACK,
            (v) => sanitizeBoundedInteger(
                v,
                AUTOCOMPLETE_LIMITS.MIN_LENGTH_FALLBACK,
                AUTOCOMPLETE_LIMITS.MIN_LENGTH_LOWER_BOUND,
                AUTOCOMPLETE_LIMITS.MIN_LENGTH_UPPER_BOUND
            )
        );
        AutocompleteState.maxItems = getConfigValue(
            'MAX_POPUP_ITEMS',
            AUTOCOMPLETE_LIMITS.MAX_ITEMS_FALLBACK,
            (v) => sanitizeBoundedInteger(
                v,
                AUTOCOMPLETE_LIMITS.MAX_ITEMS_FALLBACK,
                AUTOCOMPLETE_LIMITS.MAX_ITEMS_LOWER_BOUND,
                AUTOCOMPLETE_LIMITS.MAX_ITEMS_UPPER_BOUND
            )
        );
    }

    /**
     * Return the number of Unicode characters in a string.
     * Array.from() counts code points, so an astral character (for example an emoji)
     * counts once instead of twice as String.length would report it.
     *
     * @param {string} text
     * @returns {number} Character count, 0 for any non-string input.
     */
    function getCharacterLength(text) {
        if (typeof text !== 'string') { return 0; }
        return Array.from(text).length;
    }

    /**
     * Collect the unique words of the textarea content that are long enough to be
     * used as autocomplete search terms.
     * Splitting on whitespace therefore keeps the whole input out of the check: a
     * 200 character sentence of two-letter words yields no term at all.
     *
     * @param {string} text Raw textarea content.
     * @returns {Array<string>} Trimmed, de-duplicated words meeting the minimum length.
     */
    function collectAutocompleteSearchWords(text) {
        if (typeof text !== 'string') { return []; }
        const trimmedText = text.trim();
        if (trimmedText === '') { return []; }
        const candidates = trimmedText.split(/\s+/);
        if (!candidates.length) { return []; }
        const words = [];
        const seenWords = new Set();
        for (let index = 0; index < candidates.length; index++) {
            const word = candidates[index];
            if (word === '') { continue; }
            if (getCharacterLength(word) < AutocompleteState.minLength) { continue; }
            if (seenWords.has(word)) { continue; }
            seenWords.add(word);
            words.push(word);
        }
        return words;
    }

    /**
     * Derive the client timeout for a single lookup from the configured server
     * timeout, always strictly inside the server-side budget.
     *
     * @returns {number} Timeout in milliseconds.
     */
    function getAutocompleteTimeoutMs() {
        const serverTimeoutSec = (typeof AppState.requestTimeout === 'number' && AppState.requestTimeout > 0)
            ? AppState.requestTimeout
            : DEFAULT_CONFIG.REQUEST_TIMEOUT;
        const derived = (serverTimeoutSec - 5) * 1000;
        return Math.max(Math.min(derived, AUTOCOMPLETE_TIMEOUT_MS), AUTOCOMPLETE_MIN_TIMEOUT_MS);
    }

    /**
     * Cancel a pending debounce timer and abort the lookup that is still in flight.
     */
    function cancelAutocompleteLookup() {
        if (AutocompleteState.debounceTimerId !== null) {
            clearTimeout(AutocompleteState.debounceTimerId);
            AutocompleteState.debounceTimerId = null;
        }
        if (AutocompleteState.abortController !== null) {
            AutocompleteState.abortController.abort();
            AutocompleteState.abortController = null;
        }
    }

    /**
     * Validate the autocomplete API response and keep at most maxItems usable items.
     *
     * @param {*} data Decoded JSON response body.
     * @returns {Array<string>} Sanitised suggestion prompts.
     */
    function extractAutocompleteItems(data) {
        if (!isPlainObject(data) || data.success !== true) { return []; }
        if (!Array.isArray(data.items)) { return []; }
        if (!data.items.length) { return []; }
        const items = [];
        const seenPrompts = new Set();
        for (let index = 0; index < data.items.length; index++) {
            if (items.length >= AutocompleteState.maxItems) { break; }
            const prompt = (typeof data.items[index] === 'string') ? data.items[index].trim() : '';
            if (prompt === '' || seenPrompts.has(prompt)) { continue; }
            seenPrompts.add(prompt);
            items.push(prompt);
        }
        return items;
    }

    /**
     * Rebuild the option elements of the popup from AutocompleteState.items.
     * Only textContent is used, so a prompt can never inject markup into the page.
     */
    function renderAutocompleteItems() {
        const listElement = AutocompleteState.listElement;
        if (!listElement) { return; }
        while (listElement.firstChild) { listElement.removeChild(listElement.firstChild); }
        const fragment = document.createDocumentFragment();
        if (AutocompleteState.items.length) {
            for (let index = 0; index < AutocompleteState.items.length; index++) {
                const prompt = AutocompleteState.items[index];
                const optionElement = document.createElement('li');
                optionElement.className = AUTOCOMPLETE_OPTION_CLASS;
                optionElement.id = AUTOCOMPLETE_OPTION_ID_PREFIX + index;
                optionElement.setAttribute('role', 'option');
                optionElement.setAttribute('aria-selected', 'false');
                optionElement.setAttribute('data-autocomplete-index', String(index));
                optionElement.setAttribute('title', prompt);
                const promptElement = document.createElement('span');
                promptElement.className = 'autocomplete-item-prompt';
                promptElement.textContent = prompt;
                optionElement.appendChild(promptElement);
                fragment.appendChild(optionElement);
            }
        }
        listElement.appendChild(fragment);
    }

    /**
     * Show the popup with the given suggestions.
     *
     * The highlight is deliberately reset to "none": a pre-selected row would make
     * Enter insert text instead of sending the message, which is far more
     * disruptive than an extra keypress.
     *
     * @param {Array<string>} items Sanitised suggestion prompts.
     */
    function openAutocomplete(items) {
        const listElement = AutocompleteState.listElement;
        if (!listElement) { return; }
        if (!Array.isArray(items) || (!items.length)) {
            closeAutocomplete();
            return;
        }
        AutocompleteState.items = items.slice(0, AutocompleteState.maxItems);
        AutocompleteState.activeIndex = -1;
        renderAutocompleteItems();
        listElement.hidden = false;
        if (DOM.input) { DOM.input.setAttribute('aria-expanded', 'true'); }
    }

    /**
     * Hide the popup, drop its items and clear the highlight.
     */
    function closeAutocomplete() {
        const listElement = AutocompleteState.listElement;
        AutocompleteState.items = [];
        AutocompleteState.activeIndex = -1;
        if (listElement) {
            listElement.hidden = true;
            while (listElement.firstChild) { listElement.removeChild(listElement.firstChild); }
        }
        if (DOM.input) {
            DOM.input.setAttribute('aria-expanded', 'false');
            DOM.input.removeAttribute('aria-activedescendant');
        }
    }

    /**
     * Return true when the popup is currently showing suggestions.
     *
     * @returns {boolean}
     */
    function isAutocompleteOpen() {
        const listElement = AutocompleteState.listElement;
        if (listElement === null) { return false; }
        return (listElement.hidden === false);
    }

    /**
     * Move the highlight to the given option index, wrapping around both ends.
     *
     * @param {number} requestedIndex Requested option index, may be out of range.
     */
    function setAutocompleteActiveIndex(requestedIndex) {
        const listElement = AutocompleteState.listElement;
        if (!listElement) { return; }
        const optionElements = listElement.querySelectorAll('.' + AUTOCOMPLETE_OPTION_CLASS);
        const itemCount = optionElements.length;
        if (!itemCount) {
            AutocompleteState.activeIndex = -1;
            return;
        }
        const normalizedIndex = ((requestedIndex % itemCount) + itemCount) % itemCount;
        AutocompleteState.activeIndex = normalizedIndex;
        if (itemCount) {
            for (let index = 0; index < itemCount; index++) {
                const isActive = (index === normalizedIndex);
                if (isActive) { optionElements[index].classList.add('is-active'); }
                else { optionElements[index].classList.remove('is-active'); }
                optionElements[index].setAttribute('aria-selected', isActive ? 'true' : 'false');
            }
        }
        if (DOM.input) {
            DOM.input.setAttribute('aria-activedescendant', AUTOCOMPLETE_OPTION_ID_PREFIX + normalizedIndex);
        }
    }

    /**
     * Fill the textarea with the highlighted suggestion and dismiss the popup.
     *
     * The whole draft is replaced by the stored prompt: the suggestion only makes
     * sense as a complete message, and keeping the previous draft around would
     * produce duplicated sentences once the user accepts it.
     *
     * @returns {boolean} True when a suggestion was applied.
     */
    function applyActiveAutocompleteItem() {
        const index = AutocompleteState.activeIndex;
        if (index < 0 || index >= AutocompleteState.items.length) { return false; }
        const prompt = AutocompleteState.items[index];
        if (prompt === '' || !DOM.input) { return false; }
        DOM.input.value = prompt;
        if (typeof DOM.input.setSelectionRange === 'function') {
            const endPosition = DOM.input.value.length;
            DOM.input.setSelectionRange(endPosition, endPosition);
        }
        // Auto-grow and clear invalid state without triggering a new autocomplete lookup.
        DOM.input.style.height = 'auto';
        DOM.input.style.height = DOM.input.scrollHeight + 'px';
        DOM.input.classList.remove('is-invalid');
        closeAutocomplete();
        DOM.input.focus();
        return true;
    }

    /**
     * Ask the server for the suggestions matching the given textarea content.
     *
     * @param {string} text           Raw textarea content.
     * @param {number} requestSequence Sequence number captured when the lookup was scheduled.
     * @returns {Promise<void>} Rejects on network, HTTP or JSON errors; the caller reports them.
     */
    async function lookupAutocompleteSuggestions(text, requestSequence) {
        const abortController = new AbortController();
        AutocompleteState.abortController = abortController;
        const timeoutId = setTimeout(function () { abortController.abort(); }, getAutocompleteTimeoutMs());
        let response;
        try {
            response = await fetch(getApiUrl(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'autocomplete', text: text }),
                signal: abortController.signal
            });
        } finally {
            clearTimeout(timeoutId);
            if (AutocompleteState.abortController === abortController) {
                AutocompleteState.abortController = null;
            }
        }
        if (!response.ok) { throw new Error('HTTP ' + response.status); }
        const data = await response.json();
        // Drop the response when the user has typed again since this lookup started.
        if (requestSequence !== AutocompleteState.requestSequence) { return; }
        openAutocomplete(extractAutocompleteItems(data));
    }

    /**
     * Surface a failed autocomplete lookup - fails silently.
     *
     * The popup is a non-essential feature; errors are only logged to console.
     *
     * @param {Error} err Failure raised by {@see lookupAutocompleteSuggestions}.
     */
    function notifyAutocompleteError(err) {
        closeAutocomplete();
        // An aborted lookup is the normal consequence of the user typing again.
        if (err && err.name === 'AbortError') { return; }
        const detail = (err && typeof err.message === 'string' && err.message !== '')
            ? err.message
            : 'unknown error';
        console.warn('[Autocomplete] Lookup failed:', detail);
    }

    /**
     * Debounce the lookup: fire it once the user stopped typing for the configured
     * idle time, and only when a word long enough exists in the textarea.
     */
    function scheduleAutocompleteLookup() {
        if (!DOM.input || !AutocompleteState.listElement) { return; }
        // Every keystroke invalidates the previous lookup and any visible popup, so
        // the list can never offer suggestions for text the user already replaced.
        AutocompleteState.requestSequence += 1;
        cancelAutocompleteLookup();
        closeAutocomplete();
        let text = DOM.input.value;
        if (typeof text === 'string') {
            text = text.trim();
        } else {
            text = String(text).trim();
        }
        if (text === '') { return; }
        if (text.length > AUTOCOMPLETE_MAX_TEXT_LENGTH) { return; }
        if (collectAutocompleteSearchWords(text).length === 0) { return; }
        const requestSequence = AutocompleteState.requestSequence;
        AutocompleteState.debounceTimerId = setTimeout(function () {
            AutocompleteState.debounceTimerId = null;
            lookupAutocompleteSuggestions(text, requestSequence).catch(notifyAutocompleteError);
        }, AUTOCOMPLETE_DEBOUNCE_MS);
    }

    /**
     * Consume a keydown event for the open popup.
     *
     * @param {KeyboardEvent} e Event raised on the textarea.
     * @returns {boolean} True when the event was handled and must not reach handleKeydown().
     */
    function handleAutocompleteKeydown(e) {
        if (!e || !isAutocompleteOpen() || (!AutocompleteState.items.length)) { return false; }
        const hasHighlight = (AutocompleteState.activeIndex >= 0);
        // Clear any mouse hover state so keyboard and mouse highlights are never both visible.
        clearAutocompleteHover();
        switch (e.key) {
            case 'Escape':
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                closeAutocomplete();
                return true;
            case 'ArrowDown':
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                setAutocompleteActiveIndex(AutocompleteState.activeIndex + 1);
                return true;
            case 'ArrowUp':
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                setAutocompleteActiveIndex(AutocompleteState.activeIndex - 1);
                return true;
            case 'Enter':
                // Without a highlight Enter keeps sending the message unchanged.
                if (!hasHighlight) { return false; }
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                applyActiveAutocompleteItem();
                return true;
            case 'Tab':
                if (!hasHighlight) { return false; }
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                applyActiveAutocompleteItem();
                return true;
            default: return false;
        }
    }

    /**
     * Cache the popup element and bind its pointer handling (active)
     */
    function clearAutocompleteActive() {
        const listElement = AutocompleteState.listElement;
        if (!listElement) { return; }
        const optionElements = listElement.querySelectorAll('.' + AUTOCOMPLETE_OPTION_CLASS);
        const itemCount = optionElements.length;
        if (!itemCount) { return; }
        AutocompleteState.activeIndex = -1;
        for (let index = 0; index < itemCount; index++) {
            optionElements[index].classList.remove('is-active');
            optionElements[index].setAttribute('aria-selected', 'false');
        }
        if (DOM.input) { DOM.input.removeAttribute('aria-activedescendant'); }
    }

    /**
     * Cache the popup element and bind its pointer handling (hover)
     */
    function clearAutocompleteHover() {
        const listElement = AutocompleteState.listElement;
        if (!listElement) { return; }
        const optionElements = listElement.querySelectorAll('.' + AUTOCOMPLETE_OPTION_CLASS);
        const itemCount = optionElements.length;
        if (!itemCount) { return; }
        for (let index = 0; index < itemCount; index++) {
            optionElements[index].classList.remove('is-hovered');
        }
    }

    /**
     * Cache the popup element and bind its pointer handling.
     */
    function initAutocomplete() {
        AutocompleteState.listElement = document.getElementById('user-input-autocomplete');
        if (!AutocompleteState.listElement) { return; }
        // mousedown + preventDefault keeps the focus (and therefore the caret) in the
        // textarea; a plain click handler would only run after blur already dismissed
        // the list.
        AutocompleteState.listElement.addEventListener('mousedown', function (e) {
            if (!e) { return; }
            e.preventDefault();
            const optionElement = e.target && e.target.closest
                ? e.target.closest('.' + AUTOCOMPLETE_OPTION_CLASS)
                : null;
            if (!optionElement) { return; }
            const index = parseIntSafe(optionElement.getAttribute('data-autocomplete-index'), -1);
            if (index < 0) { return; }
            setAutocompleteActiveIndex(index);
            applyActiveAutocompleteItem();
        });
        // Mouse hover uses a class so it can be cleared when keyboard navigation starts.
        // Hover must also clear keyboard selection so both states are never visible together.
        AutocompleteState.listElement.addEventListener('mouseover', function (e) {
            const optionElement = e.target && e.target.closest
                ? e.target.closest('.' + AUTOCOMPLETE_OPTION_CLASS)
                : null;
            if (!optionElement) { return; }
            clearAutocompleteActive();
            clearAutocompleteHover();
            optionElement.classList.add('is-hovered');
        });
        // Clear hover when mouse leaves the entire list.
        AutocompleteState.listElement.addEventListener('mouseleave', function () {
            clearAutocompleteHover();
        });
    }

    // =============================================================================
    // SECTION 11: INITIALIZATION
    // =============================================================================

    /** Populate the DOM cache. */
    function initDOM() {
        DOM.input       = document.getElementById('user-input');
        DOM.chatBox     = document.getElementById('chat-box');
        DOM.importInput = document.getElementById('import-conversation-input');
        DOM.stopBtn     = document.getElementById('stop-btn');
        DOM.submitBtn   = document.getElementById('submit-btn');
    }

    /**
     * Read and validate all configuration globals, applying bounds and
     * falling back to defaults on any malformed value.
     */
    function initConfig() {
        AppState.chatbotName = getConfigValue(
            'CHATBOT_NAME',
            DEFAULT_CONFIG.CHATBOT_NAME,
            (v) => String(v)
        );
        AppState.memoryMode = getConfigValue(
            'MEMORY_MODE',
            DEFAULT_CONFIG.MEMORY_MODE,
            (v) => parseIntSafe(v, DEFAULT_CONFIG.MEMORY_MODE)
        );
        AppState.responseMode = getConfigValue(
            'RESPONSE_MODE',
            DEFAULT_CONFIG.RESPONSE_MODE,
            (v) => parseIntSafe(v, DEFAULT_CONFIG.RESPONSE_MODE)
        );
        if (AppState.responseMode !== 1 && AppState.responseMode !== 2) {
            AppState.responseMode = DEFAULT_CONFIG.RESPONSE_MODE;
        }
        // Build the full streaming endpoint URL.
        const rawEndpoint = getConfigValue(
            'LLM_ENDPOINT',
            DEFAULT_CONFIG.LLM_ENDPOINT,
            (v) => {
                v = String(v).trim();
                return v.length > 0 ? v : DEFAULT_CONFIG.LLM_ENDPOINT;
            }
        );
        const llmHostUrl = getConfigValue(
            'LLM_HOST_URL',
            '/llamacpp/',
            (v) => String(v)
        );
        const baseUrl  = llmHostUrl.replace(/\/+$/, '');
        const endpoint = rawEndpoint.indexOf('/') === 0 ? rawEndpoint : '/' + rawEndpoint;
        AppState.llmEndpoint = baseUrl + endpoint;
        AppState.llmCtxSize = getConfigValue(
            'LLM_CTX_SIZE',
            DEFAULT_CONFIG.LLM_CTX_SIZE,
            (v) => {
                const n = parseIntSafe(v, DEFAULT_CONFIG.LLM_CTX_SIZE);
                return n > 0 ? n : DEFAULT_CONFIG.LLM_CTX_SIZE;
            }
        );
        AppState.llmMaxResponseTokens = getConfigValue(
            'LLM_MAX_RESPONSE_TOKENS',
            DEFAULT_CONFIG.LLM_MAX_RESPONSE_TOKENS,
            (v) => {
                const n = parseIntSafe(v, DEFAULT_CONFIG.LLM_MAX_RESPONSE_TOKENS);
                return n > 0 ? n : DEFAULT_CONFIG.LLM_MAX_RESPONSE_TOKENS;
            }
        );
        AppState.safetyMargin = getConfigValue(
            'SAFETY_MARGIN',
            DEFAULT_CONFIG.SAFETY_MARGIN,
            (v) => {
                const n = parseIntSafe(v, DEFAULT_CONFIG.SAFETY_MARGIN);
                return n >= 0 ? n : DEFAULT_CONFIG.SAFETY_MARGIN;
            }
        );
        AppState.embeddingEnabled = getConfigValue(
            'EMBEDDING_ENABLED',
            DEFAULT_CONFIG.EMBEDDING_ENABLED,
            (v) => v === true || v === 'true' || v === 1 || v === '1'
        );
        AppState.llmEnabled = getConfigValue(
            'LLM_ENABLED',
            DEFAULT_CONFIG.LLM_ENABLED,
            (v) => v === true || v === 'true' || v === 1 || v === '1'
        );
        AppState.systemPrompt = getConfigValue(
            'SYSTEM_PROMPT',
            DEFAULT_CONFIG.SYSTEM_PROMPT,
            (v) => v === null ? null : String(v)
        );
        AppState.apiEndpoint = getConfigValue(
            'API_ENDPOINT',
            DEFAULT_CONFIG.API_ENDPOINT,
            (v) => String(v)
        );
        AppState.requestTimeout = getConfigValue(
            'REQUEST_TIMEOUT',
            DEFAULT_CONFIG.REQUEST_TIMEOUT,
            (v) => {
                const n = parseIntSafe(v, DEFAULT_CONFIG.REQUEST_TIMEOUT);
                return n > 0 ? n : DEFAULT_CONFIG.REQUEST_TIMEOUT;
            }
        );
        AppState.defaultTheme = getConfigValue(
            'DEFAULT_THEME',
            DEFAULT_CONFIG.DEFAULT_THEME,
            (v) => {
                if (typeof v !== 'string') { return DEFAULT_CONFIG.DEFAULT_THEME; }
                return v.toUpperCase().trim();
            }
        );
        readAutocompleteConfig();
        // Derive the compression threshold from validated values.
        const calculated = AppState.llmCtxSize - (AppState.llmMaxResponseTokens + AppState.safetyMargin);
        AppState.warningThreshold = Math.max(calculated, 0);
        // TTS configuration (injected on the chat page so chat.js can gate TTS on
        // the service being enabled and reach the correct endpoint).
        AppState.ttsEnabled = getConfigValue(
            'TTS_ENABLED',
            false,
            (v) => v === true || v === 'true' || v === 1 || v === '1'
        );
    }

    /** Attach all event listeners. */
    function initEvents() {
        if (DOM.input) {
            DOM.input.addEventListener('input', handleInput);
            DOM.input.addEventListener('keydown', handleKeydown);
            // The popup is a helper for the textarea only: it must never linger
            // over the chat once the composer is left.
            DOM.input.addEventListener('blur', closeAutocomplete);
        }
        if (DOM.submitBtn) {
            DOM.submitBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                handleFormSubmit();
            });
        }
        // Event delegation for {{PROMPT_SUGGESTION:...}} buttons rendered
        // inside assistant bubbles. The chat box is a stable element present
        // for the page lifetime, so a single listener covers buttons added
        // dynamically via innerHTML at any time.
        if (DOM.chatBox) { DOM.chatBox.addEventListener('click', handlePromptSuggestionClick); }
        const exportBtn = document.getElementById('export-conversation-btn');
        if (exportBtn) {
            exportBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                exportConversation();
            });
        }
        const importBtn = document.getElementById('import-conversation-btn');
        if (importBtn) {
            importBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (DOM.importInput) { DOM.importInput.click(); }
            });
        }
        if (DOM.importInput) {
            DOM.importInput.addEventListener('change', (e) => {
                const files = e.target && e.target.files;
                if (!files || files.length === 0) { return; }
                const file = files[0];
                const isJson = (typeof file.type === 'string' &&
                              file.type === 'application/json') ||
                             (typeof file.name === 'string' &&
                              file.name.slice(-5).toLowerCase() === '.json');
                if (isJson) {
                    ConfirmModal.show(
                        'Are you sure you want to import this conversation? ' +
                        'Current conversation will be replaced.',
                        () => importConversation(file)
                    );
                } else {
                    showErrorModal('Please select a valid JSON file.');
                }
                // Reset so the same file can be re-selected if needed.
                DOM.importInput.value = '';
            });
        }
        const newSessionBtn = document.getElementById('new-session-btn');
        if (newSessionBtn) {
            newSessionBtn.addEventListener('click', () => {
                ConfirmModal.show(
                    'Are you sure you want to start a new session? ' +
                    'All chat history will be permanently deleted.',
                    () => startNewSession()
                );
            });
        }
        if (DOM.stopBtn) {
            DOM.stopBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                handleStop();
            });
        }
        // Confirm-modal OK button: bound once (never cloned) so it always keeps a
        // single, live reference — Enter/Space activate it normally and focus can
        // never get stranded on a detached clone.
        const confirmOkBtn = document.getElementById('confirm-ok-btn');
        if (confirmOkBtn) {
            confirmOkBtn.addEventListener('click', confirmModalOk);
        }
        // Abort any active stream if the page is navigated away.
        window.addEventListener('beforeunload', () => {
            abortActiveStream();
        });
        // Robust modal dismissal for close buttons ([data-bs-dismiss="modal"] /
        // .btn-close). In some embedded runtimes (e.g. PHP Desktop, Chromium 2025)
        // Bootstrap's own dismiss handler does not fire reliably, so we explicitly
        // close the matching modal on click to keep it keyboard- and click-accessible.
        document.addEventListener('click', (e) => {
            const dismissBtn = e.target.closest ? e.target.closest('[data-bs-dismiss="modal"], .btn-close') : null;
            if (!dismissBtn) { return; }
            const modal = dismissBtn.closest('.modal');
            if (modal) {
                e.preventDefault();
                e.stopPropagation();
                hideModal(modal);
            }
        });
    }

    /**
     * Bind the theme toggle button click handler.
     */
    function bindThemeToggle() {
        const btn = document.getElementById('theme-toggle-btn');
        if (!btn) { return; }
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleTheme();
        });
    }

    /**
     * Display the configured initial greeting from the chatbot (if set).
     * Called once per session before history is rendered.
     */
    function displayInitialMessage() {
        const bothDisabled = ((!AppState.llmEnabled) && (!AppState.embeddingEnabled));
        if (bothDisabled) {
            appendMessage(
                'chatbot',
                'AI services disabled: both LLM and embedding services are disabled. The chatbot will only respond to exact behavior matches from the personality database. For full AI responses, enable at least one AI service.',
                null,
                'warning-message'
            );
        }
        const initialMessage = getConfigValue(
            'INITIAL_MESSAGE',
            null,
            (v) => v === null ? null : String(v)
        );
        if (typeof initialMessage === 'string' && initialMessage.length > 0) {
            appendMessage('chatbot', initialMessage);
        }
    }

    /**
     * Render the in-memory chatHistory into the chat box.
     * Called on page load in streaming mode (2).
     */
    function displayChatHistory() {
        if (!Array.isArray(AppState.chatHistory) || (!AppState.chatHistory.length)) { return; }
        for (const msg of AppState.chatHistory) {
            if (!isValidMessage(msg)) { continue; }
            // Re-render media attachments persisted in history so they survive reload
            if (msg.role === 'assistant' &&
                typeof msg.media_action === 'string' && msg.media_action.trim().length > 0 &&
                typeof msg.media_data === 'string' && msg.media_data.trim().length > 0
            ) {
                const actionFixed = msg.media_action.trim();
                const mediaFixed = msg.media_data.trim();
                if (['#LOOP_VIDEO', '#LOOP_VIDEO_FROM_DIRECTORY'].includes(actionFixed)) {
                    appendVideoMessage(mediaFixed);
                } else if (['#GET_IMAGE', '#GET_IMAGE_FROM_DIRECTORY'].includes(actionFixed)) {
                    appendImageMessage(mediaFixed);
                }
            }
            if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
                appendMessage(msg.role, msg.content);
            }
        }
    }

    /**
     * Application entry point.
     */
    function init() {
        try {
            if (!document.getElementById('main-chat-container')) { return; }
            initDOM();
            if (!DOM.input || !DOM.chatBox) {
                console.error('[Init] Required DOM elements not found. Aborting.');
                return;
            }
            initConfig();
            AppState.hasSessionConversation = getConfigValue(
                'HAS_SESSION_CONVERSATION',
                false,
                (v) => v === true || v === 'true' || v === 1 || v === '1'
            );
            initTheme();
            bindThemeToggle();
            displayInitialMessage();
            if (AppState.responseMode === 1) {
                if (AppState.hasSessionConversation) { fetchConversationHistoryFromApi(); }
            } else if (AppState.responseMode === 2) {
                loadHistoryFromStorage();
                displayChatHistory();
            }
            updateExportButtonVisibility();
            initAutocomplete();
            initEvents();
            console.log('[Init] Chatbot initialised successfully');
            console.log('[Init] Memory mode:',         AppState.memoryMode);
            console.log('[Init] Response mode:',       AppState.responseMode);
            console.log('[Init] Chatbot name:',        AppState.chatbotName);
            console.log('[Config] llmCtxSize:',        AppState.llmCtxSize);
            console.log('[Config] maxResponseTokens:', AppState.llmMaxResponseTokens);
            console.log('[Config] safetyMargin:',      AppState.safetyMargin);
            console.log('[Config] warningThreshold:',  AppState.warningThreshold);
            console.log('[Config] llmEndpoint:',       AppState.llmEndpoint);
            console.log('[Config] requestTimeout:',    AppState.requestTimeout);
        } catch (e) {
            console.error('[Init] Fatal error during initialisation:', e.message, e);
        }
    }

    // =============================================================================
    // GLOBAL ERROR SAFEGUARDS
    // =============================================================================

    if (typeof window !== 'undefined') {
        if (document.getElementById('main-chat-container')) {
            window.addEventListener('unhandledrejection', (e) => {
                if (e && e.reason) {
                    const msg = (e.reason && e.reason.message) ? e.reason.message : String(e.reason);
                    console.warn('[Global] Unhandled promise rejection:', msg);
                }
            });
        }
    }

    // =============================================================================
    // STARTUP
    // =============================================================================

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
}());
