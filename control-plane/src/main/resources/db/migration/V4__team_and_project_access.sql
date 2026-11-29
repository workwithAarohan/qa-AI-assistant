-- Only the migration/function-owner role receives unrestricted directory reads.
-- Runtime continues to use the original principal-scoped read policies.
CREATE POLICY directory_users ON app_users FOR SELECT TO aegis_migrator USING (true);
CREATE POLICY directory_memberships ON organization_memberships FOR SELECT TO aegis_migrator USING (true);
CREATE POLICY directory_projects ON projects FOR SELECT TO aegis_migrator USING (true);
CREATE POLICY directory_teams ON teams FOR SELECT TO aegis_migrator USING (true);
CREATE POLICY directory_team_members ON team_memberships FOR SELECT TO aegis_migrator USING (true);
CREATE POLICY directory_bindings ON project_role_bindings FOR SELECT TO aegis_migrator USING (true);

CREATE FUNCTION aegis_access_directory(org uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT public.aegis_org_admin(org) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object(
 'members',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.user_id,'name',u.display_name) ORDER BY u.display_name,m.user_id),'[]') FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.active AND u.active),
 'teams',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id),'[]') FROM public.teams WHERE organization_id=org),
 'projects',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id),'[]') FROM public.projects WHERE organization_id=org),
 'memberships',(SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY team_id,user_id),'[]') FROM public.team_memberships m WHERE organization_id=org),
 'bindings',(SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY project_id,id),'[]') FROM public.project_role_bindings b WHERE organization_id=org));
END $$;
REVOKE ALL ON FUNCTION aegis_access_directory(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_access_directory(uuid) TO aegis_runtime;

CREATE FUNCTION aegis_access_subject_valid(org uuid, project uuid, person uuid, team uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT public.aegis_org_admin(org)
 AND (project IS NULL OR EXISTS(SELECT 1 FROM public.projects WHERE organization_id=org AND id=project))
 AND ((person IS NOT NULL AND team IS NULL AND EXISTS(SELECT 1 FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=person AND m.active AND u.active))
 OR (team IS NOT NULL AND person IS NULL AND EXISTS(SELECT 1 FROM public.teams WHERE organization_id=org AND id=team)))
$$;
REVOKE ALL ON FUNCTION aegis_access_subject_valid(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_access_subject_valid(uuid,uuid,uuid,uuid) TO aegis_runtime;

CREATE POLICY manage_teams ON teams FOR INSERT WITH CHECK (aegis_org_admin(organization_id));
CREATE POLICY read_team_roster ON team_memberships FOR SELECT USING (aegis_org_admin(organization_id));
CREATE POLICY add_team_member ON team_memberships FOR INSERT WITH CHECK (aegis_org_admin(organization_id));
CREATE POLICY remove_team_member ON team_memberships FOR DELETE USING (aegis_org_admin(organization_id));
CREATE POLICY grant_project_role ON project_role_bindings FOR INSERT WITH CHECK (aegis_org_admin(organization_id));
-- Do not broaden runtime binding reads: project-access policies depend on their principal filtering.
-- Revocation is a narrowly scoped owner function so admins can revoke grants they do not themselves hold.
CREATE FUNCTION aegis_revoke_project_role(org uuid, binding uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE changed integer;
BEGIN
 IF NOT public.aegis_org_admin(org) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 DELETE FROM public.project_role_bindings WHERE organization_id=org AND id=binding;
 GET DIAGNOSTICS changed=ROW_COUNT;
 RETURN changed>0;
END $$;
CREATE POLICY revoke_binding_owner ON project_role_bindings FOR DELETE TO aegis_migrator USING (aegis_org_admin(organization_id));
REVOKE ALL ON FUNCTION aegis_revoke_project_role(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_revoke_project_role(uuid,uuid) TO aegis_runtime;
GRANT INSERT ON teams,team_memberships TO aegis_runtime;
GRANT DELETE ON team_memberships TO aegis_runtime;

CREATE OR REPLACE FUNCTION aegis_record_administration() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE row_data jsonb; org uuid; subject uuid;
BEGIN
 IF (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
 END IF;
 IF TG_OP='DELETE' THEN row_data:=to_jsonb(OLD); ELSE row_data:=to_jsonb(NEW); END IF;
 org:=coalesce(row_data->>'organization_id',row_data->>'id')::uuid;
 subject:=coalesce(row_data->>'id',row_data->>'team_id')::uuid;
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,before_state,after_state)
 VALUES(org,public.aegis_user_id(),TG_TABLE_NAME||'.'||lower(TG_OP),subject,
 CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) ELSE NULL END,
 CASE WHEN TG_OP<>'DELETE' THEN to_jsonb(NEW) ELSE NULL END);
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER team_audit AFTER INSERT ON teams FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER roster_audit AFTER INSERT OR DELETE ON team_memberships FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
CREATE TRIGGER revoke_audit AFTER DELETE ON project_role_bindings FOR EACH ROW EXECUTE FUNCTION aegis_record_administration();
