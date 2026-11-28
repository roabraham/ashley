<?php

namespace App\Service;

use Doctrine\DBAL\ParameterType;

/**
 * ConfigService
 *
 * Configuration sources for chatbot settings:
 *
 * - Persona settings from {@see personality.json} and {@see personality.db}
 * - LLM / embedding engine settings from {@see wrapper.json} and {@see wrapper.db}
 * - Nginx proxy location from {@see web_server_config} in {@see wrapper.db}
 *
 * All public getters return plain arrays for direct instantiation.
 */
class ConfigService {
    /** Minimum word length that activates the message input autocomplete popup */
    protected const MIN_AUTOCOMPLETE_LENGTH = 3;

    /** Number of suggestions shown in the message input autocomplete popup */
    protected const MAX_POPUP_ITEMS = 3;

    /** Maximal number of TTS tokens */
    protected const MAX_TTS_TOKENS = 64;

    /**
     * Absolute path to the wrapper JSON configuration file (e.g. `config/wrapper.json`).
     *
     * Sourced from the `WRAPPER_JSON_PATH` environment variable (see .env), falling back to a `config/wrapper.json` file next to the server root.
     */
    protected string $wrapperJsonPath;

    /**
     * Absolute path to the personality JSON configuration file (e.g. `config/personality.json`).
     *
     * Sourced from the `PERSONALITY_JSON_PATH` environment variable (see .env), falling back to a `config/personality.json` file next to the server root.
     */
    protected string $personalityJsonPath;

    /** @var DatabaseConnection Shared database connection provider */
    protected DatabaseConnection $databaseConnection;

    /**
     * Build the service, resolving the server root at construction time.
     *
     * Designed to work without a Symfony container by computing {$serverRoot} relative to the physical location of this class file.
     * JSON configuration locations are injected via the corresponding parameters (resolved from the environment) and fall back to the server root when not provided.
     * Database connection is injected as a service dependency.
     *
     * @param DatabaseConnection $databaseConnection Database connection provider (injected via services.yaml)
     * @param string|null $wrapperJsonPath Injected `WRAPPER_JSON_PATH` value
     * @param string|null $personalityJsonPath Injected `PERSONALITY_JSON_PATH` value
     */
    public function __construct (
        DatabaseConnection $databaseConnection,
        ?string $wrapperJsonPath = null,
        ?string $personalityJsonPath = null
    ) {
        $serverRoot = realpath(dirname(__DIR__, 5));
        if (!$serverRoot) { throw new \RuntimeException('Could not reliably determine the server root directory!'); }
        $this->wrapperJsonPath = "{$serverRoot}/config/wrapper.json";
        $wrapperJsonPathFixed = trim((string) ($wrapperJsonPath ?? ''));
        if ($wrapperJsonPathFixed) { $this->wrapperJsonPath = $wrapperJsonPathFixed; }
        $this->personalityJsonPath = "{$serverRoot}/config/personality.json";
        $personalityJsonPathFixed = trim((string) ($personalityJsonPath ?? ''));
        if ($personalityJsonPathFixed) { $this->personalityJsonPath = $personalityJsonPathFixed; }
        $this->databaseConnection = $databaseConnection;
    }

    /**
     * Return the absolute path to the wrapper JSON configuration file.
     *
     * Sourced from the `WRAPPER_JSON_PATH` environment variable.
     *
     * @return string Absolute filesystem path
     */
    public function getWrapperJsonPath(): string { return $this->wrapperJsonPath; }

    /**
     * Return the absolute path to the personality JSON configuration file.
     *
     * Sourced from the `PERSONALITY_JSON_PATH` environment variable.
     *
     * @return string Absolute filesystem path
     */
    public function getPersonalityJsonPath(): string { return $this->personalityJsonPath; }

