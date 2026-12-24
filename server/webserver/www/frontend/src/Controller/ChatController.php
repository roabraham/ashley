<?php

namespace App\Controller;

use FilesystemIterator;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;
use App\Service\ConfigService;
use App\Service\DatabaseConnection;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpFoundation\Session\SessionInterface;
use Symfony\Component\Routing\Attribute\Route;
use Symfony\Component\HttpClient\HttpClient;

/**
 * ChatController
 *
 * Handles all chatbot HTTP traffic including conversation management, session control, LLM relay, and vector-based behavior matching.
 *
 * ## Route map
 *
 * | Method | Path       | Action               |
 * |--------|------------|----------------------|
 * | GET    | /          | Render chat page     |
 * | POST   | /api/chat  | Unified chat API     |
 *
 * ## API actions (`action` POST field or JSON body)
 *
 * | Action                    | Response mode | Description                  |
 * |---------------------------|---------------|------------------------------|
 * | *(empty / send_message)*  | 1             | Send message to the LLM      |
 * | autocomplete              | -             | Suggest known user prompts   |
 * | summarize                 | -             | Summarize conversation       |
 * | clear_session             | 1             | Clear server-side history    |
 * | get_conversation_history  | 1             | Fetch server-side history    |
 * | export_conversation       | 1             | Download history as JSON     |
 * | import_conversation       | 1             | Upload history from JSON     |
 */
class ChatController extends AbstractController
{
    /** Characters-per-token ratio used for the token estimate (UTF-8). */
    protected const CHARS_PER_TOKEN = 2.5;

    /** Context size */
    protected const DEFAULT_LLM_CTX_SIZE = 8192;

    /** Token safety margin */
    protected const DEFAULT_TOKEN_SAFETY_MARGIN = 256;

    /** Summary token number */
    protected const DEFAULT_MAX_SUMMARY_TOKENS = 256;

    /** Summary temperature */
    protected const DEFAULT_SUMMARY_TEMPERATURE = 0.3;

    /** Request timeout in seconds */
    protected const DEFAULT_REQUEST_TIMEOUT = 60;

    /** Valid chat roles */
    protected const VALID_ROLES = ['user', 'assistant', 'system'];

    /**
     * Maximum number of words combined into the `LIKE` predicates of a single autocomplete query.
     *
     * A very long message would otherwise produce an unbounded chain of AND-ed `LIKE` conditions, which slows the query down and matches almost nothing.
     * Only the most recently typed words are kept because they are the freshest signal of what the user is currently writing.
     */
    protected const MAX_AUTOCOMPLETE_SEARCH_TERMS = 5;

    /** Maximum accepted length (in characters) of the raw autocomplete request text */
    protected const MAX_AUTOCOMPLETE_INPUT_LENGTH = 255;

    /** @var ConfigService $configService: shared configuration provider */
    protected ConfigService $configService;

    /** @var DatabaseConnection $databaseConnection: shared database connection provider */
    protected DatabaseConnection $databaseConnection;

    /**
     * Constructor
     * @param ConfigService $configService Shared configuration provider
     * @param DatabaseConnection $databaseConnection Shared database connection provider
     */
    public function __construct(ConfigService $configService, DatabaseConnection $databaseConnection) {
        $this->configService = $configService;
        $this->databaseConnection = $databaseConnection;
    }

    // =========================================================================
    // PAGE RENDERER
    // =========================================================================

    /**
     * Render the chat UI page.
     *
     * @param SessionInterface $session Symfony session facade
     * @return Response Twig-rendered HTML page
     */
    #[Route('/', name: 'app_chat_index', methods: ['GET'])]
    public function index(SessionInterface $session): Response {
        $llmConfig = $this->configService->getLlmConfig();
        $persona = $this->configService->getPersonaConfig(true);
        $autocomplete_config = $this->configService->getAutocompleteConfig();
        $responseMode = intval($persona['response_mode'] ?? 1);
        // Pre-calculate values that the template and JS need
        $llmCtxSize = intval($llmConfig['llm_ctx_size'] ?? self::DEFAULT_LLM_CTX_SIZE);
        $llmMaxResponseTokens = intval(floor($llmCtxSize * 0.25));
        $safetyMargin = intval($llmConfig['token_safety_margin'] ?? self::DEFAULT_TOKEN_SAFETY_MARGIN);
        $warningThreshold = max($llmCtxSize - ($llmMaxResponseTokens + $safetyMargin), 0);
        $hasSessionConversation = false;
        if ($responseMode == 1) {
            $history = $session->get('conversation_history', []);
            if (!empty($history)) {
                if (is_array($history)) { $hasSessionConversation = true; }
            }
        }
        $initialMessage = trim((string) ($persona['initial_message']  ?? ''));
        $activePrompt = trim((string) ($persona['active_prompt']  ?? ''));
        $string_replacements = $this->getStringReplacements($persona);
        if (!empty($string_replacements)) {
            foreach($string_replacements as $variable => $replacement) {
                $initialMessage = trim(str_replace($variable, $replacement, $initialMessage));
                $activePrompt = trim(str_replace($variable, $replacement, $activePrompt));
            }
            $persona['initial_message'] = $initialMessage;
            $persona['active_prompt'] = $activePrompt;
        }
        $requestTimeout = max(intval(trim($llmConfig['request_timeout'] ?? self::DEFAULT_REQUEST_TIMEOUT)), 1);
        $tts_enabled = ($llmConfig['tts_enabled'] ?? false);
        $ttsMaxTokens = max(intval(trim($llmConfig['tts_max_tokens'] ?? 64)), 1);
        $ttsMaxChars = max(intval(floor($ttsMaxTokens * self::CHARS_PER_TOKEN)), 1);
        $tts_api_endpoint = '/api/tts';
        return $this->render('chat/index.html.twig', [
            'persona'                  => $persona,
            'llm_config'               => $llmConfig,
            'autocomplete_config'      => $autocomplete_config,
            'has_session_conversation' => $hasSessionConversation,
            'llm_ctx_size'             => $llmCtxSize,
            'llm_max_response_tokens'  => $llmMaxResponseTokens,
            'safety_margin'            => $safetyMargin,
            'warning_threshold'        => $warningThreshold,
            'request_timeout'          => $requestTimeout,
            'tts_enabled'              => $tts_enabled,
            'tts_max_tokens'           => $ttsMaxTokens,
            'tts_max_chars'            => $ttsMaxChars,
            'tts_api_endpoint'         => $tts_api_endpoint
        ]);
    }

    // =========================================================================
    // UNIFIED API ENTRY POINT
    // =========================================================================

    /**
     * Unified POST handler for all chat API actions.
     *
     * Canonical path: `/api/chat` (no trailing slash).
     *
     * @param Request        $request    Incoming Symfony request
     * @param SessionInterface $session  Symfony session
     * @return Response                  Action-specific response - either a
     *         JsonResponse for most actions or a file-download Response for
     *         the `export_conversation` action.
     */
    #[Route('/api/chat', name: 'app_chat_api', methods: ['POST'])]
    public function handleApi(Request $request, SessionInterface $session): Response {
        $llmConfig = $this->configService->getLlmConfig();
        $persona = $this->configService->getPersonaConfig(false);
        // Set limits
        $memory_limit = trim($llmConfig['memory_limit'] ?? '1G');
        @ini_set('memory_limit', $memory_limit);
        $requestTimeout = max(intval(trim($llmConfig['request_timeout'] ?? self::DEFAULT_REQUEST_TIMEOUT)), 1);
        set_time_limit($requestTimeout);
        //@ini_set('max_execution_time', $requestTimeout);
        // Accept action as JSON body field (preferred) or plain POST field.
        // For multipart/form-data (import) the body cannot be JSON-decoded, so
        // fall back to Symfony's parsed-POST parameters collection.
        $content = $request->getContent();
        $data = json_decode($content, true) ?? $request->request->all();
        if (!is_array($data)) { $data = []; }
        $rawAction = $data['action'] ?? '';
        $action = is_string($rawAction) ? strtolower(trim($rawAction)) : '';
        switch($action) {
            case 'clear_session': return $this->clearSession($session, $llmConfig, $persona);
            case 'get_conversation_history': return $this->getConversationHistory($session, $llmConfig, $persona);
            case 'export_conversation': return $this->exportConversation($session, $persona);
            case 'import_conversation': return $this->importConversation($request, $session, $persona);
            case 'autocomplete': return $this->autocomplete($data, $llmConfig, $persona);
            case 'summarize': return $this->summarizeHistory($data, $llmConfig, $persona);
            case 'send_message':
            case '': return $this->sendMessage($data, $request, $session, $llmConfig, $persona);
        }
        return $this->json(['error' => 'INVALID_ACTION'], Response::HTTP_BAD_REQUEST);
    }

    // =========================================================================
    // SESSION & HISTORY MANAGEMENT
    // =========================================================================

    /**
     * Return the full server-side conversation history as JSON.
     *
     * Only available in response mode 1 (session-based history).
     *
     * @param SessionInterface $session   Symfony session
     * @param array            $llmConfig LLM configuration from {@see ConfigService}
     * @param array            $persona   Persona configuration from {@see ConfigService}
     * @return JsonResponse
     */
    protected function getConversationHistory(SessionInterface $session, array $llmConfig, array $persona): JsonResponse {
        $responseMode = intval($persona['response_mode'] ?? 1);
        if ($responseMode != 1) {
            return $this->json([
                'error'   => 'INVALID_MODE',
                'message' => 'Get conversation history via API is only available in session-based response mode!'
            ], Response::HTTP_BAD_REQUEST);
        }
        $history = [];
        $stored  = $session->get('conversation_history', []);
        if (!empty($stored)) {
            if (is_array($stored)) {
                foreach ($stored as $msg) {
                    if (empty($msg['role'])) { continue; }
                    if (!isset($msg['content'])) { continue; }
                    $entry = [
                        'role' => $msg['role'],
                        'content' => $msg['content']
                    ];
                    if ((!empty($msg['media_action'])) && (!empty($msg['media_data']))) {
                        $entry['media_action'] = $msg['media_action'];
                        $entry['media_data'] = $msg['media_data'];
                    }
                    $history[] = $entry;
                }
            }
        }
        return $this->json(['success' => true, 'conversation_history' => $history]);
    }

    /**
     * Clear the server-side conversation history from the session.
     *
     * Only available in response mode 1.
     *
     * @param SessionInterface $session   Symfony session
     * @param array            $llmConfig LLM configuration from {@see ConfigService}
     * @param array            $persona   Persona configuration from {@see ConfigService}
     * @return JsonResponse
     */
    protected function clearSession(SessionInterface $session, array $llmConfig, array $persona): JsonResponse {
        $responseMode = intval($persona['response_mode'] ?? 1);
        if ($responseMode != 1) {
            return $this->json([
                'error'   => 'INVALID_MODE',
                'message' => 'Clear session via API is only available in session-based response mode!'
            ], Response::HTTP_BAD_REQUEST);
        }
        $history = $session->get('conversation_history', []);
        if (!empty($history)) {
            $session->remove('conversation_history');
            return $this->json(['success' => true, 'cleared' => true]);
        }
        // NO_DATA_TO_CLEAR is a 200 response so do not throw error
        // the JS client's `!res.ok` guard does not throw before JSON is decoded.
        return $this->json([
            'error'   => 'NO_DATA_TO_CLEAR',
            'message' => 'No data to clear!'
        ]);
    }

