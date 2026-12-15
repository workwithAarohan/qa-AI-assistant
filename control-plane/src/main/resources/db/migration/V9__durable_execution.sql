CREATE TABLE runner_credentials(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,pool_id uuid NOT NULL,id uuid NOT NULL,
 token_hash text NOT NULL UNIQUE,active boolean NOT NULL DEFAULT true,created_by uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,id),
 FOREIGN KEY(organization_id,project_id,pool_id) REFERENCES runner_pools(organization_id,project_id,id)
);
CREATE TABLE execution_runs(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,id uuid NOT NULL,
 plan_id uuid NOT NULL,environment_id uuid NOT NULL,configuration_version bigint NOT NULL,pool_id uuid NOT NULL,requested_by uuid NOT NULL,
 request_key uuid NOT NULL,manifest jsonb NOT NULL,status text NOT NULL DEFAULT 'QUEUED' CHECK(status IN('QUEUED','RUNNING','PASSED','FAILED','ERROR','CANCELLED','LOST')),
 claimed_by_credential uuid,lease_id uuid,lease_until timestamptz,result jsonb,created_at timestamptz NOT NULL DEFAULT now(),started_at timestamptz,finished_at timestamptz,
 PRIMARY KEY(organization_id,project_id,application_id,id),UNIQUE(organization_id,requested_by,request_key),
 FOREIGN KEY(organization_id,project_id,application_id,plan_id) REFERENCES preparation_plans(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id,environment_id,configuration_version) REFERENCES environment_configuration_versions(organization_id,project_id,application_id,environment_id,version),
 FOREIGN KEY(organization_id,project_id,pool_id) REFERENCES runner_pools(organization_id,project_id,id),
 FOREIGN KEY(organization_id,requested_by) REFERENCES organization_memberships(organization_id,user_id)
);
ALTER TABLE runner_credentials ENABLE ROW LEVEL SECURITY;ALTER TABLE runner_credentials FORCE ROW LEVEL SECURITY;
ALTER TABLE execution_runs ENABLE ROW LEVEL SECURITY;ALTER TABLE execution_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY credential_admin ON runner_credentials FOR SELECT USING(aegis_project_admin(organization_id,project_id));
CREATE POLICY credential_create ON runner_credentials FOR INSERT WITH CHECK(aegis_project_admin(organization_id,project_id) AND created_by=aegis_user_id());
CREATE POLICY credential_revoke ON runner_credentials FOR UPDATE USING(aegis_project_admin(organization_id,project_id)) WITH CHECK(aegis_project_admin(organization_id,project_id));
CREATE POLICY run_read ON execution_runs FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY run_create ON execution_runs FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['EXECUTOR']) AND requested_by=aegis_user_id());
CREATE POLICY credential_owner ON runner_credentials TO aegis_migrator USING(true) WITH CHECK(true);
CREATE POLICY run_owner ON execution_runs TO aegis_migrator USING(true) WITH CHECK(true);
CREATE POLICY configuration_execution_owner ON environment_configuration_versions FOR SELECT TO aegis_migrator USING(true);
GRANT SELECT,INSERT ON runner_credentials,execution_runs TO aegis_runtime;
GRANT UPDATE(active) ON runner_credentials TO aegis_runtime;
CREATE INDEX execution_pending ON execution_runs(organization_id,project_id,pool_id,created_at) WHERE status='QUEUED';
CREATE FUNCTION aegis_can_execute(org uuid,project uuid,app uuid,env uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT aegis_library_permission(org,project,ARRAY['EXECUTOR']) AND EXISTS(SELECT 1 FROM environment_grants g WHERE g.organization_id=org AND g.project_id=project AND g.application_id=app AND g.environment_id=env AND g.permission='RUN_REQUEST' AND (g.user_id=aegis_user_id() OR g.team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=org AND user_id=aegis_user_id())))
$$;
CREATE FUNCTION aegis_execution_environment(org uuid,project uuid,app uuid,env uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT public.aegis_can_execute(org,project,app,env) THEN RAISE EXCEPTION 'Execution grant required' USING ERRCODE='42501';END IF;
 RETURN (SELECT jsonb_build_object('version',version,'targetUrl',target_url,'allowedOrigins',allowed_origins,'poolId',runner_pool_id) FROM public.environment_configuration_versions WHERE organization_id=org AND project_id=project AND application_id=app AND environment_id=env ORDER BY version DESC LIMIT 1);
END $$;
-- Runner transitions are available only through narrow commands bound to a hashed pool credential.
CREATE FUNCTION aegis_runner_claim(credential text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE pool public.runner_credentials;job public.execution_runs;lease uuid;
BEGIN
 SELECT * INTO pool FROM public.runner_credentials WHERE token_hash=credential AND active;
 IF NOT FOUND THEN RAISE EXCEPTION 'Runner credential unavailable' USING ERRCODE='28000';END IF;
 UPDATE public.execution_runs SET status='LOST',finished_at=now() WHERE organization_id=pool.organization_id AND project_id=pool.project_id AND pool_id=pool.pool_id AND status='RUNNING' AND lease_until<now();
 SELECT * INTO job FROM public.execution_runs WHERE organization_id=pool.organization_id AND project_id=pool.project_id AND pool_id=pool.pool_id AND status='QUEUED' ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN NULL;END IF;
 lease:=gen_random_uuid();
 UPDATE public.execution_runs SET status='RUNNING',claimed_by_credential=pool.id,lease_id=lease,lease_until=now()+interval '2 minutes',started_at=now() WHERE organization_id=job.organization_id AND project_id=job.project_id AND application_id=job.application_id AND id=job.id;
 RETURN jsonb_build_object('id',job.id,'organizationId',job.organization_id,'projectId',job.project_id,'applicationId',job.application_id,'requestedBy',job.requested_by,'environmentId',job.environment_id,'planId',job.plan_id,'configurationVersion',job.configuration_version,'leaseId',lease,'manifest',job.manifest);
END $$;
CREATE FUNCTION aegis_runner_finish(credential text,job_id uuid,lease uuid,outcome jsonb) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE pool public.runner_credentials;changed integer;
BEGIN
 SELECT * INTO pool FROM public.runner_credentials WHERE token_hash=credential AND active;
 IF NOT FOUND THEN RAISE EXCEPTION 'Runner credential unavailable' USING ERRCODE='28000';END IF;
 IF outcome->>'status' NOT IN('PASSED','FAILED','ERROR') OR octet_length(outcome::text)>100000 THEN RAISE EXCEPTION 'Invalid result';END IF;
 UPDATE public.execution_runs SET status=outcome->>'status',result=outcome,finished_at=now() WHERE organization_id=pool.organization_id AND project_id=pool.project_id AND pool_id=pool.pool_id AND id=job_id AND claimed_by_credential=pool.id AND lease_id=lease AND lease_until>now() AND status='RUNNING';
 GET DIAGNOSTICS changed=ROW_COUNT;RETURN changed=1;
END $$;
CREATE FUNCTION aegis_cancel_run(org uuid,project uuid,app uuid,job uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE changed integer;
BEGIN
 IF NOT public.aegis_project_access(org,project) OR NOT EXISTS(SELECT 1 FROM public.execution_runs r JOIN public.environment_grants g ON g.organization_id=r.organization_id AND g.project_id=r.project_id AND g.application_id=r.application_id AND g.environment_id=r.environment_id WHERE r.organization_id=org AND r.project_id=project AND r.application_id=app AND r.id=job AND (g.permission='RUN_CANCEL_ANY' OR (g.permission='RUN_CANCEL_OWN' AND r.requested_by=public.aegis_user_id())) AND(g.user_id=public.aegis_user_id() OR g.team_id IN(SELECT team_id FROM public.team_memberships WHERE organization_id=org AND user_id=public.aegis_user_id()))) THEN RAISE EXCEPTION 'Cancellation grant required' USING ERRCODE='42501';END IF;
 UPDATE public.execution_runs SET status='CANCELLED',finished_at=now() WHERE organization_id=org AND project_id=project AND application_id=app AND id=job AND status IN('QUEUED','RUNNING');GET DIAGNOSTICS changed=ROW_COUNT;RETURN changed=1;
END $$;
REVOKE ALL ON FUNCTION aegis_execution_environment(uuid,uuid,uuid,uuid),aegis_runner_claim(text),aegis_runner_finish(text,uuid,uuid,jsonb),aegis_cancel_run(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_execution_environment(uuid,uuid,uuid,uuid),aegis_runner_claim(text),aegis_runner_finish(text,uuid,uuid,jsonb),aegis_cancel_run(uuid,uuid,uuid,uuid) TO aegis_runtime;
CREATE POLICY execution_actor_owner ON app_users FOR SELECT TO aegis_migrator USING(true);
CREATE FUNCTION aegis_runner_actor(credential text,job_id uuid,lease uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 RETURN(SELECT jsonb_build_object('issuer',u.issuer,'subject',u.subject,'organizationId',r.organization_id,'projectId',r.project_id,'applicationId',r.application_id,'planId',r.plan_id,'environmentId',r.environment_id,'configurationVersion',r.configuration_version,'manifest',r.manifest) FROM public.execution_runs r JOIN public.runner_credentials c ON c.organization_id=r.organization_id AND c.project_id=r.project_id AND c.pool_id=r.pool_id JOIN public.app_users u ON u.id=r.requested_by WHERE c.token_hash=credential AND c.active AND r.id=job_id AND r.claimed_by_credential=c.id AND r.lease_id=lease AND r.lease_until>now() AND r.status='RUNNING');
END $$;
REVOKE ALL ON FUNCTION aegis_runner_actor(text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_runner_actor(text,uuid,uuid) TO aegis_runtime;
CREATE FUNCTION aegis_execution_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,after_state) VALUES(NEW.organization_id,coalesce(public.aegis_user_id(),NEW.requested_by),'execution.'||lower(NEW.status),NEW.id,jsonb_build_object('planId',NEW.plan_id,'environmentId',NEW.environment_id,'configurationVersion',NEW.configuration_version,'poolId',NEW.pool_id,'runnerCredentialId',NEW.claimed_by_credential,'initiatedBy',NEW.requested_by,'performedBy',CASE WHEN public.aegis_user_id() IS NULL THEN 'RUNNER' ELSE 'USER' END,'status',NEW.status));RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION aegis_execution_audit() FROM PUBLIC;
CREATE TRIGGER execution_audit AFTER INSERT OR UPDATE ON execution_runs FOR EACH ROW EXECUTE FUNCTION aegis_execution_audit();
CREATE FUNCTION aegis_can_cancel_execution(org uuid,project uuid,app uuid,env uuid,requester uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT aegis_project_access(org,project) AND EXISTS(SELECT 1 FROM environment_grants g WHERE g.organization_id=org AND g.project_id=project AND g.application_id=app AND g.environment_id=env AND (g.permission='RUN_CANCEL_ANY' OR (g.permission='RUN_CANCEL_OWN' AND requester=aegis_user_id())) AND(g.user_id=aegis_user_id() OR g.team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=org AND user_id=aegis_user_id())))
$$;

ALTER TABLE execution_runs ADD FOREIGN KEY(organization_id,project_id,claimed_by_credential) REFERENCES runner_credentials(organization_id,project_id,id);
CREATE FUNCTION aegis_runner_credential_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,after_state) VALUES(NEW.organization_id,coalesce(public.aegis_user_id(),NEW.created_by),'runner_credential.'||lower(TG_OP),NEW.id,jsonb_build_object('poolId',NEW.pool_id,'active',NEW.active));RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION aegis_runner_credential_audit() FROM PUBLIC;
CREATE TRIGGER runner_credential_audit AFTER INSERT OR UPDATE ON runner_credentials FOR EACH ROW EXECUTE FUNCTION aegis_runner_credential_audit();
-- Worker transitions have no human session. Permit only an audit row matching the
-- actual scoped run and its current state; other audit writes retain actor checks.
CREATE POLICY execution_audit_append ON audit_events FOR INSERT TO aegis_migrator WITH CHECK(
 action IN('execution.queued','execution.running','execution.passed','execution.failed','execution.error','execution.cancelled','execution.lost')
 AND EXISTS(SELECT 1 FROM execution_runs r WHERE r.organization_id=audit_events.organization_id AND r.id=audit_events.subject_id AND r.requested_by=audit_events.actor_id AND 'execution.'||lower(r.status)=audit_events.action)
);
