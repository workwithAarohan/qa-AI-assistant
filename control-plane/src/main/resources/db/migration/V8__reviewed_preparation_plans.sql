-- Plans are environment-neutral, immutable proposals. Execution will bind an approved
-- plan to an immutable environment configuration and enforce execution grants.
CREATE TABLE preparation_plans (
 organization_id uuid NOT NULL, project_id uuid NOT NULL, application_id uuid NOT NULL,
 id uuid NOT NULL, case_id uuid NOT NULL, definition_version bigint NOT NULL,
 definition_hash text NOT NULL, version bigint NOT NULL CHECK(version>0),
 author_id uuid NOT NULL, schema_version integer NOT NULL CHECK(schema_version=1),
 dependencies jsonb NOT NULL CHECK(jsonb_typeof(dependencies)='array'),
 steps jsonb NOT NULL CHECK(jsonb_typeof(steps)='array' AND jsonb_array_length(steps) BETWEEN 2 AND 200),
 plan_hash text NOT NULL CHECK(plan_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,id),
 UNIQUE(organization_id,project_id,application_id,case_id,version),
 FOREIGN KEY(organization_id,project_id,application_id,case_id,definition_version)
 REFERENCES library_versions(organization_id,project_id,application_id,case_id,version),
 FOREIGN KEY(organization_id,author_id) REFERENCES organization_memberships(organization_id,user_id)
);
CREATE TABLE preparation_reviews (
 organization_id uuid NOT NULL, project_id uuid NOT NULL, application_id uuid NOT NULL,
 id uuid NOT NULL, plan_id uuid NOT NULL, reviewer_id uuid NOT NULL,
 plan_hash text NOT NULL, decision text NOT NULL CHECK(decision IN('APPROVED','CHANGES_REQUESTED')),
 note text NOT NULL CHECK(length(btrim(note)) BETWEEN 1 AND 2000),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,id),
 UNIQUE(organization_id,project_id,application_id,plan_id),
 FOREIGN KEY(organization_id,project_id,application_id,plan_id) REFERENCES preparation_plans(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,reviewer_id) REFERENCES organization_memberships(organization_id,user_id)
);
ALTER TABLE preparation_plans ENABLE ROW LEVEL SECURITY; ALTER TABLE preparation_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE preparation_reviews ENABLE ROW LEVEL SECURITY; ALTER TABLE preparation_reviews FORCE ROW LEVEL SECURITY;
-- Submitted automation is visible to project members for collaborative review.
-- This does not expose private requirement drafts or environment secret values.
CREATE POLICY plan_read ON preparation_plans FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY plan_create ON preparation_plans FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']) AND author_id=aegis_user_id());
CREATE POLICY plan_review_read ON preparation_reviews FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY plan_review_create ON preparation_reviews FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']) AND reviewer_id=aegis_user_id() AND EXISTS(SELECT 1 FROM preparation_plans p WHERE p.organization_id=preparation_reviews.organization_id AND p.project_id=preparation_reviews.project_id AND p.application_id=preparation_reviews.application_id AND p.id=plan_id AND p.author_id<>aegis_user_id() AND p.plan_hash=preparation_reviews.plan_hash));
-- Bind content hashes in addition to version numbers, including direct runtime SQL.
ALTER TABLE library_versions ADD CONSTRAINT library_version_hash UNIQUE(organization_id,project_id,application_id,case_id,version,definition_hash);
ALTER TABLE preparation_plans ADD FOREIGN KEY(organization_id,project_id,application_id,case_id,definition_version,definition_hash) REFERENCES library_versions(organization_id,project_id,application_id,case_id,version,definition_hash);
GRANT SELECT,INSERT ON preparation_plans,preparation_reviews TO aegis_runtime;
CREATE FUNCTION aegis_preparation_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) THEN RETURN NEW;END IF;
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,after_state)
 VALUES(NEW.organization_id,public.aegis_user_id(),TG_TABLE_NAME||'.insert',NEW.id,
 jsonb_strip_nulls(jsonb_build_object('caseId',to_jsonb(NEW)->'case_id','definitionVersion',to_jsonb(NEW)->'definition_version','version',to_jsonb(NEW)->'version','planHash',to_jsonb(NEW)->'plan_hash','decision',to_jsonb(NEW)->'decision')));
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION aegis_preparation_audit() FROM PUBLIC;
CREATE TRIGGER preparation_plan_audit AFTER INSERT ON preparation_plans FOR EACH ROW EXECUTE FUNCTION aegis_preparation_audit();
CREATE TRIGGER preparation_review_audit AFTER INSERT ON preparation_reviews FOR EACH ROW EXECUTE FUNCTION aegis_preparation_audit();
-- Readiness is derived from exact approvals and current prerequisite definitions.
-- It is never an execution verdict or an environment execution authorization.
CREATE FUNCTION aegis_case_prepared(org uuid,project uuid,app uuid,test_case uuid,definition bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(
 SELECT 1 FROM preparation_plans p JOIN preparation_reviews r
 ON r.organization_id=p.organization_id AND r.project_id=p.project_id AND r.application_id=p.application_id AND r.plan_id=p.id AND r.plan_hash=p.plan_hash AND r.decision='APPROVED'
 JOIN library_cases root ON root.organization_id=p.organization_id AND root.project_id=p.project_id AND root.application_id=p.application_id AND root.id=p.case_id AND root.current_version=p.definition_version
 WHERE p.organization_id=org AND p.project_id=project AND p.application_id=app AND p.case_id=test_case AND p.definition_version=definition AND p.schema_version=1
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p.dependencies) dependency
 WHERE NOT EXISTS(SELECT 1 FROM library_cases c WHERE c.organization_id=org AND c.project_id=project AND c.application_id=app AND c.id=(dependency->>'caseId')::uuid AND c.current_version=(dependency->>'definitionVersion')::bigint)))
$$;