    /**
     * Export conversation history as a downloadable JSON file.
     *
     * Only available in response mode 1.
     *
     * @param SessionInterface $session   Symfony session
     * @param array            $persona   Persona configuration from {@see ConfigService}
     * @return Response                   File download response
     */
    protected function exportConversation(SessionInterface $session, array $persona): Response {
        $responseMode = intval($persona['response_mode'] ?? 1);
        if ($responseMode != 1) {
            return $this->json([
                'error'   => 'INVALID_MODE',
                'message' => 'Export via API is only available in response mode 1'
            ], Response::HTTP_BAD_REQUEST);
        }
        $history    = $session->get('conversation_history', []);
        if (empty($history)) {
            return $this->json([
                'error'   => 'NO_EXPORT_DATA',
                'message' => 'There is no data to export!'
            ]);
        }
        $exportData = [];
        foreach ($history as $msg) {
            if (empty($msg['role'])) { continue; }
            if (!isset($msg['content'])) { continue; }
            $entry = [
                'role' => $msg['role'],
                'content' => $msg['content']
            ];
            if ((!empty($msg['media_action'])) && (!empty($msg['media_data']))) {
                $entry['media_action'] = $msg['media_action'];
                $entry['media_data'] = $msg['media_data'];
            }
            $exportData[] = $entry;
        }
        if (empty($exportData)) {
            return $this->json([
                'error'   => 'NO_EXPORT_DATA',
                'message' => 'There is no data to export!'
            ]);
        }
        $jsonOutput = json_encode($exportData, JSON_UNESCAPED_UNICODE);
        $filename   = 'conversation_' . date('Y-m-d_His') . '.json';
        $response = new Response($jsonOutput);
        $response->headers->set('Content-Type',        'application/json');
        $response->headers->set('Content-Disposition', "attachment; filename=\"{$filename}\"");
        return $response;
    }

    /**
     * Import a conversation history from an uploaded JSON file.
     *
     * Accepts multipart/form-data with a `conversation_file` field.
     * Returns a 200 response with the error embedded in the JSON body for every expected error condition.
     *
     * @param Request        $request    Incoming Symfony request (expects multipart)
     * @param SessionInterface $session  Symfony session
     * @param array          $persona    Persona configuration from {@see ConfigService}
     * @return JsonResponse
     */
    protected function importConversation(Request $request, SessionInterface $session, array $persona): JsonResponse {
        $responseMode = intval($persona['response_mode'] ?? 1);
        if ($responseMode != 1) {
            return $this->json([
                'error'   => 'INVALID_MODE',
                'message' => 'Import via API is only available in response mode 1'
            ]);
        }
        // Guard: the multipart field must be present in $_FILES
        if (!isset($_FILES['conversation_file'])) {
            return $this->json([
                'error'   => 'NO_FILE',
                'message' => 'No file uploaded or upload error!'
            ]);
        }
        $fileInfo = $_FILES['conversation_file'];
        // Guard: upload must have completed without error
        if (!isset($fileInfo['error']) || $fileInfo['error'] !== \UPLOAD_ERR_OK) {
            return $this->json([
                'error'   => 'NO_FILE',
                'message' => 'No file uploaded or upload error!'
            ]);
        }
        // Guard: temp file must physically exist
        $tmpFile = trim((string) ($fileInfo['tmp_name'] ?? ''));
        if ($tmpFile == '') {
            return $this->json([
                'error'   => 'TEMP_FILE_NOT_FOUND',
                'message' => 'Temporary file not found!'
            ]);
        }
        if (!file_exists($tmpFile)) {
            return $this->json([
                'error'   => 'FILE_NOT_EXISTS',
                'message' => 'The file does not exist!'
            ]);
        }
        // Guard: temp file must be readable
        if (!is_readable($tmpFile)) {
            return $this->json([
                'error'   => 'FILE_READ_ERROR',
                'message' => 'Cannot read uploaded file!'
            ]);
        }
        $content = file_get_contents($tmpFile);
        if ($content === false) {
            return $this->json([
                'error'   => 'FILE_READ_ERROR',
                'message' => 'Cannot read uploaded file!'
            ]);
        }
        $importData = json_decode($content, true);
        if (empty($importData)) {
            return $this->json([
                'error'   => 'INVALID_JSON',
                'message' => 'Uploaded file does not contain valid JSON array!'
            ]);
        }
        if (!is_array($importData)) {
            return $this->json([
                'error'   => 'INVALID_JSON',
                'message' => 'Uploaded file does not contain valid JSON array!'
            ]);
        }
        $newHistory = [];
        foreach ($importData as $msg) {
            if (!is_array($msg)) { continue; }
            if (!is_string($msg['role'] ?? null)) { continue; }
            if (!is_string($msg['content'] ?? null)) { continue; }
            $role = trim((string) ($msg['role'] ?? ''));
            if (empty($role)) { continue; }
            if (!in_array($role, self::VALID_ROLES)) { continue; }
            if (!isset($msg['content'])) { continue; }
            $content = trim((string) $msg['content']);
            $media_action = trim((string) ($msg['media_action'] ?? ''));
            $media_data = trim((string) ($msg['media_data'] ?? ''));
            if (($content == '') && (empty($media_action) || empty($media_data))) { continue; }
            $newEntry = [
                'role'    => $role,
                'content' => $content
            ];
            if ((!empty($media_action)) && (!empty($media_data))) {
                $newEntry['media_action'] = $media_action;
                $newEntry['media_data'] = $media_data;
            }
            $newHistory[] = $newEntry;
        }
        if (empty($newHistory)) {
            return $this->json([
                'error'   => 'NO_DATA',
                'message' => 'No data to import! The file contains no valid messages.'
            ]);
        }
        $session->set('conversation_history', $newHistory);
        return $this->json([
            'success'             => true,
            'conversation_history'=> $newHistory
        ]);
    }

    // =========================================================================
    // SUMMARIZATION
    // =========================================================================

    /**
     * Handle the `summarize` API action.
     *
     * Compresses conversation history via the LLM when the combined token count of history plus the pending message exceeds the context limit.
     *
     * @param array $data       Decoded request body
     * @param array $llmConfig  LLM configuration from {@see ConfigService}
     * @param array $persona    Persona configuration from {@see ConfigService}
     * @return JsonResponse
     */
    protected function summarizeHistory(array $data, array $llmConfig, array $persona): JsonResponse {
        try {
            $history = $data['conversation_history'] ?? [];
            if (empty($history)) { $history = []; }
            if (!is_array($history)) { $history = []; }
            $tokenCount = $this->estimateTokenCount($history);
            if (isset($data['pending_message'])) {
                if (is_string($data['pending_message'])) {
                    $pendingMsg = trim($data['pending_message']);
                    if ($pendingMsg != '') {
                        $tokenCount += intval(ceil(mb_strlen($pendingMsg, 'UTF-8') / self::CHARS_PER_TOKEN));
                    }
                }
            }
            $active_prompt = trim((string) ($persona['active_prompt'] ?? ''));
            if (!empty($active_prompt)) {
                $string_replacements = $this->getStringReplacements($persona);
                if (!empty($string_replacements)) {
                    foreach($string_replacements as $variable => $replacement) {
                        $active_prompt = trim(str_replace($variable, $replacement, $active_prompt));
                    }
                }
                if (!empty($active_prompt)) { $tokenCount += intval(ceil(mb_strlen($active_prompt, 'UTF-8') / self::CHARS_PER_TOKEN)); }
            }
            $llmCtxSize = intval($llmConfig['llm_ctx_size'] ?? self::DEFAULT_LLM_CTX_SIZE);
            $safetyMargin = intval($llmConfig['token_safety_margin'] ?? self::DEFAULT_TOKEN_SAFETY_MARGIN);
            $maxRespTokens = intval(floor($llmCtxSize * 0.25));
            $warningThreshold = max($llmCtxSize - ($maxRespTokens + $safetyMargin), 0);
            if ($tokenCount <= $warningThreshold) {
                return $this->json(['success' => false, 'error' => 'NOT_NEEDED']);
            }
            $summarized = $this->doSummarize($history, $llmConfig, $persona);
            return $this->json(['success' => true, 'summarized_history' => $summarized]);
        } catch (\Throwable $e) {
            return $this->json(['success' => false, 'error' => 'SERVER_ERROR: ' . $e->getMessage()]);
        }
    }

    /**
     * Estimate the total token count of an array of chat messages.
     *
     * @param array<string,array<string,mixed>> $messages Array of `{role, content}` messages
     * @return int Token count using the same `ceil(mb_strlen / self::CHARS_PER_TOKEN)` heuristic.
     */
    protected function estimateTokenCount(array $messages): int {
        $total = 0;
        foreach ($messages as $msg) {
            if (!is_array($msg)) { continue; }
            if (!is_string($msg['content'] ?? null)) { continue; }
            if (!isset($msg['content'])) { continue; }
            $text = trim((string) $msg['content']);
            if ($text == '') { continue; }
            $total += intval(ceil(mb_strlen($text, 'UTF-8') / self::CHARS_PER_TOKEN));
        }
        return $total;
    }

    /**
     * Prune conversation history by removing the oldest items until the total token count (history plus the incoming user message plus the system prompt) is within the configured pruning threshold. Used in memory mode 1 where server-side summarisation is disabled.
     *
     * @param array<string,array<string,mixed>>  $history            Conversation history array
     * @param int                                $inputTokens        Estimated token count of the incoming user message
     * @param int                                $systemPromptTokens Estimated token count of the active system prompt
     * @param int                                $pruningThreshold   Maximum allowed token count
     * @return array<string,array<string,mixed>> Pruned history array
     */
    protected function pruneHistoryByTokenCount(array $history, int $inputTokens, int $systemPromptTokens, int $pruningThreshold): array {
        $total = $this->estimateTokenCount($history) + $inputTokens + $systemPromptTokens;
        while ($total > $pruningThreshold && !empty($history)) {
            array_shift($history);
            $total = $this->estimateTokenCount($history) + $inputTokens + $systemPromptTokens;
        }
        return $history;
    }

