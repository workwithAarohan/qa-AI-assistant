ALTER TABLE design_chat_sessions DROP CONSTRAINT design_chat_sessions_provider_check;
ALTER TABLE design_chat_sessions ADD CONSTRAINT design_chat_sessions_provider_check CHECK(provider IN('demo','gemini','ollama'));
