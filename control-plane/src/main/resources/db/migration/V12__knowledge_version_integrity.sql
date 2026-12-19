-- Content is append-only; reviewers may record approval metadata once.
REVOKE UPDATE ON knowledge_versions FROM aegis_runtime;
GRANT UPDATE(reviewer_id,approved_at) ON knowledge_versions TO aegis_runtime;
CREATE FUNCTION aegis_guard_knowledge_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.approved_at IS NOT NULL OR NEW.reviewer_id IS DISTINCT FROM aegis_user_id()
 OR NEW.reviewer_id=OLD.author_id OR NEW.approved_at IS NULL THEN
 RAISE EXCEPTION 'Independent, one-time approval required' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER knowledge_approval_guard BEFORE UPDATE ON knowledge_versions
FOR EACH ROW EXECUTE FUNCTION aegis_guard_knowledge_approval();