    /**
     * Compress conversation history by asking the LLM for a short summary.
     *
     * Sends the most-recent messages (backwards from newest) to the LLM asking for a 2-3 sentence summary. Returns a single system-message array that the caller can use as replacement history.
     *
     * @param array<string,mixed> $history    Conversation history array
     * @param array<string,mixed> $llmConfig  LLM configuration from {@see ConfigService}
     * @param array<string,mixed> $persona    Persona configuration from {@see ConfigService}
     * @return array<string,array<string,mixed>> Single-message array or default summary
     */
    protected function doSummarize(array $history, array $llmConfig, array $persona): array {
        $llmCtxSize = intval($llmConfig['llm_ctx_size'] ?? self::DEFAULT_LLM_CTX_SIZE);
        $summaryPrompt = trim((string) ($persona['summary_prompt'] ?? ''));
        $activePrompt = trim((string) ($persona['active_prompt']  ?? ''));
        $summaryPromptText = 'Briefly summarize this conversation in 2-3 sentences, capturing the key topics and user requests. Be concise';
        $summaryPrefixText = 'Previous conversation summary';
        if (!empty($summaryPrompt)) {
            $configParts = explode(';', $summaryPrompt);
            foreach ($configParts as $part) {
                $part = trim($part);
                if ($part == '') { continue; }
                $pair = explode('=', $part, 2);
                if (count($pair) != 2) { continue; }
                $key = strtoupper(trim($pair[0]));
                $value = trim($pair[1]);
                if ($value == '') { continue; }
                switch($key) {
                    case 'SUMMARY_PROMPT': $summaryPromptText = $value; break;
                    case 'SUMMARY_PREFIX': $summaryPrefixText = $value; break;
                    case 'ACTIVE_PROMPT': $activePrompt = $value; break;
                }
            }
        }
        if (!empty($activePrompt)) {
            $string_replacements = $this->getStringReplacements($persona);
            if (!empty($string_replacements)) {
                foreach($string_replacements as $variable => $replacement) {
                    $activePrompt = trim(str_replace($variable, $replacement, $activePrompt));
                }
            }
        }
        // ── Build the conversation text to summarise ───────────────────────
        // Include the ": \n\n" suffix in header length
        // Also include the configured safety margin so the compression
        // window calculation mirrors the summarize threshold budgeting.
        $headerLength = intval(ceil(mb_strlen("{$summaryPromptText}:\n\n", 'UTF-8') / self::CHARS_PER_TOKEN));
        if (!empty($activePrompt)) {
            $headerLength += intval(ceil(mb_strlen($activePrompt, 'UTF-8') / self::CHARS_PER_TOKEN));
        }
        $currentTokens = $headerLength + intval($llmConfig['token_safety_margin'] ?? self::DEFAULT_TOKEN_SAFETY_MARGIN);
        $conversationText = '';
        $history_length = count($history);
        if ($history_length >= 1) {
            for ($i = $history_length - 1; $i >= 0; --$i) {
                $msg = $history[$i] ?? null;
                if (empty($msg)) { continue; }
                if (!is_array($msg)) { continue; }
                $role = trim((string) ($msg['role'] ?? ''));
                if (empty($role)) { continue; }
                if (!in_array($role, self::VALID_ROLES)) { continue; }
                $content = trim((string) ($msg['content'] ?? ''));
                if ($content == '') { continue; }
                $msgToAdd  = "{$role}: {$content}\n";
                $msgTokens = intval(ceil(mb_strlen($msgToAdd, 'UTF-8') / self::CHARS_PER_TOKEN));
                if ($currentTokens + $msgTokens >= $llmCtxSize) { break; }
                $conversationText = "{$msgToAdd}{$conversationText}";
                $currentTokens += $msgTokens;
            }
        }
        if ($conversationText == '') {
            return [['role' => 'system', 'content' =>
                "{$summaryPrefixText}: [Previous conversation summary - key topics and user requests discussed]"
            ]];
        }
        $messages = [];
        if (!empty($activePrompt)) { $messages[] = ['role' => 'system', 'content' => $activePrompt]; }
        $messages[] = ['role' => 'user', 'content' => "{$summaryPromptText}:\n\n{$conversationText}"];
        // Call the LLM
        // Use proxy_url for summarization to route through nginx
        $llmHost = trim($llmConfig['llm_host'] ?? '127.0.0.1');
        $proxyPort = intval($llmConfig['proxy_port'] ?? 5123);
        $llmEndpoint = trim($llmConfig['llm_endpoint'] ?? '/v1/chat/completions');
        $llmUrl = sprintf('http://%s:%d%s', $llmHost, $proxyPort, $llmEndpoint);
        $maxSummaryTokens = min(
            self::DEFAULT_MAX_SUMMARY_TOKENS,
            intval(floor(floatval($llmConfig['llm_ctx_size'] ?? self::DEFAULT_LLM_CTX_SIZE) * 0.25))
        );
        $requestTimeout = max(intval(trim($llmConfig['request_timeout'] ?? self::DEFAULT_REQUEST_TIMEOUT)), 1);
        $client = HttpClient::create(['timeout' => $requestTimeout, 'max_duration' => $requestTimeout]);
        $summary = '';
        try {
            $response = $client->request('POST', $llmUrl, [
                'json' => [
                    'messages'    => $messages,
                    'stream'      => false,
                    'max_tokens'  => $maxSummaryTokens,
                    'temperature' => self::DEFAULT_SUMMARY_TEMPERATURE
                ]
            ]);
            if ($response->getStatusCode() === 200) {
                $decoded = $response->toArray();
                $summaryRaw = $decoded['choices'][0]['message']['content'] ?? $decoded['content'] ?? '';
                $summary = is_string($summaryRaw) ? trim($summaryRaw) : '';
            }
        } catch (\Throwable $e) { $summary = ''; }
        if (empty($summary)) { $summary = '[Previous conversation summary - key topics and user requests discussed]'; }
        return [['role' => 'system', 'content' => "{$summaryPrefixText}: {$summary}"]];
    }

    // =========================================================================
    // MESSAGE SENDING
    // =========================================================================

    /**
     * Process an incoming chat message and return a reply.
     *
     * Flow:
     * 1. Session-blocking debounce check (re-entrant calls for the same session).
     * 2. Pre-flight services check (LLM + embedding must not both be disabled).
     * 3. Embedding behavior matching - short-circuit on DB match.
     * 4. Streaming-mode redirect (JS goes direct to llama.cpp via nginx location).
     * 5. Conversation history walk / summarization if token budget is exceeded.
     * 6. LLM proxy request with the configured host/port/endpoint.
     *
     * Session-blocking semantics:
     * `block_request` and `block_request_time` are written **only** immediately
     * before the LLM HTTP call and cleared on every exit path.
     *
     * @param array             $data        Decoded request body
     * @param Request           $request     Incoming Symfony request
     * @param SessionInterface  $session     Symfony session
     * @param array             $llmConfig   LLM configuration from {@see ConfigService}
     * @param array             $persona     Persona configuration from {@see ConfigService}
     * @return JsonResponse
     */
    protected function sendMessage(array $data, Request $request, SessionInterface $session, array $llmConfig, array $persona): JsonResponse {
        $llmEnabled = $llmConfig['llm_enabled'] ?? true;
        $embeddingEnabled = $llmConfig['embedding_enabled'] ?? true;
        $requestTimeout = max(intval(trim($llmConfig['request_timeout'] ?? self::DEFAULT_REQUEST_TIMEOUT)), 1);
        $responseMode = intval($persona['response_mode'] ?? 1);
        // Empty message guard
        $rawUserMessage = $data['message'] ?? '';
        $userMessage = is_string($rawUserMessage) ? trim($rawUserMessage) : '';
        if ($userMessage == '') {
            return $this->json(['reply' => 'Please type a message!']);
        }
        // Session-blocking / debounce check
        $blockTime = intval($session->get('block_request_time', 0));
        if ($session->get('block_request', false) && $blockTime > 0) {
            if ((time() - $blockTime) < $requestTimeout) {
                $botName  = trim($persona['chatbot_name'] ?? 'ChatBot');
                return $this->json(['reply' => "{$botName} is thinking!"]);
            }
        }
        // Arithmetic expression matching
        $calculation = $this->tryEvaluateArithmetic($userMessage);
        if (!empty($calculation['matched'])) { return $this->json(['reply' => (string) $calculation['value']]); }
        // Behavior matching (pre-LLM, short-circuits on hit)
        if (intval($persona['personality_id'] ?? 0) > 0) {
            $behaviorResult = $this->tryBehaviorMatching($userMessage, $session, $llmConfig, $persona, $embeddingEnabled);
            if (!empty($behaviorResult)) { return $this->json($behaviorResult); }
        }
        // Streaming mode (response mode 2)
        if ($responseMode == 2) {
            if (!$llmEnabled) {
                return $this->buildAutocompleteFallbackReply($userMessage, $llmConfig, $persona);
            }
            return $this->json([
                'response_mode' => 2,
                'error'         => 'LLM_PROXY_NOT_AVAILABLE_IN_STREAMING_MODE',
                'message'       => 'LLM service proxy is not available in streaming mode. Please use direct llama.cpp connection.'
            ]);
        }
        // LLM disabled fallback
        if (!$llmEnabled) {
            return $this->buildAutocompleteFallbackReply($userMessage, $llmConfig, $persona);
        }
        // Load conversation history
        $history = $session->get('conversation_history', []);
        if (empty($history)) { $history = []; }
        if (!is_array($history)) { $history = []; }
        // Build LLM message payload
        $messages = [];
        $active_prompt = trim((string) ($persona['active_prompt'] ?? ''));
        if (!empty($active_prompt)) {
            $string_replacements = $this->getStringReplacements($persona);
            if (!empty($string_replacements)) {
                foreach($string_replacements as $variable => $replacement) {
                    $active_prompt = trim(str_replace($variable, $replacement, $active_prompt));
                }
            }
            $messages[] = ['role' => 'system', 'content' => $active_prompt];
        }
        $llmCtxSize = intval($llmConfig['llm_ctx_size'] ?? self::DEFAULT_LLM_CTX_SIZE);
        $safetyMargin = intval($llmConfig['token_safety_margin'] ?? self::DEFAULT_TOKEN_SAFETY_MARGIN);
        $llmMaxRespTokens = intval(floor($llmCtxSize * 0.25));
        $warningThreshold = max($llmCtxSize - ($llmMaxRespTokens + $safetyMargin), 0);
        // History compression check
        $historyTokens = $this->estimateTokenCount($history);
        $inputTokens = intval(ceil(mb_strlen($userMessage, 'UTF-8') / self::CHARS_PER_TOKEN));
        $systemPromptTokens = empty($active_prompt) ? 0 : intval(ceil(mb_strlen($active_prompt, 'UTF-8') / self::CHARS_PER_TOKEN));
        if (($historyTokens + $inputTokens + $systemPromptTokens) > $warningThreshold && !empty($history)) {
            $memoryMode = intval($persona['memory_mode'] ?? 1);
            if ($memoryMode === 1) {
                $pruningThreshold = round($warningThreshold * 0.7);
                $history = $this->pruneHistoryByTokenCount($history, $inputTokens, $systemPromptTokens, $pruningThreshold);
            } else {
                $summarized = $this->doSummarize($history, $llmConfig, $persona);
                if (!empty($summarized)) { $history = $summarized; }
            }
        }
        $messages = array_merge($messages, $history);
        $messages[] = ['role' => 'user', 'content' => $userMessage];
        // Write session block
        $session->set('block_request', 1);
        $session->set('block_request_time', time());
        // Request the LLM via the configured proxy
        $llmHost = trim($llmConfig['llm_host'] ?? '127.0.0.1');
        $proxyPort = intval($llmConfig['proxy_port'] ?? 5123);
        $llmEp = trim($llmConfig['llm_endpoint'] ?? '/v1/chat/completions');
        $url = sprintf('http://%s:%d%s', $llmHost, $proxyPort, $llmEp);
        // Release session lock so concurrent polls can run
        // IMPORTANT:
        // We MUST persist the current Symfony session state before releasing
        // the lock, otherwise conversation_history and other attributes are lost.
        // Persist session BEFORE long blocking HTTP request.
        // This releases the session lock safely via Symfony.
        $session->save();
        try {
            $client = HttpClient::create(['timeout' => $requestTimeout, 'max_duration' => $requestTimeout]);
            $response = $client->request('POST', $url, [
                'json' => [
                    'messages'   => $messages,
                    'stream'     => true,
                    'max_tokens' => $llmMaxRespTokens
                ]
            ]);
            $session->start();
            $this->clearBlock($session);
            $statusCode = $response->getStatusCode();
            if ($statusCode === 200) {
                $result = $response->toArray();
                $replyRaw = $result['choices'][0]['message']['content'] ?? $result['content'] ?? '';
                $reply = is_string($replyRaw) ? trim($replyRaw) : '';
                if ($reply == '') { $reply = '[Empty response]'; }
                $history[] = ['role' => 'user', 'content' => $userMessage];
                $history[] = ['role' => 'assistant', 'content' => $reply];
                $session->set('conversation_history', $history);
                $session->save();
                return $this->json(['reply' => $reply, 'response_mode' => 1]);
            }
            // Non-200 from the LLM
            $session->start();
            $this->clearBlock($session);
            $session->save();
            try {
                $body = trim((string) $response->getContent(false));
                if ($body === '') { return $this->json(['reply' => 'No response received from LLM within time limit.'], Response::HTTP_INTERNAL_SERVER_ERROR); }
                $decoded = json_decode($body, true);
                if (!is_array($decoded)) { return $this->json(['reply' => 'ERROR: invalid response!'], Response::HTTP_INTERNAL_SERVER_ERROR); }
                $httpStatus = $statusCode ?: Response::HTTP_INTERNAL_SERVER_ERROR;
                if (isset($decoded['error'])) {
                    if (is_array($decoded['error'])) {
                        $msg = trim((string) ($decoded['error']['message'] ?? ''));
                        if ($msg === '') { $msg = 'Internal server error!'; }
                        return $this->json(['reply' => $msg], $httpStatus);
                    }
                    if (is_string($decoded['error'])) {
                        $msg = trim($decoded['error']);
                        if ($msg === '') { $msg = 'Internal server error!'; }
                        return $this->json(['reply' => $msg], $httpStatus);
                    }
                }
                if (isset($decoded['message'])) {
                    if (is_string($decoded['message'])) {
                        $msg = trim($decoded['message']);
                        if ($msg === '') { $msg = 'Internal server error!'; }
                        return $this->json(['reply' => $msg], $httpStatus);
                    }
                }
            } catch (\Throwable $e) {
                return $this->json(['reply' => 'Internal server error!'], Response::HTTP_INTERNAL_SERVER_ERROR);
            }
            return $this->json(['reply' => 'No response received from LLM within time limit.'], $statusCode ?: Response::HTTP_INTERNAL_SERVER_ERROR);
        } catch (\Throwable $e) {
            // Hard error path
            // session_abort() discarded the in-memory session and the block
            // flags were never committed to disk.  Restart fresh so the user
            // can immediately retry - clearBlock + save ensures the clean state
            // is visible on the next request and kernel.terminate's later save
            // overwrites disk with the clean (unblocked) state.
            $session->start();
            $this->clearBlock($session);
            $session->save();
            return $this->json(['reply' => "Sorry, LLM seems unresponsive\n(timeout or network error: {$e->getMessage()})"], Response::HTTP_GATEWAY_TIMEOUT);
        }
    }

