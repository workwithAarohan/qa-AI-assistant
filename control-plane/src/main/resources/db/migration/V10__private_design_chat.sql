CREATE TABLE design_chat_sessions(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,id uuid NOT NULL,
 author_id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),provider text NOT NULL CHECK(provider IN('demo','gemini')),
 example_key text,payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object' AND octet_length(payload::text)<=524288),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id) REFERENCES applications(organization_id,project_id,id),
 FOREIGN KEY(organization_id,author_id) REFERENCES organization_memberships(organization_id,user_id),
 UNIQUE(organization_id,project_id,application_id,author_id,example_key)
);
ALTER TABLE design_chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE design_chat_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY design_chat_read ON design_chat_sessions FOR SELECT USING(author_id=aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']));
CREATE POLICY design_chat_create ON design_chat_sessions FOR INSERT WITH CHECK(author_id=aegis_user_id() AND revision=1 AND aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']));
CREATE POLICY design_chat_edit ON design_chat_sessions FOR UPDATE USING(author_id=aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER'])) WITH CHECK(author_id=aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']));
GRANT SELECT,INSERT ON design_chat_sessions TO aegis_runtime;
GRANT UPDATE(payload,revision,updated_at) ON design_chat_sessions TO aegis_runtime;
CREATE FUNCTION aegis_guard_design_chat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.revision<>OLD.revision+1 OR NOT ((NEW.payload->'messages') @> (OLD.payload->'messages')) THEN
 RAISE EXCEPTION 'Conversation revision and existing messages must be preserved' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER design_chat_guard BEFORE UPDATE ON design_chat_sessions FOR EACH ROW EXECUTE FUNCTION aegis_guard_design_chat();
-- Record identifiers and revision only. Conversation content stays private.
CREATE TRIGGER design_chat_audit AFTER INSERT OR UPDATE ON design_chat_sessions FOR EACH ROW EXECUTE FUNCTION aegis_library_audit();
