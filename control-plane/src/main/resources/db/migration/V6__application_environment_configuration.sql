CREATE FUNCTION aegis_project_admin(org uuid, project uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT aegis_member(org) AND EXISTS(SELECT 1 FROM project_role_bindings b
 WHERE b.organization_id=org AND b.project_id=project AND b.role='ADMINISTRATOR'
 AND (b.user_id=aegis_user_id() OR b.team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=org AND user_id=aegis_user_id())))
$$;
CREATE FUNCTION aegis_environment_configure(org uuid,project uuid,app uuid,environment uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT aegis_project_admin(org,project) AND EXISTS(SELECT 1 FROM environment_grants g WHERE g.organization_id=org AND g.project_id=project AND g.application_id=app AND g.environment_id=environment AND g.permission='ENVIRONMENT_CONFIGURE'
 AND (g.user_id=aegis_user_id() OR g.team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=org AND user_id=aegis_user_id())))
$$;
CREATE POLICY create_application ON applications FOR INSERT WITH CHECK(aegis_project_admin(organization_id,project_id));
CREATE POLICY edit_application ON applications FOR UPDATE USING(aegis_project_admin(organization_id,project_id)) WITH CHECK(aegis_project_admin(organization_id,project_id));
CREATE POLICY create_environment ON environments FOR INSERT WITH CHECK(aegis_project_admin(organization_id,project_id));
CREATE POLICY edit_environment ON environments FOR UPDATE USING(aegis_environment_configure(organization_id,project_id,application_id,id)) WITH CHECK(aegis_environment_configure(organization_id,project_id,application_id,id));
GRANT INSERT ON applications,environments TO aegis_runtime;
GRANT UPDATE(name,revision) ON applications,environments TO aegis_runtime;
CREATE TABLE runner_pools(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,id uuid NOT NULL,name text NOT NULL,
 mode text NOT NULL CHECK(mode IN('HOSTED','PRIVATE')),
 PRIMARY KEY(organization_id,project_id,id),FOREIGN KEY(organization_id,project_id) REFERENCES projects(organization_id,id)
);
ALTER TABLE runner_pools ENABLE ROW LEVEL SECURITY;
ALTER TABLE runner_pools FORCE ROW LEVEL SECURITY;
CREATE POLICY pool_read ON runner_pools FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY pool_create ON runner_pools FOR INSERT WITH CHECK(aegis_project_admin(organization_id,project_id));
GRANT SELECT,INSERT ON runner_pools TO aegis_runtime;
CREATE TABLE environment_configuration_versions(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,environment_id uuid NOT NULL,
 version bigint NOT NULL CHECK(version>0),id uuid NOT NULL UNIQUE,
 target_url text NOT NULL,allowed_origins text[] NOT NULL,secret_references text[] NOT NULL,
 runner_pool_id uuid,created_by uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,environment_id,version),
 FOREIGN KEY(organization_id,project_id,application_id,environment_id) REFERENCES environments(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,runner_pool_id) REFERENCES runner_pools(organization_id,project_id,id),
 FOREIGN KEY(organization_id,created_by) REFERENCES organization_memberships(organization_id,user_id)
);
ALTER TABLE environment_configuration_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE environment_configuration_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY configuration_read ON environment_configuration_versions FOR SELECT USING(aegis_project_admin(organization_id,project_id));
CREATE POLICY configuration_create ON environment_configuration_versions FOR INSERT WITH CHECK(aegis_environment_configure(organization_id,project_id,application_id,environment_id) AND created_by=aegis_user_id());
GRANT SELECT,INSERT ON environment_configuration_versions TO aegis_runtime;
CREATE UNIQUE INDEX environment_user_permission ON environment_grants(organization_id,project_id,application_id,environment_id,user_id,permission) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX environment_team_permission ON environment_grants(organization_id,project_id,application_id,environment_id,team_id,permission) WHERE team_id IS NOT NULL;
CREATE POLICY create_environment_grant ON environment_grants FOR INSERT WITH CHECK(aegis_project_admin(organization_id,project_id));
GRANT INSERT ON environment_grants TO aegis_runtime;
CREATE POLICY owner_read_environment_grants ON environment_grants FOR SELECT TO aegis_migrator USING(true);
CREATE POLICY owner_delete_environment_grants ON environment_grants FOR DELETE TO aegis_migrator USING(aegis_project_admin(organization_id,project_id));
CREATE FUNCTION aegis_environment_grants(org uuid,project uuid,app uuid,environment uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT public.aegis_project_admin(org,project) THEN RAISE EXCEPTION 'Project administrator required' USING ERRCODE='42501'; END IF;
 RETURN (SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY id),'[]') FROM public.environment_grants g WHERE organization_id=org AND project_id=project AND application_id=app AND environment_id=environment);
END $$;
CREATE FUNCTION aegis_revoke_environment_grant(org uuid,project uuid,app uuid,environment uuid,grant_id uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE changed integer;
BEGIN
 IF NOT public.aegis_project_admin(org,project) THEN RAISE EXCEPTION 'Project administrator required' USING ERRCODE='42501'; END IF;
 DELETE FROM public.environment_grants WHERE organization_id=org AND project_id=project AND application_id=app AND environment_id=environment AND id=grant_id;
 GET DIAGNOSTICS changed=ROW_COUNT;RETURN changed>0;
END $$;
REVOKE ALL ON FUNCTION aegis_environment_grants(uuid,uuid,uuid,uuid),aegis_revoke_environment_grant(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_environment_grants(uuid,uuid,uuid,uuid),aegis_revoke_environment_grant(uuid,uuid,uuid,uuid,uuid) TO aegis_runtime;
-- Project administrators can choose active members/teams without receiving organization-admin authority.
CREATE FUNCTION aegis_environment_subjects(org uuid,project uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT public.aegis_project_admin(org,project) THEN RAISE EXCEPTION 'Project administrator required' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object(
 'members',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.user_id,'name',u.display_name)),'[]') FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.active AND u.active),
 'teams',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name)),'[]') FROM public.teams WHERE organization_id=org));
END $$;
CREATE FUNCTION aegis_environment_subject_valid(org uuid,project uuid,person uuid,team uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT public.aegis_project_admin(org,project) AND (
 (person IS NOT NULL AND team IS NULL AND EXISTS(SELECT 1 FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=person AND m.active AND u.active))
 OR (team IS NOT NULL AND person IS NULL AND EXISTS(SELECT 1 FROM public.teams WHERE organization_id=org AND id=team)))
$$;
REVOKE ALL ON FUNCTION aegis_environment_subjects(uuid,uuid),aegis_environment_subject_valid(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_environment_subjects(uuid,uuid),aegis_environment_subject_valid(uuid,uuid,uuid,uuid) TO aegis_runtime;
CREATE TRIGGER application_audit AFTER INSERT OR UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER environment_audit AFTER INSERT OR UPDATE ON environments FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER configuration_audit AFTER INSERT ON environment_configuration_versions FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER pool_audit AFTER INSERT ON runner_pools FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER environment_grant_audit AFTER INSERT OR DELETE ON environment_grants FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