    // =========================================================================
    // PROCESSING ARITHMETIC EXPRESSIONS
    // =========================================================================

    /**
     * Check whether the user message is a pure arithmetic expression and, if so, evaluate it.
     *
     * A "pure arithmetic expression" contains only digits, whitespace, the decimal dot, the arithmetic operators `+ - * / % ^` and parentheses `( )`, with at least one number and at least one binary operator (parentheses and unary signs alone do not qualify). Single bare numbers such as `5` or `(5)` are intentionally rejected so they still go through the normal LLM flow. Unary `+` and unary `-` are supported at the start of the expression, after `(`, or after another operator (e.g. `-5 + 3`, `5 + (-2)`, `3 * -4`).
     *
     * Function calls are also recognized: `name(args)` where `name` is one of the whitelisted arithmetic functions (`sqrt`, `sin`, `cos`, `tg`, `ctg`, `lg`, `ln`, `log`). Function names are case-insensitive. Trigonometric functions (`sin`, `cos`, `tg`, `ctg`) expect their argument in degrees. A function call satisfies the "must contain an operator or function call" gate even without a binary operator (e.g. `sqrt(4)` is valid).
     *
     * The expression is evaluated with a dependency-free tokenizer + shunting-yard + RPN evaluator. No `eval()` or similar mechanism ever touches user input, so code injection is impossible by construction. Division/modulo by zero, mismatched parentheses, malformed numbers, non-finite results (INF/NAN), and function domain violations all cause a graceful non-match, letting the caller fall back to the normal chat path.
     *
     * The resulting value is returned as an `int` only when it is finite, within PHP integer bounds (`abs($result) <= PHP_INT_MAX`), and a whole number that round-trips safely through `(int)`. Otherwise it is kept as a `float` to avoid integer overflow or wraparound on large values.
     *
     * @param string $message The raw user message text to test and optionally evaluate
     * @return array{matched: bool, value?: int|float} Associative array with `matched` set to `true` and `value` holding the computed result when the message is a valid pure expression; `matched` set to `false` otherwise (no `value` key)
     */
    protected function tryEvaluateArithmetic(string $message): array {
        try {
            $expr = strtolower(trim($message));
            if ($expr == '') { return ['matched' => false]; }
            // Search for `= ?` ending
            if (!preg_match('/=\s*\??$/', $expr)) { return ['matched' => false]; }
            $expr = trim(preg_replace('/=\s*\??$/', '', $expr));
            if ($expr === '') { return ['matched' => false]; }
            // Defense-in-depth whitelist: digits, letters (for function names), whitespace, dot, arithmetic operators, parentheses, and comma (function argument separator).
            // Quotes, semicolons, backticks, dollar signs, and braces can never reach the evaluator.
            if (!preg_match('/^[0-9a-z\s\.\+\-\*\/\%\(\)\^\,]+$/', $expr)) { return ['matched' => false]; }
            if (!preg_match('/[0-9]/', $expr)) { return ['matched' => false]; }
            // A valid expression needs either a binary operator or a function call (name followed by '(').
            // Bare numbers such as `5` or `(5)` are intentionally rejected so they fall back to chat.
            if ((!preg_match('/[0-9\.\)]\s*[\+\-\*\/\%\^]/', $expr)) && (!preg_match('/[a-z]+\s*\(/', $expr))) { return ['matched' => false]; }
            $tokens = $this->tokenizeArithmetic($expr);
            if (!isset($tokens)) { return ['matched' => false]; }
            $rpn = $this->toReversePolish($tokens);
            if (!isset($rpn)) { return ['matched' => false]; }
            $result = $this->evaluateReversePolish($rpn);
            if (!isset($result)) { return ['matched' => false]; }
            if (!is_finite($result)) { return ['matched' => false]; }
            // Only cast to int when safely within PHP integer bounds and a whole number that round-trips.
            if (abs($result) <= PHP_INT_MAX) {
                if (floor($result) === $result && ((float)((int) $result)) === $result) {
                    $result = (int) $result;
                }
            }
            return ['matched' => true, 'value' => $result];
        } catch (\Throwable $e) {
            return ['matched' => false];
        }
    }

    /**
     * Tokenize a whitelisted arithmetic expression into numbers, operators, parentheses, function calls, and commas.
     *
     * Whitespace is stripped first. Numbers may contain at most one decimal dot. The `+` and `-` operators are treated as unary when they appear at the start of the expression, immediately after `(`, or immediately after another operator; otherwise they are binary. A letter sequence followed by `(` is tokenized as a `function` token (the name is lowercased and validated against the whitelist) plus a `lparen`. A `,` is tokenized as a `comma` token, legal only after `num` or `rparen` inside a function argument list. Any character outside the whitelisted set, or a malformed number such as `..` or a lone `.`, causes a `null` return so the caller treats the expression as non-arithmetic.
     *
     * @param string $expr The trimmed, whitelist-validated arithmetic expression string
     * @return array<int,array{type:string,value:mixed}>|null Token stream where each entry has a `type` of `num`, `op`, `unary-op`, `function`, `comma`, `lparen`, or `rparen`, plus a `value` for `num`, `op`, `unary-op`, and `function`; `null` when the expression cannot be tokenized safely
     */
    protected function tokenizeArithmetic(string $expr): ?array {
        $expr = preg_replace('/\s+/', '', $expr);
        $len = strlen($expr);
        $tokens = [];
        $i = 0;
        $prevType = null; // null | 'num' | 'op' | 'unary-op' | 'function' | 'comma' | 'lparen' | 'rparen'
        $parens = [];
        while ($i < $len) {
            $ch = $expr[$i];
            if (($ch >= '0' && $ch <= '9') || $ch == '.') {
                $num = '';
                $dotSeen = false;
                while ($i < $len && (($expr[$i] >= '0' && $expr[$i] <= '9') || $expr[$i] == '.')) {
                    if ($expr[$i] == '.') {
                        if ($dotSeen) { return null; }
                        $dotSeen = true;
                    }
                    $num .= $expr[$i];
                    ++$i;
                }
                if ($num == '' || $num == '.') { return null; }
                $tokens[] = ['type' => 'num', 'value' => (float) $num];
                $prevType = 'num';
                continue;
            }
            if (in_array($ch, ['+', '-', '*', '/', '%', '^'], true)) {
                // Unary + / - when at start, after '(', or after another operator.
                $isUnary = (in_array($ch, ['+', '-'], true) && ((!isset($prevType)) || in_array($prevType, ['lparen', 'comma', 'op', 'unary-op'], true)));
                if ($isUnary) {
                    $tokens[] = ['type' => 'unary-op', 'value' => $ch];
                    $prevType = 'unary-op';
                } else {
                    if (!in_array($prevType, ['num', 'rparen'], true)) { return null; }
                    $tokens[] = ['type' => 'op', 'value' => $ch];
                    $prevType = 'op';
                }
                ++$i;
                continue;
            }
            if ($ch == '(') {
                if (in_array($prevType, ['num', 'rparen'], true)) { return null; }
                $tokens[] = ['type' => 'lparen'];
                $prevType = 'lparen';
                $parens[] = 0;
                ++$i;
                continue;
            }
            if ($ch == ')') {
                if (in_array($prevType, ['lparen', 'unary-op', 'op', 'comma'], true)) { return null; }
                if (empty($parens) || array_pop($parens) !== 0) { return null; }
                $tokens[] = ['type' => 'rparen'];
                $prevType = 'rparen';
                ++$i;
                continue;
            }
            if ($ch == ',') {
                // Comma is only legal inside a function argument list, after a number or ')'.
                if (!in_array($prevType, ['num', 'rparen'], true)) { return null; }
                if (empty($parens) || end($parens) === 0) { return null; }
                --$parens[count($parens) - 1];
                $tokens[] = ['type' => 'comma'];
                $prevType = 'comma';
                ++$i;
                continue;
            }
            if (ctype_alpha($ch)) {
                // Function call: consume the full identifier (letters/digits/underscore).
                $name = '';
                while ($i < $len && (ctype_alnum($expr[$i]) || $expr[$i] == '_')) {
                    $name .= $expr[$i];
                    ++$i;
                }
                // Whitespace already stripped; '(' must immediately follow the name.
                if ($i >= $len || $expr[$i] != '(') { return null; }
                $funcName = trim($name);
                $arithmeticFunctions = $this->getArithmeticFunctions();
                if (empty($arithmeticFunctions)) { return null; }
                if (!isset($arithmeticFunctions[$funcName])) { return null; }
                // A function token is legal at start, after '(', or after an operator; illegal directly after a number or ')' (missing explicit multiplication).
                if (in_array($prevType, ['num', 'rparen'], true)) { return null; }
                $tokens[] = ['type' => 'function', 'value' => $funcName];
                $prevType = 'function';
                // Consume the '(' as a lparen.
                $tokens[] = ['type' => 'lparen'];
                $prevType = 'lparen';
                $parens[] = $arithmeticFunctions[$funcName] - 1;
                ++$i;
                continue;
            }
            return null;
        }
        if (in_array($prevType, ['op', 'unary-op'], true)) { return null; }
        return $tokens;
    }