    /**
     * Return the LLM / embedding engine configuration.
     *
     * Sources (in priority order; later overrides earlier):
     * 1. Hardcoded defaults.
     * 2. {@see wrapper.db} {@code config} and {@code config_data} tables - the active engine record selected via the {@code llama_engine} ID from {@see wrapper.json}.
     * 3. {@see wrapper.json} - JSON file overrides ({@code proxy_port}, {@code embedding}, {@code parameters}, {@code embedding_parameters}).
     * 4. {@see wrapper.db} {@code web_server_config} table - the {@code NGINX_PROXY_LOCATION} value (highest priority for proxy_location).
     *
     * @return array<string,mixed> Key-value map
     */
    public function getLlmConfig(): array {
        // Hard-coded defaults
        $config = [
            'llm_host'             => '127.0.0.1',
            'llm_port'             => 8080,
            'llm_endpoint'         => '/v1/chat/completions',
            'llm_ctx_size'         => 8192,
            'llm_enabled'          => true,
            'embedding_host'       => '127.0.0.1',
            'embedding_port'       => 0,
            'embedding_endpoint'   => '/v1/embeddings',
            'embedding_ctx_size'   => 8192,
            'embedding_enabled'    => true,
            'tts_host'             => '127.0.0.1',
            'tts_port'             => 0,
            'tts_endpoint'         => '/v1/audio/speech',
            'tts_max_tokens'       => self::MAX_TTS_TOKENS,
            'tts_enabled'          => false,
            'proxy_location'       => '/llamacpp/',
            'proxy_port'           => 5123,
            'memory_limit'         => '1G',
            'request_timeout'      => 60,
            'max_media_session'    => 255,
            'token_safety_margin'  => 256,
            'max_summary_tokens'   => 256,
            'summary_temperature'  => 0.3,
            'engine_id'            => null
        ];
        $wrapperJsonPath = $this->wrapperJsonPath;
        // Priority 1: wrapper.db engine configuration (sets SQLite defaults)
        try {
            $db = $this->databaseConnection->getWrapperConnection();
            // Select active engine and TTS fallback request by llama_engine ID from wrapper.json
            $engineId = null;
            $ttsFallbackNeeded = false;
            if (file_exists($wrapperJsonPath)) {
                try {
                    $wjson = json_decode(file_get_contents($wrapperJsonPath), true);
                    if ($wjson && is_array($wjson)) {
                        $engineId = intval(trim($wjson['llama_engine'] ?? 0));
                        $ttsFallbackNeeded = (intval(trim($wjson['tts_fallback_needed'] ?? 0)) != 0);
                    }
                } catch (\Throwable $e) {
                    // Fails silently - defaults remain
                }
            }
            //Helpers
            $hasLlmModel       = false;
            $llmHost           = null;
            $llmPort           = null;
            $llmCtxSizeTmp     = null;
            $hasEmbeddingModel = false;
            $embeddingHost     = null;
            $embeddingPort     = null;
            $embeddingCtxSize  = null;
            $hasTTSMainmodel   = false;
            $hasTTSVoicemodel  = false;
            $ttsHost           = null;
            $ttsPort           = null;
            $ttsMaxTokens      = null;
            //Get main engine data
            $queryBuilder = $db->createQueryBuilder()
                ->select('id', 'endpoint', 'embedding_endpoint', 'tts_endpoint', 'proxy_port', 'proxy_timeout')
                ->from('config');
            if ($engineId >= 1) {
                $queryBuilder
                    ->where('id = :id')
                    ->setParameter('id', $engineId, ParameterType::INTEGER);
            } else {
                $queryBuilder
                    ->orderBy('priority', 'DESC')
                    ->addOrderBy('id', 'ASC');
            }
            $queryBuilder->setMaxResults(1);
            $row = $queryBuilder->executeQuery()->fetchAssociative();
            if ($row) {
                $engineId = intval(trim((string) ($row['id'] ?? '')));
                $config['engine_id'] = $engineId;
                $llmEp = trim((string) ($row['endpoint'] ?? ''));
                if (!empty($llmEp)) { $config['llm_endpoint'] = '/' . trim(ltrim($llmEp, '/')); }
                $embEp = trim((string) ($row['embedding_endpoint'] ?? ''));
                if (!empty($embEp)) { $config['embedding_endpoint'] = '/' . trim(ltrim($embEp, '/')); }
                $ttsEp = trim((string) ($row['tts_endpoint'] ?? ''));
                if (!empty($ttsEp)) { $config['tts_endpoint'] = '/' . trim(ltrim($ttsEp, '/')); }
                $proxyPortRaw = intval(trim((string) ($row['proxy_port'] ?? '')));
                if ($proxyPortRaw > 0) { $config['proxy_port'] = $proxyPortRaw; }
                $proxyTimeoutRaw = intval(trim((string) ($row['proxy_timeout'] ?? '')));
                if ($proxyTimeoutRaw > 0) { $config['request_timeout'] = $proxyTimeoutRaw; }
            }
            $queryBuilder = null;
            $row = null;
            //Get TTS fallback engine data (if needed)
            if ($ttsFallbackNeeded) {
                $queryBuilder = $db->createQueryBuilder()
                    ->select('id', 'tts_endpoint')
                    ->from('config')
                    ->where('tts_uses_gpu = 0')
                    ->orderBy('priority', 'DESC')
                    ->addOrderBy('id', 'ASC')
                    ->setMaxResults(1);
                $row = $queryBuilder->executeQuery()->fetchAssociative();
                if ($row) {
                    $ttsEp = trim((string) ($row['tts_endpoint'] ?? ''));
                    if (!empty($ttsEp)) { $config['tts_endpoint'] = '/' . trim(ltrim($ttsEp, '/')); }
                }
            }
            //Get default config for the selected engine (use TTS fallback if needed)
            if ($engineId >= 1) {
                try {
                    $dataQueryBuilder = $db->createQueryBuilder()
                        ->select(
                            'config_data.name AS name',
                            'config_data.value AS value',
                            'config_data_type.name AS type_name',
                            'config_data.enable_server AS enable_server',
                            'config.tts_uses_gpu AS tts_uses_gpu',
                            'config_data.config_id AS config_id')
                        ->from('config_data')
                        ->leftJoin('config_data', 'config_data_type', 'config_data_type', 'config_data_type.id = config_data.type_id')
                        ->leftJoin('config_data', 'config', 'config', 'config.id = config_data.config_id')
                        ->where('config_data.enable_server != 0')
                        ->andWhere("config_data.config_id = :cid OR (config.tts_uses_gpu = 0 AND UPPER(TRIM(config_data_type.name)) LIKE 'TTS')")
                        ->orderBy('config_data.id', 'ASC')
                        ->setParameter('cid', $engineId, ParameterType::INTEGER);
                    $dataRows = $dataQueryBuilder->executeQuery()->fetchAllAssociative();
                    if ($dataRows) {
                        foreach ($dataRows as $r) {
                            $configId = intval(trim($r['config_id'] ?? -1));
                            $ttsUsesGpu = (intval(trim($r['tts_uses_gpu'] ?? -1)) != 0);
                            $name = strtolower(trim((string) ($r['name'] ?? '')));
                            $value = trim((string) ($r['value'] ?? ''));
                            $typeName = strtoupper(trim((string) ($r['type_name'] ?? '')));
                            //Load default TTS configuration with fallback logic
                            if ($typeName == 'TTS') {
                                // Fallback needed: only CPU-TTS rows count. Otherwise only the selected engine's own TTS rows count.
                                if ($ttsFallbackNeeded) {
                                    if ($ttsUsesGpu) { continue; }
                                } elseif ($configId != $engineId) { continue; }
                                //Get default main model
                                if ($name == 'model') {
                                    $hasTTSMainmodel = true;
                                    continue;
                                }
                                //Get default voice model
                                if ($name == 'voice') {
                                    $hasTTSVoicemodel = true;
                                    continue;
                                }
                                //Get default port
                                if ($name == 'port') {
                                    $ttsPort = intval($value);
                                    continue;
                                }
                                //Get default host
                                if ($name == 'host') {
                                    $ttsHost = $value;
                                    continue;
                                }
                                //Get default context-size
                                if (in_array($name, ['max_tokens', 'max-tokens'])) {
                                    $ttsMaxTokens = intval($value);
                                }
                                continue;
                            }
                            //No fallback for LLM and embedding engines
                            if ($configId != $engineId) { continue; }
                            //Get default model
                            if ($name == 'model') {
                                if ($typeName == 'EMBEDDING') {
                                    $hasEmbeddingModel = true;
                                } else if ($typeName == 'CONVERSATIONAL') {
                                    $hasLlmModel = true;
                                }
                                continue;
                            }
                            //Get default port
                            if ($name == 'port') {
                                if ($typeName === 'EMBEDDING') {
                                    $embeddingPort = intval($value);
                                } else if ($typeName == 'CONVERSATIONAL') {
                                    $llmPort = intval($value);
                                }
                                continue;
                            }
                            //Get default host
                            if ($name == 'host') {
                                if ($typeName === 'EMBEDDING') {
                                    $embeddingHost = $value;
                                } else if ($typeName == 'CONVERSATIONAL') {
                                    $llmHost = $value;
                                }
                                continue;
                            }
                            //Get default context-size
                            if (in_array($name, ['ctx_size', 'ctx-size'])) {
                                if ($typeName === 'EMBEDDING') {
                                    $embeddingCtxSize = intval($value);
                                } else if ($typeName == 'CONVERSATIONAL') {
                                    $llmCtxSizeTmp = intval($value);
                                }
                                continue;
                            }
                        }
                    }
                    //Final validation
                    if ($llmHost) { $config['llm_host'] = $llmHost; }
                    if ($llmPort > 0) { $config['llm_port'] = $llmPort; }
                    if ($llmCtxSizeTmp > 0) { $config['llm_ctx_size'] = $llmCtxSizeTmp; }
                    if ($embeddingHost) { $config['embedding_host'] = $embeddingHost; }
                    if ($embeddingPort > 0) { $config['embedding_port'] = $embeddingPort; }
                    if ($embeddingCtxSize > 0) { $config['embedding_ctx_size'] = $embeddingCtxSize; }
                    if ($ttsHost) { $config['tts_host'] = $ttsHost; }
                    if ($ttsPort > 0) { $config['tts_port'] = $ttsPort; }
                    if ($ttsMaxTokens > 0) { $config['tts_max_tokens'] = $ttsMaxTokens; }
                    $config['llm_enabled'] = (!empty($config['llm_endpoint']) && $hasLlmModel);
                    $config['embedding_enabled'] = (!empty($config['embedding_endpoint']) && $hasEmbeddingModel);
                    $config['tts_enabled'] = (!empty($config['tts_endpoint']) && $hasTTSMainmodel && $hasTTSVoicemodel);
                } catch (\Throwable $e) {
                    // Fails silently - defaults remain
                }
            }
        } catch (\Throwable $e) {
            // Fails silently - defaults remain
        }
        // Priority 2: wrapper.json overrides (highest priority, applied last)
        if (file_exists($wrapperJsonPath)) {
            try {
                $json = json_decode(file_get_contents($wrapperJsonPath), true);
                if ($json && is_array($json)) {
                    //Proxy overrides
                    $proxyPortJson = intval(trim($json['proxy_port'] ?? 0));
                    if ($proxyPortJson > 0) { $config['proxy_port'] = $proxyPortJson; }
                    $proxyTimeoutJson = intval(trim($json['proxy_timeout'] ?? 0));
                    if ($proxyTimeoutJson > 0) { $config['request_timeout'] = $proxyTimeoutJson; }
                    //Enable or disable LLM service
                    if (isset($json['llm_enabled'])) {
                        $llm = $json['llm_enabled'];
                        if (is_numeric($llm)) {
                            $config['llm_enabled'] = (intval($llm) !== 0);
                        } else {
                            $config['llm_enabled'] = (!in_array(strtolower(trim(strval($llm))), ['0', 'false', 'no']));
                        }
                    }
                    //Enable or disable embedding service
                    if (isset($json['embedding'])) {
                        $emb = $json['embedding'];
                        if (is_numeric($emb)) {
                            $config['embedding_enabled'] = (intval($emb) !== 0);
                        } else {
                            $config['embedding_enabled'] = (!in_array(strtolower(trim(strval($emb))), ['0', 'false', 'no']));
                        }
                    }
                    //Enable or disable TTS service
                    if (isset($json['tts'])) {
                        $tts = $json['tts'];
                        if (is_numeric($tts)) {
                            $config['tts_enabled'] = (intval($tts) !== 0);
                        } else {
                            $config['tts_enabled'] = (!in_array(strtolower(trim(strval($tts))), ['0', 'false', 'no']));
                        }
                    }
                    //LLM parameter overrides
                    if (isset($json['parameters'])) {
                        if (is_array($json['parameters'])) {
                            if (!empty($json['parameters'])) {
                                foreach ($json['parameters'] as $name => $value) {
                                    $nl = strtolower(trim($name));
                                    if ($nl === 'port') {
                                        $llmPort = intval(trim($value));
                                        if ($llmPort > 0) { $config['llm_port'] = $llmPort; }
                                        continue;
                                    }
                                    if ($nl === 'host') {
                                        $llmHost = trim($value);
                                        if ($llmHost) { $config['llm_host'] = $llmHost; }
                                        continue;
                                    }
                                    if (in_array($nl, ['ctx_size', 'ctx-size'])) {
                                        $llmCtxSizeTmp = intval(trim($value));
                                        if ($llmCtxSizeTmp > 0) { $config['llm_ctx_size'] = $llmCtxSizeTmp; }
                                    }
                                }
                            }
                        }
                    }
                    //Embedding parameter overrides
                    if (isset($json['embedding_parameters'])) {
                        if (is_array($json['embedding_parameters'])) {
                            if (!empty($json['embedding_parameters'])) {
                                foreach ($json['embedding_parameters'] as $name => $value) {
                                    $nl = strtolower(trim($name));
                                    if ($nl === 'port') {
                                        $embeddingPort = intval(trim($value));
                                        if ($embeddingPort > 0) { $config['embedding_port'] = $embeddingPort; }
                                        continue;
                                    }
                                    if ($nl === 'host') {
                                        $embeddingHost = trim($value);
                                        if ($embeddingHost) { $config['embedding_host'] = $embeddingHost; }
                                        continue;
                                    }
                                    if (in_array($nl, ['ctx_size', 'ctx-size'])) {
                                        $embeddingCtxSize = intval(trim($value));
                                        if ($embeddingCtxSize > 0) { $config['embedding_ctx_size'] = $embeddingCtxSize; }
                                    }
                                }
                            }
                        }
                    }
                    //TTS parameter overrides
                    if (isset($json['tts_parameters'])) {
                        if (is_array($json['tts_parameters'])) {
                            if (!empty($json['tts_parameters'])) {
                                foreach ($json['tts_parameters'] as $name => $value) {
                                    $nl = strtolower(trim($name));
                                    if ($nl === 'port') {
                                        $ttsPort = intval(trim($value));
                                        if ($ttsPort > 0) { $config['tts_port'] = $ttsPort; }
                                        continue;
                                    }
                                    if ($nl === 'host') {
                                        $ttsHost = trim($value);
                                        if ($ttsHost) { $config['tts_host'] = $ttsHost; }
                                        continue;
                                    }
                                    if (in_array($nl, ['max_tokens', 'max-tokens'])) {
                                        $ttsMaxTokens = intval(trim($value));
                                        if ($ttsMaxTokens > 0) { $config['tts_max_tokens'] = $ttsMaxTokens; }
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (\Throwable $e) {
                // Fails silently if invalid JSON - defaults from SQLite remain
            }
        }
        // Nginx proxy_location from web_server_config table
        try {
            $db = $this->databaseConnection->getWrapperConnection();
            $stmt = $db->createQueryBuilder()
                ->select('value')
                ->from('web_server_config')
                ->where('UPPER(TRIM(name)) LIKE :name')
                ->setParameter('name', 'NGINX_PROXY_LOCATION', ParameterType::STRING)
                ->setMaxResults(1)
                ->executeQuery();
            $locRow = $stmt->fetchAssociative();
            if ($locRow) {
                $location = trim((string) ($locRow['value'] ?? ''));
                if ($location) { $config['proxy_location'] = $location; }
            }
        } catch (\Throwable $e) {
            // Ignore - default proxy_location stays
        }
        if (empty($config['llm_endpoint'])) { $config['llm_enabled'] = false; }
        if (empty($config['embedding_endpoint'])) { $config['embedding_enabled'] = false; }
        return $config;
    }

    /**
     * Return the persona / chatbot personality configuration.
     *
     * Mirrors the persona configuration from the original application.
     *
     * Sources (in priority order; later overrides earlier):
     * 1. Hardcoded defaults matching the original application.
     * 2. {@see personality.db} - active personality row from the {@code personalities} table (selected by name from the JSON file, otherwise the highest-priority active row).
     * 3. {@see personality.json} - JSON file overrides applied on top of the database row.
     *
     * @param bool $needImages when set TRUE, avatar and background images will also be processed (optional)
     * @return array<string,mixed> Key-value map whose keys match the original
     *         {@code $persona_config} array so controllers share the same
     *         interface.
     */
    public function getPersonaConfig(bool $needImages = false): array {
        $persona = [
            'personality_name'              => null,
            'chatbot_name'                  => 'ChatBot',
            'description'                   => null,
            'initial_message'               => null,
            'fallback_message'              => null,
            'avatar_img'                    => null,
            'background_img'                => null,
            'default_theme'                 => 'LIGHT',
            'css_override'                  => null,
            'active_prompt'                 => null,
            'summary_prompt'                => null,
            'personality_id'                => null,
            'behavior_similarity_threshold' => 80,
            'memory_mode'                   => 1,
            'response_mode'                 => 1
        ];
        $personalityName = null;
        // personality.json - read selectors (personality name, full_name, etc.)
        $jsonData = null;
        $personalityJsonPath = $this->personalityJsonPath;
        if (file_exists($personalityJsonPath)) {
            try {
                $jsonData = json_decode(file_get_contents($personalityJsonPath), true);
                if ($jsonData && is_array($jsonData)) {
                    $personalityName = trim((string) ($jsonData['personality'] ?? ''));
                }
            } catch (\Throwable $e) {
                // Fails silently
            }
        }
        // personality.db - query active personality row
        try {
            $db = $this->databaseConnection->getPersonalityConnection();
            $queryBuilder = $db->createQueryBuilder()
                ->select('*')
                ->from('personalities')
                ->where('is_active = 1')
                ->orderBy('priority', 'DESC')
                ->addOrderBy('id', 'ASC')
                ->setMaxResults(1);
            if ($personalityName) {
                $queryBuilder
                    ->andWhere('name = :name COLLATE NOCASE')
                    ->setParameter('name', $personalityName, ParameterType::STRING);
            }
            $data = $queryBuilder->executeQuery()->fetchAssociative();
            if ($data) {
                if (empty($personalityName)) { $personalityName = trim((string) ($data['name'] ?? '')); }
                $persona['personality_id'] = intval(trim((string) ($data['id'] ?? '0')));
                $full_name = trim((string) ($data['full_name'] ?? ''));
                if ($full_name) { $persona['chatbot_name'] = $full_name; }
                $persona['description'] = trim((string) ($data['description'] ?? ''));
                $persona['initial_message'] = trim((string) ($data['initial_message'] ?? ''));
                $persona['fallback_message'] = trim((string) ($data['fallback_message'] ?? ''));
                $persona['active_prompt'] = trim((string) ($data['system_prompt'] ?? ''));
                $persona['summary_prompt'] = trim((string) ($data['summary_prompt'] ?? ''));
                $default_theme = strtoupper(trim((string) ($data['default_theme'] ?? '')));
                if ($default_theme) { $persona['default_theme'] = $default_theme; }
                $persona['css_override'] = trim((string) ($data['css_override'] ?? ''));
                $similarity_threshold = intval(trim((string) ($data['behavior_similarity_threshold'] ?? '0')));
                if ($similarity_threshold >= 1) { $persona['behavior_similarity_threshold']  = $similarity_threshold; }
                // Format base-64 images stored in the DB when needed
                if ($needImages) {
                    foreach (['avatar' => 'avatar_img', 'background_image' => 'background_img'] as $dbField => $cfgKey) {
                        $imgRaw = trim((string) ($data[$dbField] ?? ''));
                        if (empty($imgRaw)) { continue; }
                        $imgJson = json_decode($imgRaw, true);
                        if (!isset($imgJson['content'])) { continue; }
                        $persona[$cfgKey] = $this->formatBase64Image($imgJson['content'], (string) ($imgJson['filename'] ?? ''));
                    }
                }
            }
        } catch (\Throwable $e) {
            // Fails silently
        }
        $persona['personality_name'] = $personalityName;
        // personality.json - apply field overrides (highest priority)
        if ($jsonData && is_array($jsonData)) {
            $full_name = trim((string) ($jsonData['full_name'] ?? ''));
            if ($full_name) { $persona['chatbot_name'] = $full_name; }
            $description = trim((string) ($jsonData['description'] ?? ''));
            if ($description) { $persona['description'] = $description; }
            $initial_message = trim((string) ($jsonData['initial_message'] ?? ''));
            if ($initial_message) { $persona['initial_message'] = $initial_message; }
            $fallback_message = trim((string) ($jsonData['fallback_message'] ?? ''));
            if ($fallback_message) { $persona['fallback_message'] = $fallback_message; }
            $system_prompt = trim((string) ($jsonData['system_prompt'] ?? ''));
            if ($system_prompt) { $persona['active_prompt'] = $system_prompt; }
            $default_theme = strtoupper(trim((string) ($jsonData['default_theme'] ?? '')));
            if ($default_theme) { $persona['default_theme'] = $default_theme; }
            $css_override = trim((string) ($jsonData['css_override'] ?? ''));
            if ($css_override) { $persona['css_override'] = $css_override; }
            $summary_prompt = trim((string) ($jsonData['summary_prompt'] ?? ''));
            if ($summary_prompt) { $persona['summary_prompt'] = $summary_prompt; }
            if (isset($jsonData['memory_mode'])) {
                $mm = intval($jsonData['memory_mode']);
                if (in_array($mm, [1, 2], true)) { $persona['memory_mode'] = $mm; }
            }
            if (isset($jsonData['response_mode'])) {
                $rm = intval($jsonData['response_mode']);
                if (in_array($rm, [1, 2], true)) { $persona['response_mode'] = $rm; }
            }
            $similarity_threshold = intval(trim($jsonData['behavior_similarity_threshold'] ?? 0));
            if ($similarity_threshold >= 1) { $persona['behavior_similarity_threshold']  = $similarity_threshold; }
            // Format base-64 images from JSON overrides when needed
            if ($needImages) {
                foreach (['avatar' => 'avatar_img', 'background_image' => 'background_img'] as $jsonField => $cfgKey) {
                    if (!isset($jsonData[$jsonField])) { continue; }
                    if (!is_array($jsonData[$jsonField])) { continue; }
                    if (!isset($jsonData[$jsonField]['content'])) { continue; }
                    $persona[$cfgKey] = $this->formatBase64Image($jsonData[$jsonField]['content'], (string) ($jsonData[$jsonField]['filename'] ?? ''));
                }
            }
        }
        return $persona;
    }

    /**
     * Return autocomplete popup configuration.
     *
     * @return array{min_autocomplete_length:int, max_popup_items:int} integer values
     */
    public function getAutocompleteConfig(): array {
        return [
            'min_autocomplete_length' => self::MIN_AUTOCOMPLETE_LENGTH,
            'max_popup_items' => self::MAX_POPUP_ITEMS
        ];
    }

    /**
     * Format a raw base-64 image payload as a proper data-URI string.
     *
     * Strips any existing `data:image/…;base64,` prefix before re-encoding
     * so that double-encoded blobs are handled gracefully.
     *
     * @param string $base64Content Raw base-64 data (with or without prefix)
     * @param string $filename      Filename whose extension drives MIME detection
     * @return string Complete `data:<mime>;base64,<data>` URI
     */
    protected function formatBase64Image(string $base64Content, string $filename): string {
        $content = trim((string) ($base64Content ?? ''));
        // Strip any existing prefix if it got stuck in the raw data
        if (str_starts_with($content, 'data:image')) {
            $content = trim(preg_replace('/^data:image\/(.+);base64,/', '', $content));
        }
        $content = trim(preg_replace('/[^A-Za-z0-9+\/=]/', '', $content));
        $mime = 'image/jpeg';
        $ext = strtolower(pathinfo(trim((string) ($filename ?? '')), PATHINFO_EXTENSION));
        switch ($ext) {
            case 'png': $mime = 'image/png'; break;
            case 'gif': $mime = 'image/gif'; break;
            case 'webp': $mime = 'image/webp'; break;
            case 'bmp': $mime = 'image/bmp'; break;
        }
        return "data:{$mime};base64,{$content}";
    }
}
