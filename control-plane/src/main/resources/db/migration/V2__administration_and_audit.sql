CREATE FUNCTION aegis_org_admin(org uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT aegis_member(org) AND EXISTS (SELECT 1 FROM organization_memberships
 WHERE organization_id=org AND user_id=aegis_user_id() AND active AND role IN ('OWNER','ADMINISTRATOR'))
$$;
ALTER TABLE projects ADD COLUMN created_by uuid REFERENCES app_users(id);
CREATE POLICY created_project_visibility ON projects FOR SELECT USING
 (aegis_org_admin(organization_id) AND created_by=aegis_user_id());
CREATE POLICY create_project ON projects FOR INSERT WITH CHECK
 (aegis_org_admin(organization_id) AND created_by=aegis_user_id());
CREATE POLICY edit_project ON projects FOR UPDATE USING (
 aegis_project_access(organization_id,id) AND EXISTS (SELECT 1 FROM project_role_bindings
 WHERE organization_id=projects.organization_id AND project_id=projects.id AND role='ADMINISTRATOR')
) WITH CHECK (aegis_member(organization_id));
CREATE POLICY edit_organization ON organizations FOR UPDATE USING (aegis_org_admin(id)) WITH CHECK (aegis_org_admin(id));
CREATE POLICY creator_admin_binding ON project_role_bindings FOR INSERT WITH CHECK (
 aegis_org_admin(organization_id) AND user_id=aegis_user_id() AND team_id IS NULL AND role='ADMINISTRATOR'
 AND EXISTS (SELECT 1 FROM projects WHERE organization_id=project_role_bindings.organization_id
 AND id=project_role_bindings.project_id AND created_by=aegis_user_id())
);
GRANT INSERT (organization_id,id,name,created_by) ON projects TO aegis_runtime;
GRANT UPDATE (name,revision) ON projects,organizations TO aegis_runtime;
GRANT INSERT ON project_role_bindings TO aegis_runtime;
CREATE TABLE audit_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
 actor_id uuid NOT NULL, action text NOT NULL, subject_id uuid NOT NULL,
 before_state jsonb, after_state jsonb, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (organization_id,actor_id) REFERENCES organization_memberships(organization_id,user_id)
);
CREATE INDEX audit_events_by_organization ON audit_events(organization_id,occurred_at DESC,id);
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_events FOR SELECT USING (aegis_org_admin(organization_id));
CREATE POLICY audit_append ON audit_events FOR INSERT WITH CHECK
 (aegis_member(organization_id) AND actor_id=aegis_user_id());
GRANT SELECT ON audit_events TO aegis_runtime;
-- Triggers make a failed audit insert roll back the originating change. Runtime cannot edit audit history.
CREATE FUNCTION aegis_record_administration() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE org uuid;
BEGIN
 -- Explicit provisioning sessions are outside the interactive audit boundary.
 IF (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) THEN RETURN NEW; END IF;
 org := CASE WHEN TG_TABLE_NAME='organizations' THEN NEW.id ELSE NEW.organization_id END;
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,before_state,after_state)
 VALUES (org,public.aegis_user_id(),TG_TABLE_NAME || '.' || lower(TG_OP),NEW.id,
 CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE NULL END,to_jsonb(NEW));
 RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION aegis_record_administration() FROM PUBLIC;
CREATE TRIGGER organization_audit AFTER UPDATE ON organizations FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER project_audit AFTER INSERT OR UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER binding_audit AFTER INSERT ON project_role_bindings FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