    /**
     * Convert a token stream to Reverse Polish Notation (postfix) via the shunting-yard algorithm.
     *
     * Operators are reordered according to precedence (`^` highest, then `unary +/-`, then `* / %`, then `+ -`), with `^` and unary operators treated as right-associative and all binary operators left-associative. Parentheses are honored and removed from the output. Mismatched or unbalanced parentheses cause a `null` return so the caller treats the expression as non-arithmetic.
     *
     * @param array<int,array{type:string,value:mixed}> $tokens Token stream produced by {@see tokenizeArithmetic()}
     * @return array<int,array{type:string,value:mixed}>|null RPN token stream, or `null` when the parentheses are mismatched/unbalanced
     */
    protected function toReversePolish(array $tokens): ?array {
        $precedence = ['+' => 2, '-' => 2, '*' => 3, '/' => 3, '%' => 3, 'unary' => 4, '^' => 5];
        $rightAssoc = ['^' => true, 'unary' => true];
        $output = [];
        $stack = [];
        foreach ($tokens as $token) {
            if ($token['type'] == 'num') {
                $output[] = $token;
                continue;
            }
            if ($token['type'] == 'unary-op') {
                $stack[] = $token;
                continue;
            }
            if ($token['type'] == 'function') {
                // Function markers sit on the stack until their closing ')' pops them to output.
                $stack[] = $token;
                continue;
            }
            if ($token['type'] == 'comma') {
                // Pop operators until the matching '('; do not discard the '(' itself.
                $found = false;
                while (!empty($stack)) {
                    $top = array_pop($stack);
                    if ($top['type'] == 'lparen') {
                        $found = true;
                        $stack[] = $top; // put the '(' back
                        break;
                    }
                    $output[] = $top;
                }
                if (!$found) { return null; }
                continue;
            }
            if ($token['type'] == 'op') {
                $op1 = $token['value'];
                while (!empty($stack)) {
                    $top = end($stack);
                    if (!in_array((string) ($top['type'] ?? ''), ['op', 'unary-op'])) { break; }
                    $topPrec = ($top['type'] == 'unary-op') ? $precedence['unary'] : $precedence[$top['value']];
                    $op1Prec = $precedence[$op1];
                    $shouldPop = isset($rightAssoc[$op1]) ? ($op1Prec < $topPrec) : ($op1Prec <= $topPrec);
                    if (!$shouldPop) { break; }
                    array_pop($stack);
                    $output[] = $top;
                }
                $stack[] = $token;
                continue;
            }
            if ($token['type'] == 'lparen') {
                $stack[] = $token;
                continue;
            }
            if ($token['type'] != 'rparen') { continue; }
            $found = false;
            while (!empty($stack)) {
                $top = array_pop($stack);
                if ($top['type'] == 'lparen') {
                    $found = true;
                    break;
                }
                $output[] = $top;
            }
            if (!$found) { return null; }
            // After discarding the matching '(', pop the function marker (if any) to output.
            if (empty($stack)) { continue; }
            $top = end($stack);
            if ($top['type'] != 'function') { continue; }
            array_pop($stack);
            $output[] = $top;
        }
        while (!empty($stack)) {
            $top = array_pop($stack);
            if ($top['type'] == 'lparen') { return null; }
            if ($top['type'] == 'rparen') { return null; }
            if ($top['type'] == 'function') { return null; }
            $output[] = $top;
        }
        return $output;
    }

    /**
     * Evaluate a Reverse Polish Notation token stream and return the numeric result.
     *
     * Binary operators pop two operands from the stack and push the result back. Unary operators (`+`, `-`) pop a single operand and push the result back (negation for `-`, identity for `+`). Function tokens pop `arity` operands (last-popped = first argument) and delegate to {@see applyArithmeticFunction()}. Division and modulo explicitly guard against division-by-zero. Exponentiation uses PHP's `pow()`. Trigonometric functions (`sin`, `cos`, `tg`, `ctg`) expect degrees and use `deg2rad()` internally; near-asymptote and near-zero results are snapped to clean values via {@see snapTrig()}, and domain violations (e.g. `tg(90)`, `ctg(0)`) return `null`. If the stack ever has insufficient operands when an operator is encountered, or if more than one value remains on the stack at the end, `null` is returned so the caller falls back to the normal chat path. Results that are not finite (INF/NAN) are rejected by the caller.
     *
     * @param array<int,array{type:string,value:mixed}> $rpn RPN token stream produced by {@see toReversePolish()}
     * @return float|null The computed floating-point result, or `null` on division/modulo by zero, insufficient operands, or leftover stack values
     */
    protected function evaluateReversePolish(array $rpn): ?float {
        $stack = [];
        foreach ($rpn as $token) {
            if ($token['type'] == 'num') {
                $stack[] = $token['value'];
                continue;
            }
            if ($token['type'] == 'unary-op') {
                if (count($stack) < 1) { return null; }
                $a = array_pop($stack);
                $stack[] = ($token['value'] === '-') ? -$a : $a;
                continue;
            }
            if ($token['type'] == 'function') {
                $arity = $this->getFunctionArity($token['value']);
                if (!isset($arity)) { return null; }
                if (count($stack) < $arity) { return null; }
                $args = [];
                for ($k = 0; $k < $arity; ++$k) {
                    $args[] = array_pop($stack);
                }
                $args = array_reverse($args); // first argument at index 0
                $result = $this->applyArithmeticFunction($token['value'], $args);
                if (!isset($result)) { return null; }
                $stack[] = $result;
                continue;
            }
            if ($token['type'] != 'op') { continue; }
            if (count($stack) < 2) { return null; }
            $b = array_pop($stack);
            $a = array_pop($stack);
            switch ($token['value']) {
                case '+': $stack[] = $a + $b; break;
                case '-': $stack[] = $a - $b; break;
                case '*': $stack[] = $a * $b; break;
                case '/':
                {
                    if ($b == 0.0) { return null; }
                    $stack[] = $a / $b;
                    break;
                }
                case '%':
                {
                    if ($b == 0.0) { return null; }
                    $stack[] = fmod($a, $b);
                    break;
                }
                case '^':
                {
                    if ($a == 0.0 && $b < 0) { return null; }
                    $stack[] = pow($a, $b);
                    break;
                }
            }
        }
        if (count($stack) != 1) { return null; }
        return $stack[0];
    }

    /**
     * Returns the whitelisted arithmetic functions and their arities.
     *
     * This is the single source of truth for which function names are accepted. Unknown names (e.g. `system`, `exec`, `phpinfo`) are rejected by the tokenizer and never reach the evaluator, so no code-injection surface exists.
     *
     * @return array<string,int> Lower-cased function name -> argument count
     */
    protected function getArithmeticFunctions(): array {
        return [
            'sqrt' => 1,
            'sin'  => 1,
            'cos'  => 1,
            'tg'   => 1,
            'ctg'  => 1,
            'lg'   => 1,
            'ln'   => 1,
            'log'  => 2,
        ];
    }

    /**
     * Return the arity of a whitelisted function or null when the name is unknown
     *
     * @param string $name Lower-cased function name
     * @return int|null Argument count, or null when the function is not whitelisted
     */
    protected function getFunctionArity(string $name): ?int {
        $nameFixed = trim($name);
        if (empty($nameFixed)) { return null; }
        $functions = $this->getArithmeticFunctions();
        return $functions[$nameFixed] ?? null;
    }

    /**
     * Snap a trigonometric result to clean values to counter floating-point noise.
     *
     * Values within 1e-10 of zero are returned as exactly 0.0 (covers cos(90) ≈ 6e-17). All other values are rounded to 10 decimal places (covers sin(30) ≈ 0.4999...94).
     *
     * @param float $value Raw trigonometric result
     * @return float Snapped value
     */
    protected function snapTrig(float $value): float {
        if (abs($value) < 1.0e-10) { return 0.0; }
        return round($value, 10);
    }

    /**
     * Apply a whitelisted arithmetic function with explicit domain validation.
     *
     * Every domain violation (negative square root, non-positive logarithm, tangent at an asymptote, cotangent at a multiple of 180, invalid log base) returns `null` so the caller treats the expression as a non-match and falls back to the normal chat path. PHP math warnings are avoided by construction because invalid arguments never reach `sqrt`, `log`, `log10`, or `tan`.
     *
     * Trigonometric functions (`sin`, `cos`, `tg`, `ctg`) expect their argument in degrees and use `deg2rad()` internally. Floating-point noise is countered by {@see snapTrig()}: results within 1e-10 of zero are snapped to exactly 0.0 (e.g. `cos(90)` → 0.0), and all results are rounded to 10 decimal places (e.g. `sin(30)` → 0.5). Near-asymptote detection uses thresholds: `tg()` returns `null` when |tan| > 1e10 (covers 90 + k×180), and `ctg()` returns `null` when |sin| < 1e-10 (covers 0 + k×180). Angles extremely close to these boundaries (within ~1e-10 radians) are intentionally treated as domain violations.
     *
     * @param string $name Lower-cased, whitelisted function name
     * @param array<float> $args Function arguments (already validated for count)
     * @return float|null The computed finite result, or null on domain violation or non-finite result
     */
    protected function applyArithmeticFunction(string $name, array $args): ?float {
        $nameFixed = trim($name);
        switch ($nameFixed) {
            case 'sqrt':
            {
                $x = $args[0];
                if ($x < 0.0) { return null; }
                $result = sqrt($x);
                break;
            }
            case 'sin': $result = $this->snapTrig(sin(deg2rad($args[0]))); break;
            case 'cos': $result = $this->snapTrig(cos(deg2rad($args[0]))); break;
            case 'tg':
            {
                $tan = tan(deg2rad($args[0]));
                if (abs($tan) > 1.0e10) { return null; } // near asymptote (90 + k*180)
                $result = $this->snapTrig($tan);
                break;
            }
            case 'ctg':
            {
                $x = deg2rad($args[0]);
                $sin = sin($x);
                $cos = cos($x);
                if (abs($sin) < 1.0e-10) { return null; } // sin is 0 (0, 180, ...)
                $result = $this->snapTrig($cos / $sin);
                break;
            }
            case 'lg':
            {
                $x = $args[0];
                if ($x <= 0.0) { return null; }
                $result = log10($x);
                break;
            }
            case 'ln':
            {
                $x = $args[0];
                if ($x <= 0.0) { return null; }
                $result = log($x);
                break;
            }
            case 'log':
            {
                $x = $args[0];
                $base = $args[1];
                if ($x <= 0.0 || $base <= 0.0 || $base == 1.0) { return null; }
                $result = log($x, $base);
                break;
            }
            default: return null;
        }
        if (!is_finite($result)) { return null; }
        return $result;
    }

    // =========================================================================
    // AUTOCOMPLETE SUGGESTIONS
    // =========================================================================

    /**
     * Handle the `autocomplete` API action.
     *
     * Returns the known `behavior` `user_prompt` texts whose content contains every word of the request that is at least `min_autocomplete_length` characters long so the browser can offer them as suggestions for the message textarea.
     *
     * This is deliberately pure SQL pattern matching on `user_prompt` only:
     *
     * - No embedding column is read, so suggestions work before `app:generate-embeddings` has ever been run.
     * - The embedding engine does not have to be enabled at all; the `embedding_enabled` flag is never consulted.
     * - The `embedding` column holds vectors thousands of characters long, so keeping it out of the query avoids reading those blobs from disk for every scanned row.
     * - Only `user_prompt` is selected and returned.
     *
     * Records are still scoped to the active personality (`personality_id` match or a behavior shared by all personalities), so the popup cannot offer prompts that belong to a different persona.
     *
     * Matching uses one case-insensitive `LIKE` predicate per search term:
     *
     * ```sql
     * LOWER(TRIM(behavior.user_prompt)) LIKE :autocomplete_term_0 ESCAPE '\' AND ...
     * ```
     *
     * No `ORDER BY` is emitted: without a sort key SQLite can stop scanning as soon as `max_popup_items` rows matched instead of buffering every match through a temporary sorter first, and a full scan of this rowid table already yields rows in ascending `id` order, so the result stays deterministic.
     *
     * The query is built with the Doctrine DBAL query builder; every user supplied value is bound as a named parameter, so no input can reach the SQL text.
     *
     * Expected request body: `{"action": "autocomplete", "text": "<raw textarea content>"}`.
     *
     * Success response: `{"success": true, "items": ["<user_prompt>", ...]}` where `items` is empty whenever no word qualifies yet or nothing matches.
     *
     * @param array $data Decoded request body
     * @param array $llmConfig LLM configuration from {@see ConfigService}
     * @param array $persona Persona configuration from {@see ConfigService}
     * @return JsonResponse
     */
    protected function autocomplete(array $data, array $llmConfig, array $persona): JsonResponse {
        // A missing or non-string text field is treated as "nothing typed yet" instead of an error: the popup simply stays hidden.
        $rawInputText = $data['text'] ?? '';
        $text = is_string($rawInputText) ? trim(preg_replace('/\s+/u', ' ', $rawInputText)) : '';
        if ($text == '') { return $this->json(['success' => true, 'items' => []]); }
        if (mb_strlen($text, 'UTF-8') > self::MAX_AUTOCOMPLETE_INPUT_LENGTH) {
            return $this->json([
                'error'   => 'INVALID_INPUT_LENGTH',
                'message' => 'The autocomplete request text exceeds the maximum accepted length of ' . self::MAX_AUTOCOMPLETE_INPUT_LENGTH . ' characters.'
            ], Response::HTTP_BAD_REQUEST);
        }
        try {
            $items = $this->buildAutocompleteResult($text, $llmConfig, $persona);
        } catch (\Doctrine\DBAL\Exception $exception) {
            return $this->json([
                'error'   => 'AUTOCOMPLETE_QUERY_FAILED',
                'message' => 'The autocomplete lookup failed because the behavior database query could not be executed: ' . $exception->getMessage()
            ], Response::HTTP_INTERNAL_SERVER_ERROR);
        } catch (\RuntimeException $exception) {
            return $this->json([
                'error'   => 'AUTOCOMPLETE_DB_UNAVAILABLE',
                'message' => 'The autocomplete lookup is unavailable because the personality database cannot be opened: ' . $exception->getMessage()
            ], Response::HTTP_SERVICE_UNAVAILABLE);
        }
        return $this->json([
            'success' => true,
            'items'   => $items
        ]);
    }

    /**
     * Split the raw textarea content into the search terms of the autocomplete query.
     *
     * Every whitespace-separated word whose UTF-8 length is at least `$minAutocompleteLength` becomes one search term. Terms are trimmed, lower-cased (Unicode-aware) and de-duplicated, because `LOWER(TRIM(user_prompt)) LIKE ?` is compared against an already lower-cased column expression.
     *
     * At most {@see MAX_AUTOCOMPLETE_SEARCH_TERMS} terms are returned; when the input contains more the most recently typed ones are kept, which bounds the number of AND-ed `LIKE` predicates on very long messages.
     *
     * @param string $text Raw textarea content
     * @param int $minAutocompleteLength Minimum word length in characters
     * @return array<int,string> Lower-cased, de-duplicated search terms
     */
    protected function buildAutocompleteSearchTerms(string $text, int $minAutocompleteLength): array {
        $normalizedText = trim($text);
        if ($normalizedText == '') { return []; }
        // The /u modifier makes \s match Unicode whitespace; it can only fail on invalid UTF-8 input, in which case the ASCII splitter keeps the feature working on a best-effort basis instead of failing the whole request.
        $candidates = preg_split('/\s+/u', $normalizedText);
        if ($candidates === false) {
            $candidates = preg_split('/\s+/', $normalizedText);
            if ($candidates === false) { return []; }
        }
        $searchTerms = [];
        $seenTerms   = [];
        foreach ($candidates as $candidate) {
            $word = trim((string) $candidate);
            if ($word == '') { continue; }
            if (mb_strlen($word, 'UTF-8') < $minAutocompleteLength) { continue; }
            $normalizedWord = mb_strtolower($word, 'UTF-8');
            if (isset($seenTerms[$normalizedWord])) { continue; }
            $seenTerms[$normalizedWord] = true;
            $searchTerms[] = $normalizedWord;
        }
        if (count($searchTerms) > self::MAX_AUTOCOMPLETE_SEARCH_TERMS) {
            $searchTerms = array_slice($searchTerms, -1 * self::MAX_AUTOCOMPLETE_SEARCH_TERMS);
        }
        return $searchTerms;
    }

    /**
     * Convert the raw `behavior` rows into the JSON payload consumed by the popup.
     *
     * Only the `user_prompt` is returned - this is the text that fills the textarea.
     *
     * @param array<int,array<string,mixed>> $rows Rows returned by the autocomplete query
     * @return array<int,string> Array of prompt strings
     */
    protected function formatAutocompleteItems(array $rows): array {
        if (empty($rows)) { return []; }
        $items = [];
        foreach ($rows as $row) {
            if (!is_array($row)) { continue; }
            $prompt = trim((string) ($row['user_prompt'] ?? ''));
            if ($prompt == '') { continue; }
            $items[] = $prompt;
        }
        return $items;
    }

    /**
     * Build all autocomplete suggestions as a plain PHP array.
     *
     * Returns the known `behavior` `user_prompt` texts whose content contains every word of `$text` that is at least `min_autocomplete_length` characters long.
     *
     * This is deliberately pure SQL pattern matching on `user_prompt` only:
     *
     * - No embedding column is read, so suggestions work before `app:generate-embeddings` has ever been run.
     * - The embedding engine does not have to be enabled at all; the `embedding_enabled` flag is never consulted.
     * - The `embedding` column holds vectors thousands of characters long, so keeping it out of the query avoids reading those blobs from disk for every scanned row.
     * - Only `user_prompt` is selected and returned.
     *
     * Records are still scoped to the active personality (`personality_id` match or a behavior shared by all personalities), so the popup cannot offer prompts that belong to a different persona.
     *
     * Matching uses one case-insensitive `LIKE` predicate per search term:
     *
     * ```sql
     * LOWER(TRIM(behavior.user_prompt)) LIKE :autocomplete_term_0 ESCAPE '\' AND ...
     * ```
     *
     * No `ORDER BY` is emitted: without a sort key SQLite can stop scanning as soon as `max_popup_items` rows matched instead of buffering every match through a temporary sorter first, and a full scan of this rowid table already yields rows in ascending `id` order, so the result stays deterministic.
     *
     * The query is built with the Doctrine DBAL query builder; every user supplied value is bound as a named parameter, so no input can reach the SQL text.
     *
     * Exceptions thrown by the database layer (\Doctrine\DBAL\Exception, \RuntimeException) are NOT caught here; callers are responsible for handling them according to their own context.
     *
     * @param string $text Raw textarea content / user message to match against
     * @param array $llmConfig LLM configuration from {@see ConfigService}
     * @param array $persona Persona configuration from {@see ConfigService}
     * @return array<int,string> Array of matching prompt strings (empty when nothing qualifies or nothing matches)
     */
    protected function buildAutocompleteResult(string $text, array $llmConfig, array $persona): array {
        // Check input text
        $textFixed = trim($text);
        if ($textFixed == '') { return []; }
        // Check config
        $autocompleteConfig = $this->configService->getAutocompleteConfig();
        $maxPopupItems = max(intval(trim($autocompleteConfig['max_popup_items'] ?? 3)), 1);
        $minAutocompleteLength = max(intval(trim($autocompleteConfig['min_autocomplete_length'] ?? 3)), 1);
        $personalityId = intval($persona['personality_id'] ?? 0);
        if (empty($personalityId)) {
            // Without an active personality there is no behavior list to suggest from
            return [];
        }
        // Build search terms
        $searchTerms = $this->buildAutocompleteSearchTerms($textFixed, $minAutocompleteLength);
        if (empty($searchTerms)) {
            // Not a single word is long enough yet - do not query at all
            return [];
        }
        $queryBuilder = $this->databaseConnection->getPersonalityConnection()->createQueryBuilder();
        $queryBuilder
            ->select('user_prompt')
            ->from('behavior')
            ->where('(personality_id = :personality_id OR all_personalities != 0)')
            ->setParameter('personality_id', $personalityId, ParameterType::INTEGER)
            ->setMaxResults($maxPopupItems);
        $expressionBuilder = $queryBuilder->expr();
        $normalizedPrompt = 'LOWER(TRIM(user_prompt))';
        $likeEscapeLiteral = $this->databaseConnection->getLikeEscapeLiteral();
        foreach ($searchTerms as $termIndex => $searchTerm) {
            $placeholder = $queryBuilder->createNamedParameter(
                '%' . $this->databaseConnection->escapeLikeWildcards($searchTerm) . '%',
                ParameterType::STRING,
                ":autocomplete_term_{$termIndex}"
            );
            $queryBuilder->andWhere($expressionBuilder->like($normalizedPrompt, $placeholder, $likeEscapeLiteral));
        }
        $rows = $queryBuilder->executeQuery()->fetchAllAssociative();
        return $this->formatAutocompleteItems($rows);
    }

    /**
     * Build an autocomplete-based fallback reply for when the LLM cannot respond.
     *
     * Normalizes the user message, builds autocomplete suggestions via {@see buildAutocompleteResult}, and returns a JsonResponse suggesting matching behavior prompts when the list is non-empty or the original "be more specific" message when the list is empty.
     *
     * Exceptions from the database layer are swallowed: a failure here degrades gracefully to the original fallback message so the chat reply is never broken by a DB issue.
     *
     * @param string $userMessage The incoming user message text
     * @param array $llmConfig LLM configuration from {@see ConfigService}
     * @param array $persona Persona configuration from {@see ConfigService}
     * @return JsonResponse Either "Do you mean one of these?..." with a bulleted suggestion list or "Can you, please, be more specific?" when no suggestions match
     */
    protected function buildAutocompleteFallbackReply(string $userMessage, array $llmConfig, array $persona): JsonResponse {
        $fallbackMessageWithSuggestions = "I'm sorry, I don't understand. Do you mean one of these?";
        $fallbackMessageNoSuggestions = "I'm sorry, I don't understand. Can you, please, be more specific?";
        $fallbackMessageConfig = trim((string) ($persona['fallback_message'] ?? ''));
        if (!empty($fallbackMessageConfig)) {
            $configParts = explode(';', $fallbackMessageConfig);
            foreach ($configParts as $part) {
                $part = trim($part);
                if ($part == '') { continue; }
                $pair = explode('=', $part, 2);
                if (count($pair) != 2) { continue; }
                $key = strtoupper(trim($pair[0]));
                $value = trim($pair[1]);
                if ($value == '') { continue; }
                switch($key) {
                    case 'FALLBACK_WITH_SUGGESTIONS': $fallbackMessageWithSuggestions = $value; break;
                    case 'FALLBACK_NO_SUGGESTIONS': $fallbackMessageNoSuggestions = $value; break;
                }
            }
            $string_replacements = $this->getStringReplacements($persona);
            if (!empty($string_replacements)) {
                foreach($string_replacements as $variable => $replacement) {
                    $fallbackMessageWithSuggestions = trim(str_replace($variable, $replacement, $fallbackMessageWithSuggestions));
                    $fallbackMessageNoSuggestions = trim(str_replace($variable, $replacement, $fallbackMessageNoSuggestions));
                }
            }
        }
        $normalizedMessage = trim(preg_replace('/\s+/u', ' ', $userMessage));
        if ($normalizedMessage == '') { return $this->json(['reply' => $fallbackMessageNoSuggestions]); }
        if (mb_strlen($normalizedMessage, 'UTF-8') > self::MAX_AUTOCOMPLETE_INPUT_LENGTH) {
            return $this->json(['reply' => $fallbackMessageNoSuggestions]);
        }
        $suggestions = [];
        try {
            $suggestions = $this->buildAutocompleteResult($normalizedMessage, $llmConfig, $persona);
        } catch (\Throwable $e) {
            $suggestions = [];
        }
        if (empty($suggestions)) { return $this->json(['reply' => $fallbackMessageNoSuggestions]); }
        $suggestionList = '';
        foreach ($suggestions as $currentSuggestion) {
            $suggestionList .= (PHP_EOL . '{{PROMPT_SUGGESTION:' . $currentSuggestion . '}}');
        }
        return $this->json([
            'reply' => "{$fallbackMessageWithSuggestions}{$suggestionList}"
        ]);
    }

    // =========================================================================
    // BEHAVIOR MATCHING
    // =========================================================================

    /**
     * Attempt to match the user message against known personality behaviors.
     *
     * First tries a fast, case-insensitive exact match on `user_prompt`. If no exact match is found, falls back to cosine similarity on pre-computed embedding vectors (requires embedding service).
     *
     * Returns `null` if matching is not applicable, the DB does not exist, or no match exceeds the configured similarity threshold.
     *
     * @param string $userMessage The incoming user message text
     * @param SessionInterface $session Symfony session
     * @param array<string,mixed> $llmConfig LLM configuration from {@see ConfigService}
     * @param array<string,mixed> $persona Persona configuration from {@see ConfigService}
     * @param bool $embeddingEnabled Whether embedding service is available for similarity matching
     * @return array<string,mixed>|null The best match response or null
     */
    protected function tryBehaviorMatching(string $userMessage, SessionInterface $session, array $llmConfig, array $persona, bool $embeddingEnabled = true): ?array {
        try {
            $db = $this->databaseConnection->getPersonalityConnection();
            $personalityId = intval($persona['personality_id'] ?? 0);
            if (empty($personalityId)) { return null; }
            // FAST PATH: case-insensitive exact match on user_prompt
            // A normalized, trimmed comparison avoids the embedding/LLM round-trip when the user typed a known prompt verbatim. This is orders of magnitude faster and returns the identical response payload.
            $normalizedMessage = trim(preg_replace('/\s+/u', ' ', $userMessage));
            $exactMatch = $db->createQueryBuilder()
                ->select('id', 'response_action', 'response_message')
                ->from('behavior')
                ->where('(personality_id = :pid OR all_personalities != 0) AND LOWER(TRIM(user_prompt)) = LOWER(TRIM(:msg))')
                ->setParameter('pid', $personalityId, ParameterType::INTEGER)
                ->setParameter('msg', $normalizedMessage, ParameterType::STRING)
                ->setMaxResults(1)
                ->executeQuery()
                ->fetchAssociative();
            if ($exactMatch) { return $this->buildBehaviorMatchResult($exactMatch, $persona, $session, 1.0, $normalizedMessage, $llmConfig, $db); }
            // SLOW PATH: cosine similarity on embeddings (requires embedding service)
            if (!$embeddingEnabled) { return null; }
            $embeddingHost = '127.0.0.1';
            $embeddingPort = intval($llmConfig['proxy_port'] ?? 5123);
            $embeddingEndpoint = trim($llmConfig['embedding_endpoint'] ?? '/v1/embeddings');
            $embeddingUrl = sprintf(
                'http://%s:%d%s',
                $embeddingHost,
                $embeddingPort,
                $embeddingEndpoint
            );
            $requestTimeout = max(intval(trim($llmConfig['request_timeout'] ?? self::DEFAULT_REQUEST_TIMEOUT)), 1);
            $client = HttpClient::create(['timeout' => $requestTimeout, 'max_duration' => $requestTimeout]);
            $response = $client->request('POST', $embeddingUrl, ['json' => ['input' => $normalizedMessage]]);
            if ($response->getStatusCode() !== 200) { return null; }
            $decoded = $response->toArray();
            $userVector = $decoded['data'][0]['embedding'] ?? $decoded['embedding'] ?? null;
            if (!is_array($userVector)) { return null; }
            if (count($userVector) < 8) { return null; }
            // Similarity search
            $threshold = floatval($persona['behavior_similarity_threshold'] ?? 80) / 100;
            $stmt = $db->createQueryBuilder()
                ->select('id', 'similarity_threshold', 'embedding')
                ->from('behavior')
                ->where('(personality_id = :pid OR all_personalities != 0) AND embedding IS NOT NULL AND LENGTH(embedding) >= 4')
                ->setParameter('pid', $personalityId, ParameterType::INTEGER)
                ->executeQuery();
            $userNorm = 0.0;
            foreach ($userVector as $v) {
                $userNorm += $v * $v;
            }
            $userNorm = sqrt($userNorm);
            $bestScore = -1.0;
            $behaviorId = null;
            $bestThreshold = $threshold;
            while ($row = $stmt->fetchAssociative()) {
                $storedVector = json_decode($row['embedding'], true);
                if (!is_array($storedVector)) { continue; }
                if (count($storedVector) < 8) { continue; }
                $dot = 0.0;
                $normB = 0.0;
                $count = min(count($userVector), count($storedVector));
                for ($i = 0; $i < $count; $i++) {
                    $dot += ($userVector[$i] * $storedVector[$i]);
                    $normB += ($storedVector[$i] * $storedVector[$i]);
                }
                if ($normB <= 1e-12) { continue; }
                $denom = $userNorm * sqrt($normB);
                $similarity = ($denom > 1e-8) ? ($dot / $denom) : 0.0;
                $rowThreshold = floatval($row['similarity_threshold'] ?? $threshold);
                if ($similarity > $bestScore) {
                    $bestScore = $similarity;
                    $behaviorId = intval($row['id']);
                    $bestThreshold = ($rowThreshold > 0) ? $rowThreshold : $threshold;
                }
            }
            if (!$behaviorId || $bestScore < $bestThreshold) { return null; }
            // Fetch the matched behavior entry
            $match = $db->createQueryBuilder()
                ->select('id', 'user_prompt', 'response_action', 'response_message')
                ->from('behavior')
                ->where('id = :id')
                ->setParameter('id', $behaviorId, ParameterType::INTEGER)
                ->setMaxResults(1)
                ->executeQuery()
                ->fetchAssociative();
            if (!$match) { return null; }
            return $this->buildBehaviorMatchResult($match, $persona, $session, $bestScore, $normalizedMessage, $llmConfig, $db);
        } catch (\Throwable $e) {
            return null;
        }
    }

    /**
     * Build the standardized behavior match result payload.
     *
     * Centralizes response construction so both the fast exact-match path and the slower embedding-similarity path return identical payloads.
     *
     * @param array<string,mixed> $match       Behavior row with `id`, `response_action`, `response_message`
     * @param array<string,mixed> $persona     Persona configuration from {@see ConfigService}
     * @param SessionInterface    $session     Symfony session (for history updates)
     * @param float               $confidence  Match confidence (1.0 for exact, 0–1 for similarity)
     * @param string              $userMessage The original user message (for history)
     * @param array<string,mixed> $llmConfig  LLM configuration from {@see ConfigService}
     * @param Connection $db      Database connection to reuse
     * @return array<string,mixed> Standardized match result
     */
    protected function buildBehaviorMatchResult(array $match, array $persona, SessionInterface $session, float $confidence, string $userMessage, array $llmConfig, Connection $db): array {
        $responseAction = trim((string) ($match['response_action']  ?? ''));
        $responseMessage = trim((string) ($match['response_message'] ?? ''));
        $string_replacements = $this->getStringReplacements($persona);
        if (!empty($string_replacements)) {
            foreach ($string_replacements as $variable => $replacement) {
                if ($responseAction != '') { $responseAction = trim(str_replace($variable, $replacement, $responseAction)); }
                if ($responseMessage != '') { $responseMessage = trim(str_replace($variable, $replacement, $responseMessage)); }
            }
        }
        // Build the result payload
        $behaviorId = intval(trim($match['id'] ?? 0));
        $result = [
            'match_confidence' => round($confidence, 3),
            'behavior_id'      => $behaviorId,
        ];
        if ($responseAction != '') { $result['response_action'] = $responseAction; }
        $mediaAction = null;
        $mediaData = null;
        if (in_array($responseAction, ['#GET_IMAGE', '#LOOP_VIDEO'])) {
            $mediaAction = $responseAction;
            $mediaData = $this->getRandomMediaData($behaviorId, $session, $llmConfig, $db);
            if (!empty($mediaData)) { $result['media_data'] = $mediaData; }
        } elseif (in_array($responseAction, ['#GET_IMAGE_FROM_DIRECTORY', '#LOOP_VIDEO_FROM_DIRECTORY'])) {
            $mediaAction = $responseAction;
            $mediaData = $this->getRandomMediaData($behaviorId, $session, $llmConfig, $db);
            if (!empty($mediaData)) {
                $mediaData = $this->getRandomMediaFileFromDirectory($mediaData, $session, $llmConfig);
                if (!empty($mediaData)) { $result['media_data'] = $mediaData; }
            }
        }
        if ($responseMessage != '') { $result['reply'] = $responseMessage; }
        if (intval($persona['response_mode'] ?? 1) != 1) { return $result; }
        // Update session history (response mode 1 only) - add BOTH user and assistant messages
        $history = $session->get('conversation_history', []);
        if (empty($history)) { $history = []; }
        if (!is_array($history)) { $history = []; }
        $history[] = ['role' => 'user', 'content' => $userMessage];
        $newEntry = ['role' => 'assistant'];
        // Process media action and data if present
        if ((!empty($mediaAction)) && (!empty($mediaData))) {
            $newEntry['content'] = $responseMessage;
            $newEntry['media_action'] = $mediaAction;
            $newEntry['media_data'] = $mediaData;
            $history[] = $newEntry;
        } else {
            $historyEntry = $responseMessage;
            if ($responseAction != '') { $historyEntry = trim("*{$responseAction}* {$historyEntry}"); }
            if ($historyEntry != '') {
                $newEntry['content'] = $historyEntry;
                $history[] = $newEntry;
            }
        }
        $session->set('conversation_history', $history);
        return $result;
    }

    /**
     * Return the built-in placeholder replacement map.
     *
     * The returned associative array is used to replace dynamic template variables in behavior responses and actions before they are sent back to the client.
     *
     * Currently supported placeholders:
     *
     * | Placeholder             | Example value                    |
     * |-------------------------|----------------------------------|
     * | {{PERSONA_FULL_NAME}}   | Ashley                           |
     * | {{PERSONA_DESCRIPTION}} | A smart and helpful AI assistant |
     * | {{CURRENT_DATE}}        | 2026-06-25                       |
     * | {{CURRENT_TIME}}        | 14:35                            |
     * | {{CURRENT_TIMESTAMP}}   | 2026-06-25 14:35:42              |
     * | {{TIMEZONE}}            | Europe/Berlin                    |
     *
     * Values are generated at runtime using the server's current timezone and locale-independent PHP date formatting.
     *
     * @param array<string,mixed> $persona Persona configuration from {@see ConfigService}
     * @return array<string,string> Associative array where the key is the placeholder token and the value is its runtime replacement.
     */
    protected function getStringReplacements(array $persona): array
    {
        return [
            '{{PERSONA_FULL_NAME}}'     => trim((string) ($persona['chatbot_name'] ?? 'ChatBot')),
            '{{PERSONA_DESCRIPTION}}'   => trim((string) ($persona['description'] ?? '')),
            '{{CURRENT_DATE}}'          => date('Y-m-d'),
            '{{CURRENT_TIME}}'          => date('H:i'),
            '{{CURRENT_TIMESTAMP}}'     => date('Y-m-d H:i:s'),
            '{{TIMEZONE}}'              => date_default_timezone_get()
        ];
    }

    // =========================================================================
    // MEDIA RANDOMIZER
    // =========================================================================

    /**
     * Pick a random media record for the given behavior, ensuring no repeats until the track is exhausted, then reshuffle.
     *
     * @param int  $behaviorId   Behavior row to pull media for
     * @param SessionInterface $session   Symfony session (tracks used media in the current session)
     * @param array $llmConfig  LLM configuration from {@see ConfigService}
     * @param Connection $db  Database connection to reuse
     * @return string|null   Base-32 media identifier, or null if none available
     */
    protected function getRandomMediaData(int $behaviorId, SessionInterface $session, array $llmConfig, Connection $db): ?string {
        $maxMediaSession = intval($llmConfig['max_media_session'] ?? 255);
        if (empty($maxMediaSession)) { return null; }
        // Load ALL media records for this behavior (same as original PDO code)
        $mediaRecords = $db->createQueryBuilder()
            ->select('DISTINCT media.data AS data')
            ->from('media')
            ->innerJoin('media', 'behavior_media_xref', 'behavior_media_xref', 'behavior_media_xref.media_id = media.id')
            ->where('behavior_media_xref.behavior_id = :behavior_id')
            ->setParameter('behavior_id', $behaviorId, ParameterType::INTEGER)
            ->executeQuery()
            ->fetchAllAssociative();
        // Extract just the data column values
        $mediaRecords = array_column($mediaRecords, 'data');
        if (empty($mediaRecords)) { return null; }
        $used = $session->get('media_data_used', []);
        $available = array_values(array_diff($mediaRecords, $used));
        if (empty($available)) {
            $session->remove('media_data_used');
            return $this->getRandomMediaData($behaviorId, $session, $llmConfig, $db);
        }
        $mediaData = trim((string) $available[array_rand($available)]);
        if ($mediaData == '') { return null; }
        $used[] = $mediaData;
        if (count($used) > $maxMediaSession) {
            $used = array_slice($used, -1 * $maxMediaSession);
        }
        $session->set('media_data_used', $used);
        return $mediaData;
    }

    /**
     * Picks a random file from the specified directory, ensuring no repeats until all files are exhausted, then reshuffles.
     *
     * @param string          $mediaDirectory The root directory containing media files.
     * @param SessionInterface $session       Symfony session (tracks used files in the current session).
     * @param array           $llmConfig      Configuration array (e.g., max session tracking limits).
     * @return string|null                    Relative file path, or null if none available.
     */
    protected function getRandomMediaFileFromDirectory(string $mediaDirectory, SessionInterface $session, array $llmConfig): ?string {
        $maxMediaSession = intval($llmConfig['max_media_session'] ?? 255);
        if ($maxMediaSession <= 0) { return null; }
        // 1. Resolve and validate the base directory securely (prevents path traversal)
        $realBaseDir = trim((string) realpath($mediaDirectory));
        if (empty($realBaseDir)) { return null; }
        if (!is_dir($realBaseDir)) { return null; }
        $cleanMediaDir = trim(rtrim($mediaDirectory, '/\\'));
        if (empty($cleanMediaDir)) { return null; }
        // 2. Recursively scan the directory for valid files
        $files = [];
        try {
            $iterator = new RecursiveIteratorIterator(
                new RecursiveDirectoryIterator(
                    $realBaseDir,
                    FilesystemIterator::SKIP_DOTS | FilesystemIterator::FOLLOW_SYMLINKS
                ),
                RecursiveIteratorIterator::LEAVES_ONLY
            );
            if (empty($iterator)) { return null; }
            foreach ($iterator as $fileInfo) {
                if (!$fileInfo->isFile()) { continue; }
                if (!$fileInfo->isReadable()) { continue; }
                $filename = trim((string) $fileInfo->getFilename());
                if (empty($filename)) { continue; }
                // Skip hidden system files (e.g., .DS_Store, .thumbs)
                if (str_starts_with($filename, '.')) { continue; }
                // Skip placeholder files
                if (preg_match('/^index\.(htm|html|php)$/i', trim((string) basename($filename)))) { continue; }
                // Compute the relative file path from the base directory
                $fullPath = trim((string) $fileInfo->getRealPath());
                if (empty($fullPath)) { continue; }
                $relativePath = trim(ltrim(str_replace($realBaseDir, '', $fullPath), DIRECTORY_SEPARATOR));
                if (empty($relativePath)) { continue; }
                $files[] = "{$cleanMediaDir}/" . str_replace(DIRECTORY_SEPARATOR, '/', $relativePath);
            }
        } catch (\Exception $e) { return null; }
        if (empty($files)) { return null; }
        // 3. Create a unique session key based on the directory path to avoid session key collisions
        $sessionKey = 'media_files_used_' . md5($realBaseDir);
        $used = $session->get($sessionKey, []);
        // 4. Filter out files already used in this session
        $available = array_values(array_diff($files, $used));
        // 5. If all files have been used, clear session tracker and recursively reshuffle
        if (empty($available)) {
            $session->remove($sessionKey);
            return $this->getRandomMediaFileFromDirectory($mediaDirectory, $session, $llmConfig);
        }
        // 6. Get random file
        $mediaData = trim((string) $available[array_rand($available)]);
        if ($mediaData == '') { return null; }
        // 7. Update session history and cap it to max_media_session
        $used[] = $mediaData;
        if (count($used) > $maxMediaSession) {
            $used = array_slice($used, -1 * $maxMediaSession);
        }
        $session->set($sessionKey, $used);
        return $mediaData;
    }

    // =========================================================================
    // SESSION HELPERS
    // =========================================================================

    /**
     * Remove the block-request flags
     */
    protected function clearBlock(SessionInterface $session): void {
        $session->remove('block_request');
        $session->remove('block_request_time');
    }
}
